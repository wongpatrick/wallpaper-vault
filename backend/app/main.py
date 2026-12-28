"""
Main application entry point and FastAPI configuration for the Wallpaper Vault backend.
"""
import asyncio
from collections.abc import Callable
from contextlib import asynccontextmanager
import os
from pathlib import Path
import signal
import sys
from fastapi import FastAPI, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from app.api import api_router
from app.api.deps import verify_api_key
from app.core.tasks import cleanup_zombie_tasks
from app.core.logging import setup_logging
from app.core.config import settings
from app.core.vault_lock import (
    LOCK_CONFLICT_EXIT_CODE,
    VaultLockError,
    acquire_vault_lock,
    is_pid_alive,
    release_vault_lock,
)
from app.core.demo_middleware import DemoSandboxMiddleware
from app.core.rate_limit import limiter
import structlog

logger = structlog.get_logger(__name__)

PARENT_PID_POLL_INTERVAL_S = 2.0


def parse_parent_pid(raw: str | None) -> int | None:
    """Parse an optional PARENT_PID environment variable into a positive integer."""
    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped:
        return None
    try:
        pid = int(stripped)
    except ValueError:
        logger.warning("Ignoring invalid PARENT_PID value", raw=raw)
        return None
    return pid if pid > 0 else None


async def watch_parent_pid(
    parent_pid: int,
    lock_path: Path | None = None,
    lock_acquired: bool = False,
    poll_interval: float = PARENT_PID_POLL_INTERVAL_S,
    on_parent_exit: Callable[[], None] | None = None,
) -> None:
    """Monitor parent Electron PID and trigger graceful shutdown if it exits."""
    while True:
        await asyncio.sleep(poll_interval)
        if not is_pid_alive(parent_pid):
            logger.warning(
                "Parent process exited; shutting down local vault backend",
                parent_pid=parent_pid,
                pid=os.getpid(),
            )
            if on_parent_exit is not None:
                on_parent_exit()
                return
            if sys.platform == "win32":
                if lock_acquired and lock_path is not None:
                    release_vault_lock(lock_path)
                try:
                    signal.raise_signal(signal.SIGTERM)
                except OSError:
                    os._exit(0)
            else:
                os.kill(os.getpid(), signal.SIGTERM)
            return

@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_logging()
    logger.info("Application starting up...")
    
    if settings.DEMO_MODE:
        logger.info("Demo sandbox mode is ACTIVE (read-only mode, slowapi rate limiting enabled)")

    if not settings.API_KEY and not settings.DEMO_MODE:
        logger.warning(
            "API authentication is disabled (API_KEY is unset/empty). "
            "Ensure this instance is protected if deployed on a network or NAS setup."
        )

    lock_acquired = False
    if settings.vault_root is not None:
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        settings.thumbs_dir.mkdir(parents=True, exist_ok=True)
        settings.logs_dir.mkdir(parents=True, exist_ok=True)
        try:
            acquire_vault_lock(settings.lock_file_path)
            lock_acquired = True
        except VaultLockError as e:
            logger.error("Failed to acquire vault lock", error=str(e), lock_path=str(settings.lock_file_path))
            raise SystemExit(LOCK_CONFLICT_EXIT_CODE) from e

    watchdog_task: asyncio.Task[None] | None = None
    parent_pid = parse_parent_pid(os.getenv("PARENT_PID"))
    if parent_pid is not None:
        logger.info("Starting parent PID watchdog", parent_pid=parent_pid)
        watchdog_task = asyncio.create_task(
            watch_parent_pid(
                parent_pid=parent_pid,
                lock_path=settings.lock_file_path if settings.vault_root is not None else None,
                lock_acquired=lock_acquired,
            )
        )

    try:
        # Ensure all tables and migrations are updated in the database
        from app.db.session import SessionLocal, engine, run_startup_migrations
        from app.models.base import Base
        import app.models  # noqa: F401
        async with engine.begin() as conn:
            await conn.run_sync(run_startup_migrations)
            await conn.run_sync(Base.metadata.create_all)

        # Bootstrap self-contained vault defaults when VAULT_DIR is set
        if settings.vault_root is not None:
            from sqlalchemy import func, select
            from app.crud.settings import get_setting, update_setting
            from app.models.library_path import LibraryPath
            from app.schemas.settings import SettingUpdate

            async with SessionLocal() as db:
                lp_count = (await db.execute(select(func.count(LibraryPath.id)))).scalar() or 0
                if lp_count == 0:
                    vault_label = (settings.VAULT_NAME or "").strip() or settings.vault_root.name or "Local Vault"
                    db.add(LibraryPath(path=".", label=vault_label, is_default=True))
                    await update_setting(
                        db,
                        "base_library_path",
                        SettingUpdate(value=".", description="Default library root path (relative to vault root)"),
                    )
                if settings.VAULT_NAME and settings.VAULT_NAME.strip():
                    existing_name = await get_setting(db, key="vault_name")
                    if not existing_name or not existing_name.value:
                        await update_setting(
                            db,
                            "vault_name",
                            SettingUpdate(
                                value=settings.VAULT_NAME.strip(),
                                description="Display name for this vault instance",
                            ),
                        )
                await db.commit()

        await cleanup_zombie_tasks()

        # Clean up temporary imports folder (isolated per vault when VAULT_DIR is set)
        import shutil
        temp_dir = settings.temp_imports_dir
        if temp_dir.exists():
            try:
                shutil.rmtree(temp_dir)
                logger.info("Cleaned up temporary imports directory", path=str(temp_dir))
            except Exception as e:
                logger.error("Failed to clean up temporary imports directory", error=str(e), path=str(temp_dir))

        from app.services.folder_watcher_service import folder_watcher_service
        await folder_watcher_service.start()
        yield
    finally:
        from app.services.folder_watcher_service import folder_watcher_service
        await folder_watcher_service.stop()
        if watchdog_task is not None:
            watchdog_task.cancel()
            try:
                await watchdog_task
            except asyncio.CancelledError:
                pass
        if lock_acquired:
            release_vault_lock(settings.lock_file_path)

app = FastAPI(lifespan=lifespan)

app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(DemoSandboxMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_router, prefix="/api", dependencies=[Depends(verify_api_key)])

@app.get("/health", tags=["Health"])
@app.get("/api/health", tags=["Health"])
async def health() -> dict[str, str]:
    # Basic Healthcheck endpoint 
    return {"status": "ok", "message": "Wallpaper Vault API is running"}

static_dir = Path(__file__).resolve().parent.parent / "static"
if static_dir.exists():
    @app.get("/{path:path}", include_in_schema=False)
    async def spa_catch_all(path: str):
        file_path = static_dir / path
        if file_path.is_file():
            return FileResponse(file_path)
        return FileResponse(static_dir / "index.html")
else:
    @app.get("/", tags=["Health"])
    async def root() -> dict[str, str]:
        # Basic Healthcheck endpoint when static frontend is not mounted
        return {"status": "ok", "message": "Wallpaper Vault API is running"}
