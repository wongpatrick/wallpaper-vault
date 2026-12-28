"""
API endpoints for managing the Automatic Folder Watcher (Drop-to-Import).
"""
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.vault_utils import resolve_all_vault_roots
from app.crud.library_path import get_library_path
from app.db.session import get_db
from app.schemas.watcher import (
    ScanNowResponse,
    WatchedFolderConfig,
    WatcherConfigResponse,
    WatcherConfigUpdate,
    WatcherScanSummary,
    normalize_fs_path,
    validate_watched_folder_path,
)
from app.services.folder_watcher_service import (
    folder_watcher_service,
    load_watcher_config,
    save_watcher_config,
)

router = APIRouter()


@router.get("/config", response_model=WatcherConfigResponse)
async def get_watcher_config(
    db: AsyncSession = Depends(get_db),
) -> WatcherConfigResponse:
    """Retrieve current folder watcher configuration and live runtime status."""
    config = await load_watcher_config(db)
    return WatcherConfigResponse(
        watcher_enabled=config.watcher_enabled,
        watcher_folders=config.watcher_folders,
        watcher_skip_duplicates=config.watcher_skip_duplicates,
        status=folder_watcher_service.get_status(),
    )


@router.put("/config", response_model=WatcherConfigResponse)
async def update_watcher_config(
    payload: WatcherConfigUpdate,
    db: AsyncSession = Depends(get_db),
) -> WatcherConfigResponse:
    """Validate, persist, and hot-reload the folder watcher configuration."""
    if settings.DEMO_MODE:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Folder watcher is disabled in demo mode.",
        )

    library_roots = await resolve_all_vault_roots(db)
    seen_paths: set[str] = set()
    normalized_folders: list[WatchedFolderConfig] = []

    for folder in payload.watcher_folders:
        try:
            resolved = validate_watched_folder_path(folder.path, library_roots)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc

        norm_key = str(normalize_fs_path(resolved))
        if norm_key in seen_paths:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Duplicate watched folder path: '{folder.path}'",
            )
        seen_paths.add(norm_key)

        if folder.target_library_path_id is not None:
            lp = await get_library_path(db, folder.target_library_path_id)
            if lp is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Target library path ID {folder.target_library_path_id} not found.",
                )

        normalized_folders.append(
            folder.model_copy(update={"path": str(resolved)})
        )

    config_to_save = WatcherConfigUpdate(
        watcher_enabled=payload.watcher_enabled,
        watcher_folders=normalized_folders,
        watcher_skip_duplicates=payload.watcher_skip_duplicates,
    )
    saved = await save_watcher_config(db, config_to_save)
    await db.commit()
    await folder_watcher_service.reload_config(saved)

    return WatcherConfigResponse(
        watcher_enabled=saved.watcher_enabled,
        watcher_folders=saved.watcher_folders,
        watcher_skip_duplicates=saved.watcher_skip_duplicates,
        status=folder_watcher_service.get_status(),
    )


@router.post("/scan-now", response_model=ScanNowResponse)
async def scan_watcher_now(
    db: AsyncSession = Depends(get_db),
) -> ScanNowResponse:
    """Trigger an immediate scan and import pass across all configured inbox folders."""
    if settings.DEMO_MODE:
        return ScanNowResponse(
            status="demo_mode_disabled",
            message="Folder watcher is disabled in demo mode.",
            summary=WatcherScanSummary(),
        )
    return await folder_watcher_service.scan_now(db=db)
