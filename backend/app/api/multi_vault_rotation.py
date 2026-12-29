"""
Unified multi-vault wallpaper rotation endpoints for Native Windows Changer and DisplayFusion.
"""

from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.image_transcode import OutputFormat
from app.db.session import get_db
from app.services.multi_vault_rotation_service import select_and_serve_multi_vault_wallpaper

router = APIRouter()


@router.get("/random/file")
async def read_multi_vault_random_wallpaper_file(
    source: Optional[str] = Query(
        None,
        description="Rotation source override ('entire_library' or 'playlist'). Defaults to effective monitor/rule/global setting.",
    ),
    vault_ids: Optional[str] = Query(
        None,
        description="Target vault specification for 'entire_library' ('all', 'main', JSON list, or CSV).",
    ),
    playlist_id: Optional[int] = Query(None, description="Playlist ID when source is 'playlist'."),
    playlist_vault_id: Optional[str] = Query(
        None,
        description="UUID of the vault owning playlist_id (omit or 'main' for Main Vault).",
    ),
    tags: Optional[List[str]] = Query(None),
    ratio: Optional[str] = Query(None, alias="aspect_ratio_label"),
    min_w: Optional[int] = Query(None, alias="min_width"),
    min_h: Optional[int] = Query(None, alias="min_height"),
    creator_id: Optional[int] = None,
    rating: Optional[str] = Query(None),
    favorite_probability: Optional[float] = Query(None),
    target_monitor: Optional[str] = Query("all"),
    orientation: Optional[str] = Query(None),
    log_rotation: bool = Query(False),
    target_width: Optional[int] = Query(None, gt=0),
    target_height: Optional[int] = Query(None, gt=0),
    output_format: Optional[OutputFormat] = Query(None, alias="format"),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Serve a random wallpaper across configured vaults or any vault's playlist."""
    return await select_and_serve_multi_vault_wallpaper(
        db=db,
        source=source,
        vault_ids=vault_ids,
        playlist_id=playlist_id,
        playlist_vault_id=playlist_vault_id,
        tags=tags,
        aspect_ratio_label=ratio,
        min_width=min_w,
        min_height=min_h,
        creator_id=creator_id,
        rating=rating,
        favorite_probability=favorite_probability,
        target_monitor=target_monitor,
        orientation=orientation,
        log_rot=log_rotation,
        target_width=target_width,
        target_height=target_height,
        output_format=output_format,
    )


@router.get("/random/file/{ratio}/image.jpg")
async def read_multi_vault_random_wallpaper_path(
    ratio: str,
    source: Optional[str] = Query(None),
    vault_ids: Optional[str] = Query(None),
    playlist_id: Optional[int] = Query(None),
    playlist_vault_id: Optional[str] = Query(None),
    favorite_probability: Optional[float] = Query(None),
    target_monitor: Optional[str] = Query("all"),
    log_rotation: bool = Query(False),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """DisplayFusion-compatible path-based multi-vault random wallpaper endpoint."""
    return await select_and_serve_multi_vault_wallpaper(
        db=db,
        source=source,
        vault_ids=vault_ids,
        playlist_id=playlist_id,
        playlist_vault_id=playlist_vault_id,
        aspect_ratio_label=ratio,
        favorite_probability=favorite_probability,
        target_monitor=target_monitor,
        log_rot=log_rotation,
    )


@router.get("/random/file/{ratio}/tags/{tags:path}/image.jpg")
async def read_multi_vault_random_wallpaper_path_tags(
    ratio: str,
    tags: str,
    source: Optional[str] = Query(None),
    vault_ids: Optional[str] = Query(None),
    playlist_id: Optional[int] = Query(None),
    playlist_vault_id: Optional[str] = Query(None),
    favorite_probability: Optional[float] = Query(None),
    target_monitor: Optional[str] = Query("all"),
    log_rotation: bool = Query(False),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """DisplayFusion-compatible path-based multi-vault random wallpaper endpoint with tag filter."""
    tag_list = [t.strip() for t in tags.split("/") if t.strip()]
    return await select_and_serve_multi_vault_wallpaper(
        db=db,
        source=source,
        vault_ids=vault_ids,
        playlist_id=playlist_id,
        playlist_vault_id=playlist_vault_id,
        tags=tag_list,
        aspect_ratio_label=ratio,
        favorite_probability=favorite_probability,
        target_monitor=target_monitor,
        log_rot=log_rotation,
    )
