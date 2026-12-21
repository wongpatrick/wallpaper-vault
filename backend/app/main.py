"""
Main application entry point and FastAPI configuration for the Wallpaper Vault backend.
"""
from contextlib import asynccontextmanager
from pathlib import Path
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
    release_vault_lock,
)
from app.core.demo_middleware import DemoSandboxMiddleware
from app.core.rate_limit import limiter
import structlog

logger = structlog.get_logger(__name__)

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
        yield
    finally:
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
