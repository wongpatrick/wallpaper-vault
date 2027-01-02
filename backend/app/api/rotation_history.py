"""
API endpoints for wallpaper rotation history, manual skipping, cross-vault image proxying,
and real-time SSE streaming.
"""

import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import Response, StreamingResponse
import httpx
from sqlalchemy import exists, func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload
import structlog

from app.api.mappers import map_image_to_context_schema, map_image_to_schema
from app.core.image_transcode import (
    OutputFormat,
    prepare_wallpaper_bytes_response,
    prepare_wallpaper_response,
)
from app.core.rotation import (
    build_fallback_remote_image_meta,
    log_rotation,
    rotation_broadcaster,
)
from app.core.vault_health import get_vault_health
from app.crud import image as crud_image
from app.db.session import get_db
from app.models.image import Image
from app.models.rotation_history import RotationHistory
from app.models.set import Set
from app.models.settings import Setting
from app.schemas.image import ImageDetail, ImageUpdate, ImageWithContext
from app.schemas.rotation_history import (
    RotationAnalyticsResponse,
    RotationDailyCount,
    RotationTopImage,
    SetWallpaperRequest,
    SetWallpaperResponse,
)
from app.services.multi_vault_rotation_service import (
    fetch_remote_image_context,
    get_local_vault_identity,
)

logger = structlog.get_logger(__name__)
router = APIRouter()
MAX_HISTORY_DISPLAY_COUNT = 5
MAX_ANALYTICS_TOP_IMAGES = 10
REMOTE_HYDRATE_TIMEOUT_S = 2.5


async def _batch_get_images_map(
    db: AsyncSession, image_ids: list[int]
) -> dict[int, Image]:
    """Batch fetch multiple images with their required eager loaded relationships."""
    if not image_ids:
        return {}
    stmt = (
        select(Image)
        .options(
            selectinload(Image.tags),
            selectinload(Image.characters),
            selectinload(Image.set).selectinload(Set.creators),
        )
        .where(Image.id.in_(image_ids))
    )
    res = await db.execute(stmt)
    return {img.id: img for img in res.scalars().all()}


def _parse_cached_meta(
    vault_id: str,
    vault_image_id: int,
    metadata_json: Optional[str],
    aspect_ratio: Optional[str] = None,
) -> Dict[str, Any]:
    vh = get_vault_health(vault_id)
    v_label = vh.vault_name if vh else None
    if metadata_json:
        try:
            parsed = json.loads(metadata_json)
            if isinstance(parsed, dict) and "id" in parsed:
                parsed.setdefault("set_id", 0)
                parsed.setdefault("filename", f"Wallpaper #{vault_image_id}")
                parsed.setdefault("local_path", "")
                parsed.setdefault("set_title", parsed.get("filename", ""))
                parsed.setdefault("creator_names", [])
                parsed.setdefault("tags", [])
                parsed.setdefault("characters", [])
                parsed["vault_id"] = vault_id
                parsed["vault_label"] = v_label or parsed.get("vault_label")
                return parsed
        except (ValueError, TypeError):
            pass
    return build_fallback_remote_image_meta(
        vault_id=vault_id,
        vault_image_id=vault_image_id,
        aspect_ratio=aspect_ratio,
        vault_label=v_label,
    )


async def _hydrate_remote_image_dict(
    vault_id: str,
    vault_image_id: int,
    metadata_json: Optional[str] = None,
    aspect_ratio: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Resolve an ImageWithContext-compatible dictionary for a cross-vault image,
    refreshing live metadata (is_favorite, is_blacklisted, tags, set_title) if the
    owning vault is currently online and falling back to cached metadata_json otherwise.
    """
    cached = _parse_cached_meta(
        vault_id=vault_id,
        vault_image_id=vault_image_id,
        metadata_json=metadata_json,
        aspect_ratio=aspect_ratio,
    )
    vh = get_vault_health(vault_id)
    if not vh or not vh.is_online:
        return cached

    headers = {"X-API-Key": vh.api_key} if vh.api_key else {}
    try:
        async with httpx.AsyncClient(timeout=REMOTE_HYDRATE_TIMEOUT_S) as client:
            live = await fetch_remote_image_context(
                client=client,
                vault_id=vault_id,
                vault_url=vh.url,
                vault_label=vh.vault_name or cached.get("vault_label"),
                headers=headers,
                image_id=vault_image_id,
                fallback_image=cached,
            )
            if live:
                return live
    except httpx.RequestError:
        pass

    return cached


def _dict_to_image_context(data: Dict[str, Any]) -> ImageWithContext:
    allowed = {k: v for k, v in data.items() if k in ImageWithContext.model_fields}
    return ImageWithContext(**allowed)


def _dict_to_image_detail(data: Dict[str, Any]) -> ImageDetail:
    allowed = {k: v for k, v in data.items() if k in ImageDetail.model_fields}
    return ImageDetail(**allowed)


def _parse_active_setting_ref(
    raw_value: Optional[str], local_vault_id: str
) -> Optional[tuple[Optional[str], int]]:
    """
    Parse an active image setting value:
    - '123' -> (None, 123) (local Main Vault)
    - '<vault_id>:123' -> (None, 123) if <vault_id> is Main Vault, else (<vault_id>, 123)
    """
    if not raw_value:
        return None
    val = raw_value.strip()
    if not val:
        return None
    if ":" in val:
        v_id, id_part = val.rsplit(":", 1)
        try:
            img_id = int(id_part)
        except ValueError:
            return None
        if not v_id or v_id.lower() in ("main", "local-vault") or v_id == local_vault_id:
            return (None, img_id)
        return (v_id, img_id)
    try:
        return (None, int(val))
    except ValueError:
        return None


@router.get("/current", response_model=ImageWithContext)
async def read_current_wallpaper(
    db: AsyncSession = Depends(get_db),
) -> ImageWithContext:
    """Fetch the currently active wallpaper (the last served local or cross-vault image)."""
    result = await db.execute(
        select(RotationHistory)
        .order_by(RotationHistory.timestamp.desc(), RotationHistory.id.desc())
        .limit(1)
    )
    history_entry = result.scalar_one_or_none()
    if history_entry is None:
        raise HTTPException(status_code=404, detail="No wallpaper has been served yet")

    if history_entry.image_id:
        images_map = await _batch_get_images_map(db, [history_entry.image_id])
        img = images_map.get(history_entry.image_id)
        if img is None:
            raise HTTPException(
                status_code=404, detail="Active wallpaper image record not found"
            )
        return map_image_to_context_schema(img)

    if history_entry.vault_id and history_entry.vault_image_id:
        hydrated = await _hydrate_remote_image_dict(
            vault_id=history_entry.vault_id,
            vault_image_id=history_entry.vault_image_id,
            metadata_json=history_entry.metadata_json,
            aspect_ratio=history_entry.aspect_ratio,
        )
        return _dict_to_image_context(hydrated)

    raise HTTPException(status_code=404, detail="No wallpaper has been served yet")


@router.get("/history", response_model=List[ImageDetail])
async def read_wallpaper_history(
    db: AsyncSession = Depends(get_db),
) -> List[ImageDetail]:
    """Fetch the last 5 unique wallpapers served in rotation history across local and connected vaults."""
    result = await db.execute(
        select(RotationHistory).order_by(RotationHistory.id.desc()).limit(25)
    )
    entries = result.scalars().all()

    unique_entries: list[RotationHistory] = []
    seen_keys: set[tuple[str, int]] = set()
    local_ids: list[int] = []

    for entry in entries:
        if entry.image_id:
            key = ("main", entry.image_id)
            if key not in seen_keys:
                seen_keys.add(key)
                unique_entries.append(entry)
                local_ids.append(entry.image_id)
        elif entry.vault_id and entry.vault_image_id:
            key = (entry.vault_id, entry.vault_image_id)
            if key not in seen_keys:
                seen_keys.add(key)
                unique_entries.append(entry)

        if len(unique_entries) >= MAX_HISTORY_DISPLAY_COUNT:
            break

    if not unique_entries:
        return []

    images_map = await _batch_get_images_map(db, local_ids)

    remote_tasks: dict[int, asyncio.Task[Dict[str, Any]]] = {}
    for entry in unique_entries:
        if not entry.image_id and entry.vault_id and entry.vault_image_id:
            remote_tasks[entry.id] = asyncio.create_task(
                _hydrate_remote_image_dict(
                    vault_id=entry.vault_id,
                    vault_image_id=entry.vault_image_id,
                    metadata_json=entry.metadata_json,
                    aspect_ratio=entry.aspect_ratio,
                )
            )

    if remote_tasks:
        await asyncio.gather(*remote_tasks.values())

    history_items: List[ImageDetail] = []
    for entry in unique_entries:
        if entry.image_id:
            if entry.image_id in images_map:
                history_items.append(map_image_to_schema(images_map[entry.image_id]))
        elif entry.id in remote_tasks:
            hydrated = remote_tasks[entry.id].result()
            history_items.append(_dict_to_image_detail(hydrated))

    return history_items


@router.get("/analytics", response_model=RotationAnalyticsResponse)
async def read_rotation_analytics(
    days: int = Query(
        30,
        ge=0,
        le=3650,
        description="Trailing number of days to analyze (0 for all time).",
    ),
    db: AsyncSession = Depends(get_db),
) -> RotationAnalyticsResponse:
    """Return rotation history analytics including library coverage, top shown images, and daily counts."""
    now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
    cutoff: Optional[datetime] = now_utc - timedelta(days=days) if days > 0 else None

    # All-time library coverage counts (consistent with GET /api/images/?rotation_status=never_shown)
    total_lib_res = await db.execute(select(func.count(Image.id)))
    total_library_images = int(total_lib_res.scalar() or 0)

    seen_exists = exists().where(RotationHistory.image_id == Image.id)
    never_shown_res = await db.execute(
        select(func.count(Image.id)).where(~seen_exists)
    )
    never_shown_count = int(never_shown_res.scalar() or 0)
    shown_all_time = max(0, total_library_images - never_shown_count)
    library_coverage_pct = (
        round((shown_all_time / total_library_images) * 100.0, 1)
        if total_library_images > 0
        else 0.0
    )

    # Window filter on local image rotations
    base_filter = [RotationHistory.image_id.is_not(None)]
    if cutoff is not None:
        base_filter.append(RotationHistory.timestamp >= cutoff)

    # Window totals
    totals_res = await db.execute(
        select(
            func.count(RotationHistory.id),
            func.count(func.distinct(RotationHistory.image_id)),
        ).where(*base_filter)
    )
    totals_row = totals_res.one()
    total_rotations = int(totals_row[0] or 0)
    unique_images_shown = int(totals_row[1] or 0)

    # Top shown images in window
    top_res = await db.execute(
        select(
            RotationHistory.image_id,
            func.count(RotationHistory.id).label("play_count"),
            func.max(RotationHistory.timestamp).label("last_shown"),
        )
        .where(*base_filter)
        .group_by(RotationHistory.image_id)
        .order_by(
            func.count(RotationHistory.id).desc(),
            func.max(RotationHistory.timestamp).desc(),
        )
        .limit(MAX_ANALYTICS_TOP_IMAGES)
    )
    top_rows = top_res.all()
    top_image_ids = [int(r.image_id) for r in top_rows if r.image_id is not None]
    top_images_map = await _batch_get_images_map(db, top_image_ids)

    top_images: List[RotationTopImage] = []
    for row in top_rows:
        img = top_images_map.get(row.image_id)
        if img is not None:
            top_images.append(
                RotationTopImage(
                    image=map_image_to_schema(img),
                    play_count=int(row.play_count),
                    last_shown=row.last_shown,
                )
            )

    # Daily counts in window
    day_col = func.date(RotationHistory.timestamp)
    daily_res = await db.execute(
        select(day_col.label("day"), func.count(RotationHistory.id).label("count"))
        .where(*base_filter)
        .group_by(day_col)
        .order_by(day_col.asc())
    )
    counts_by_day = {str(r.day): int(r.count) for r in daily_res.all() if r.day is not None}

    daily_counts: List[RotationDailyCount] = []
    if days > 0:
        start_date = (now_utc - timedelta(days=days - 1)).date()
        for offset in range(days):
            day_str = (start_date + timedelta(days=offset)).isoformat()
            daily_counts.append(
                RotationDailyCount(date=day_str, count=counts_by_day.get(day_str, 0))
            )
    else:
        for day_str in sorted(counts_by_day.keys()):
            daily_counts.append(
                RotationDailyCount(date=day_str, count=counts_by_day[day_str])
            )

    return RotationAnalyticsResponse(
        days=days,
        total_rotations=total_rotations,
        unique_images_shown=unique_images_shown,
        total_library_images=total_library_images,
        never_shown_count=never_shown_count,
        library_coverage_pct=library_coverage_pct,
        top_images=top_images,
        daily_counts=daily_counts,
    )


@router.get("/current-monitors", response_model=dict[str, ImageWithContext])
async def read_current_monitors_wallpapers(
    db: AsyncSession = Depends(get_db),
) -> dict[str, ImageWithContext]:
    """Fetch the currently active wallpapers for all monitors and global (including cross-vault images)."""
    local_vault_id, _ = await get_local_vault_identity(db)

    result = await db.execute(
        select(Setting).where(
            Setting.key.like("monitor_%_active_image_id")
            | (Setting.key == "wallpaper_active_image_id")
        )
    )
    settings = result.scalars().all()

    ref_map: dict[str, tuple[Optional[str], int]] = {}
    for setting in settings:
        parsed = _parse_active_setting_ref(setting.value, local_vault_id)
        if parsed is not None:
            key = (
                "global"
                if setting.key == "wallpaper_active_image_id"
                else setting.key.split("_")[1]
            )
            ref_map[key] = parsed

    if "global" not in ref_map:
        result_last = await db.execute(
            select(RotationHistory)
            .order_by(RotationHistory.timestamp.desc(), RotationHistory.id.desc())
            .limit(1)
        )
        last_entry = result_last.scalar_one_or_none()
        if last_entry:
            if last_entry.image_id:
                ref_map["global"] = (None, last_entry.image_id)
            elif last_entry.vault_id and last_entry.vault_image_id:
                ref_map["global"] = (last_entry.vault_id, last_entry.vault_image_id)

    needed_local_ids = list(
        {img_id for v_id, img_id in ref_map.values() if v_id is None}
    )
    images_map = await _batch_get_images_map(db, needed_local_ids)

    needed_remote_pairs = list(
        {(v_id, img_id) for v_id, img_id in ref_map.values() if v_id is not None}
    )
    cached_remote_map: dict[tuple[str, int], tuple[Optional[str], Optional[str]]] = {}
    for v_id, img_id in needed_remote_pairs:
        hist_res = await db.execute(
            select(RotationHistory)
            .where(
                RotationHistory.vault_id == v_id,
                RotationHistory.vault_image_id == img_id,
            )
            .order_by(RotationHistory.id.desc())
            .limit(1)
        )
        hist_row = hist_res.scalar_one_or_none()
        cached_remote_map[(v_id, img_id)] = (
            hist_row.metadata_json if hist_row else None,
            hist_row.aspect_ratio if hist_row else None,
        )

    remote_hydrated: dict[tuple[str, int], ImageWithContext] = {}
    if needed_remote_pairs:
        hydrated_list = await asyncio.gather(
            *[
                _hydrate_remote_image_dict(
                    vault_id=v_id,
                    vault_image_id=img_id,
                    metadata_json=cached_remote_map[(v_id, img_id)][0],
                    aspect_ratio=cached_remote_map[(v_id, img_id)][1],
                )
                for v_id, img_id in needed_remote_pairs
            ]
        )
        for pair, hydrated in zip(needed_remote_pairs, hydrated_list):
            remote_hydrated[pair] = _dict_to_image_context(hydrated)

    response: dict[str, ImageWithContext] = {}
    for key, (v_id, img_id) in ref_map.items():
        if v_id is None:
            if img_id in images_map:
                response[key] = map_image_to_context_schema(images_map[img_id])
        elif (v_id, img_id) in remote_hydrated:
            response[key] = remote_hydrated[(v_id, img_id)]

    return response


@router.post("/set-wallpaper", response_model=SetWallpaperResponse)
async def set_active_wallpaper(
    request: SetWallpaperRequest,
    db: AsyncSession = Depends(get_db),
) -> SetWallpaperResponse:
    """
    Manually apply a wallpaper image (from Main Vault or any connected vault) as the active wallpaper.
    """
    local_vault_id, _ = await get_local_vault_identity(db)
    target_monitor = request.target_monitor or "all"
    style = request.style or "fill"

    is_local = (
        not request.vault_id
        or request.vault_id.lower() in ("main", "local-vault")
        or request.vault_id == local_vault_id
    )

    if is_local:
        img = await crud_image.get_image(db, request.image_id)
        if not img:
            raise HTTPException(status_code=404, detail="Image not found")
        await log_rotation(
            db,
            image_id=request.image_id,
            aspect_ratio=img.aspect_ratio_label,
            target_monitor=target_monitor,
        )
        applied_vault_id = None
    else:
        applied_vault_id = request.vault_id
        assert applied_vault_id is not None
        # Check cached history first in case vault is temporarily offline during 'Previous' restore
        hist_res = await db.execute(
            select(RotationHistory)
            .where(
                RotationHistory.vault_id == applied_vault_id,
                RotationHistory.vault_image_id == request.image_id,
            )
            .order_by(RotationHistory.id.desc())
            .limit(1)
        )
        hist_row = hist_res.scalar_one_or_none()
        vh = get_vault_health(applied_vault_id)

        remote_meta: Optional[Dict[str, Any]] = None
        if vh and vh.is_online:
            headers = {"X-API-Key": vh.api_key} if vh.api_key else {}
            try:
                async with httpx.AsyncClient(timeout=REMOTE_HYDRATE_TIMEOUT_S) as client:
                    remote_meta = await fetch_remote_image_context(
                        client=client,
                        vault_id=applied_vault_id,
                        vault_url=vh.url,
                        vault_label=vh.vault_name,
                        headers=headers,
                        image_id=request.image_id,
                    )
            except httpx.RequestError:
                remote_meta = None

        if remote_meta is None:
            if hist_row:
                remote_meta = _parse_cached_meta(
                    vault_id=applied_vault_id,
                    vault_image_id=request.image_id,
                    metadata_json=hist_row.metadata_json,
                    aspect_ratio=hist_row.aspect_ratio,
                )
            elif not vh or not vh.is_online:
                raise HTTPException(
                    status_code=503,
                    detail=f"Vault '{applied_vault_id}' is offline or unavailable",
                )
            else:
                raise HTTPException(status_code=404, detail="Remote image not found")

        await log_rotation(
            db,
            image_id=None,
            aspect_ratio=remote_meta.get("aspect_ratio_label"),
            target_monitor=target_monitor,
            vault_id=applied_vault_id,
            vault_image_id=request.image_id,
            remote_image_meta=remote_meta,
        )

    style_key = (
        f"monitor_{target_monitor}_wallpaper_rotation_style"
        if target_monitor != "all"
        else "wallpaper_rotation_style"
    )
    stmt = select(Setting).where(Setting.key == style_key)
    res = await db.execute(stmt)
    setting = res.scalar_one_or_none()
    if setting:
        setting.value = style
    else:
        setting = Setting(
            key=style_key,
            value=style,
            description=f"Wallpaper fit style for {style_key}",
        )
        db.add(setting)
    await db.commit()

    logger.info(
        "Manually set active wallpaper",
        image_id=request.image_id,
        vault_id=applied_vault_id,
        target_monitor=target_monitor,
        style=style,
    )

    return SetWallpaperResponse(
        status="success",
        image_id=request.image_id,
        vault_id=applied_vault_id,
        target_monitor=target_monitor,
        style=style,
    )


@router.get("/vault-image/{vault_id}/{image_id}/file")
async def proxy_vault_wallpaper_file(
    vault_id: str,
    image_id: int,
    target_width: Optional[int] = Query(None, gt=0),
    target_height: Optional[int] = Query(None, gt=0),
    output_format: Optional[OutputFormat] = Query(None, alias="format"),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Serve or proxy an image file from Main Vault or any registered connected vault."""
    local_vault_id, _ = await get_local_vault_identity(db)
    if vault_id.lower() in ("main", "local-vault") or vault_id == local_vault_id:
        db_img = await crud_image.get_image(db, image_id)
        if not db_img:
            raise HTTPException(status_code=404, detail="Image not found")
        file_path = Path(db_img.local_path)
        if not file_path.exists():
            raise HTTPException(status_code=404, detail="Image file not found on disk")
        return await prepare_wallpaper_response(
            file_path,
            filename=db_img.filename,
            target_width=target_width,
            target_height=target_height,
            output_format=output_format,
        )

    vh = get_vault_health(vault_id)
    if not vh or not vh.is_online:
        raise HTTPException(
            status_code=503, detail=f"Vault '{vault_id}' is offline or unregistered"
        )

    headers = {"X-API-Key": vh.api_key} if vh.api_key else {}
    params: Dict[str, Any] = {}
    if target_width is not None:
        params["target_width"] = target_width
    if target_height is not None:
        params["target_height"] = target_height
    if output_format is not None:
        params["format"] = output_format

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.get(
                f"{vh.url}/api/images/file/{image_id}",
                headers=headers,
                params=params or None,
            )
            if resp.status_code != status.HTTP_200_OK:
                raise HTTPException(
                    status_code=resp.status_code,
                    detail=f"Remote vault returned status {resp.status_code}",
                )
            return await prepare_wallpaper_bytes_response(
                resp.content,
                content_type=resp.headers.get("content-type", "image/jpeg"),
                target_width=target_width,
                target_height=target_height,
                output_format=output_format,
            )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to fetch image from vault '{vault_id}': {exc}",
        ) from exc


@router.get("/vault-image/{vault_id}/{image_id}/thumb")
async def proxy_vault_wallpaper_thumb(
    vault_id: str,
    image_id: int,
    size: str = Query("md"),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Proxy a thumbnail from any connected vault through the Main Vault rotation host."""
    local_vault_id, _ = await get_local_vault_identity(db)
    if vault_id.lower() in ("main", "local-vault") or vault_id == local_vault_id:
        from app.api.thumbnails import get_image_thumbnail

        return await get_image_thumbnail(image_id=image_id, size=size, db=db)

    vh = get_vault_health(vault_id)
    if not vh or not vh.is_online:
        raise HTTPException(
            status_code=503, detail=f"Vault '{vault_id}' is offline or unregistered"
        )

    headers = {"X-API-Key": vh.api_key} if vh.api_key else {}
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"{vh.url}/api/images/thumb/{image_id}",
                headers=headers,
                params={"size": size},
            )
            if resp.status_code != status.HTTP_200_OK:
                raise HTTPException(
                    status_code=resp.status_code,
                    detail=f"Remote vault thumbnail returned {resp.status_code}",
                )
            return Response(
                content=resp.content,
                media_type=resp.headers.get("content-type", "image/webp"),
                headers={"Cache-Control": "public, max-age=3600"},
            )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to fetch thumbnail from vault '{vault_id}': {exc}",
        ) from exc


@router.patch("/vault-image/{vault_id}/{image_id}", response_model=ImageDetail)
async def update_vault_wallpaper_image(
    vault_id: str,
    image_id: int,
    image_in: ImageUpdate,
    db: AsyncSession = Depends(get_db),
) -> ImageDetail:
    """
    Update image attributes (e.g., is_favorite, is_blacklisted) on whichever vault owns
    the wallpaper and synchronize cached rotation_history metadata.
    """
    local_vault_id, _ = await get_local_vault_identity(db)
    if vault_id.lower() in ("main", "local-vault") or vault_id == local_vault_id:
        db_image = await crud_image.update_image(
            db, image_id=image_id, image_in=image_in
        )
        if db_image is None:
            raise HTTPException(status_code=404, detail="Image not found")
        await db.commit()
        return map_image_to_schema(db_image)

    vh = get_vault_health(vault_id)
    if not vh or not vh.is_online:
        raise HTTPException(
            status_code=503,
            detail=f"Cannot update wallpaper: vault '{vault_id}' is offline",
        )

    headers = {"X-API-Key": vh.api_key} if vh.api_key else {}
    payload = image_in.model_dump(exclude_unset=True)
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.patch(
                f"{vh.url}/api/images/{image_id}",
                json=payload,
                headers=headers,
            )
            if resp.status_code != status.HTTP_200_OK:
                raise HTTPException(
                    status_code=resp.status_code,
                    detail=f"Remote vault returned status {resp.status_code}",
                )
            updated_data = resp.json()
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to update image on vault '{vault_id}': {exc}",
        ) from exc

    updated_data["vault_id"] = vault_id
    updated_data["vault_label"] = vh.vault_name

    # Sync cached metadata_json in local rotation_history rows for this (vault_id, image_id)
    hist_res = await db.execute(
        select(RotationHistory).where(
            RotationHistory.vault_id == vault_id,
            RotationHistory.vault_image_id == image_id,
        )
    )
    for row in hist_res.scalars().all():
        merged = _parse_cached_meta(
            vault_id=vault_id,
            vault_image_id=image_id,
            metadata_json=row.metadata_json,
            aspect_ratio=row.aspect_ratio,
        )
        merged.update(payload)
        merged["vault_id"] = vault_id
        merged["vault_label"] = vh.vault_name or merged.get("vault_label")
        row.metadata_json = json.dumps(merged)
    await db.commit()

    return _dict_to_image_detail(updated_data)


@router.post("/skip")
async def trigger_skip(target_monitor: str = "all") -> dict[str, str]:
    """Broadcast a skip event to all connected Electron clients."""
    await rotation_broadcaster.broadcast(
        {"event": "skip", "target_monitor": target_monitor}
    )
    logger.info("Broadcasted skip event", target_monitor=target_monitor)
    return {"status": "ok", "message": "Skip event broadcasted"}


@router.get("/events")
async def event_stream() -> StreamingResponse:
    """Server-Sent Events (SSE) endpoint to stream rotation and skip events to clients."""

    async def sse_generator() -> AsyncGenerator[str, None]:
        queue = rotation_broadcaster.subscribe()
        try:
            yield 'data: {"event": "ping"}\n\n'
            while True:
                message = await queue.get()
                yield f"data: {message}\n\n"
        finally:
            rotation_broadcaster.unsubscribe(queue)

    return StreamingResponse(sse_generator(), media_type="text/event-stream")
