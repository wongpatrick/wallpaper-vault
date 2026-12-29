"""
Service orchestrating multi-vault wallpaper rotation across the Main Vault,
self-contained Local Vaults, and Remote Vaults.

Supports:
- Proportional random selection across online vaults in 'entire_library' mode
  weighted by eligible non-blacklisted image counts (and favorite counts).
- Direct playlist & Smart Playlist rotation from any connected online vault.
- Target monitor configuration resolution (Monitor Override > Scheduled Rule > Global).
- Remote image metadata hydration and pre-scaled JPEG/BMP transcoding.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime
import json
from pathlib import Path
import random
import socket
from typing import Any, Dict, List, Optional
import uuid

from fastapi import HTTPException, status
from fastapi.responses import Response
import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
import structlog

from app.api.mappers import map_image_to_context_schema
from app.api.rotation_rules import evaluate_rule
from app.core.image_transcode import (
    OutputFormat,
    prepare_wallpaper_bytes_response,
    prepare_wallpaper_response,
)
from app.core.rotation import log_rotation
from app.core.vault_health import (
    VaultHealthEntry,
    get_all_vault_health,
    get_online_vault_ids,
    get_vault_health,
)
from app.crud import cross_vault_playlist as crud_cross_vault
from app.crud import image as crud_image
from app.crud import playlist as crud_playlist
from app.crud import rotation_rule as crud_rotation_rule
from app.crud import settings as crud_settings
from app.models.settings import Setting
from app.schemas.settings import SettingUpdate

logger = structlog.get_logger(__name__)

REMOTE_COUNT_TIMEOUT_S = 5.0
REMOTE_FETCH_TIMEOUT_S = 20.0


@dataclass
class EffectiveRotationConfig:
    source: str = "entire_library"
    vault_ids: str = "main"
    playlist_id: Optional[int] = None
    playlist_vault_id: Optional[str] = None
    favorite_probability: float = 0.4
    style: str = "fill"


@dataclass
class VaultCandidate:
    vault_id: str
    vault_name: str
    is_main: bool
    url: Optional[str] = None
    api_key: Optional[str] = None
    eligible_count: int = 0
    favorite_count: int = 0


async def get_local_vault_identity(db: AsyncSession) -> tuple[str, str]:
    """Return (vault_id, vault_name) for this backend instance."""
    vault_id_setting = await crud_settings.get_setting(db, key="vault_id")
    if not vault_id_setting or not vault_id_setting.value:
        new_id = str(uuid.uuid4())
        vault_id_setting = await crud_settings.update_setting(
            db,
            key="vault_id",
            setting=SettingUpdate(
                value=new_id,
                description="Unique identifier for this vault instance",
            ),
        )
        await db.commit()

    vault_name_setting = await crud_settings.get_setting(db, key="vault_name")
    vault_name = (
        vault_name_setting.value
        if (vault_name_setting and vault_name_setting.value)
        else (socket.gethostname() or "Local Vault")
    )
    return vault_id_setting.value, vault_name


def parse_vault_ids_spec(spec: Optional[str]) -> tuple[str, List[str]]:
    """
    Parse a vault_ids specification into a mode and list of IDs.
    Modes:
    - 'main': only the Main Vault
    - 'all': Main Vault + all online connected vaults
    - 'subset': explicit list of vault IDs (may include 'main' or Main's vault_id)
    """
    if spec is None:
        return ("main", [])
    cleaned = spec.strip()
    if not cleaned or cleaned.lower() == "main":
        return ("main", [])
    if cleaned.lower() == "all":
        return ("all", [])

    if cleaned.startswith("["):
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, list):
                ids = [str(item).strip() for item in parsed if str(item).strip()]
                if not ids:
                    return ("main", [])
                if any(i.lower() == "all" for i in ids):
                    return ("all", [])
                return ("subset", ids)
        except (ValueError, TypeError):
            pass

    ids = [part.strip() for part in cleaned.split(",") if part.strip()]
    if not ids:
        return ("main", [])
    if any(i.lower() == "all" for i in ids):
        return ("all", [])
    return ("subset", ids)


async def resolve_effective_rotation_config(
    db: AsyncSession,
    target_monitor: Optional[str] = "all",
) -> EffectiveRotationConfig:
    """
    Resolve effective rotation config on the Main Vault following precedence:
    Monitor Override > Active Scheduled Rule > Global Settings.
    """
    res = await db.execute(select(Setting))
    settings_map = {s.key: s.value for s in res.scalars().all() if s.value is not None}

    def get_val(key: str, default: str = "") -> str:
        return settings_map.get(key, default)

    try:
        global_fav = float(get_val("favorite_rotation_probability", "0.4"))
    except ValueError:
        global_fav = 0.4

    global_play_raw = get_val("wallpaper_rotation_playlist_id", "").strip()
    global_play_id = int(global_play_raw) if global_play_raw.isdigit() else None

    effective = EffectiveRotationConfig(
        source=get_val("wallpaper_rotation_source", "entire_library") or "entire_library",
        vault_ids=get_val("wallpaper_rotation_vault_ids", "main") or "main",
        playlist_id=global_play_id,
        playlist_vault_id=get_val("wallpaper_rotation_playlist_vault_id", "") or None,
        favorite_probability=global_fav,
        style=get_val("wallpaper_rotation_style", "fill") or "fill",
    )

    # Check monitor override first when targeting a specific monitor index
    mon_key = (target_monitor or "all").strip()
    if mon_key != "all" and mon_key.isdigit():
        override_raw = get_val(f"monitor_{mon_key}_override_enabled", "false").lower()
        if override_raw == "true":
            mon_play_raw = get_val(
                f"monitor_{mon_key}_wallpaper_rotation_playlist_id",
                global_play_raw,
            ).strip()
            mon_play_id = int(mon_play_raw) if mon_play_raw.isdigit() else None
            try:
                mon_fav = float(
                    get_val(
                        f"monitor_{mon_key}_favorite_rotation_probability",
                        str(global_fav),
                    )
                )
            except ValueError:
                mon_fav = global_fav

            return EffectiveRotationConfig(
                source=get_val(
                    f"monitor_{mon_key}_wallpaper_rotation_source",
                    effective.source,
                )
                or effective.source,
                vault_ids=get_val(
                    f"monitor_{mon_key}_wallpaper_rotation_vault_ids",
                    effective.vault_ids,
                )
                or effective.vault_ids,
                playlist_id=mon_play_id,
                playlist_vault_id=get_val(
                    f"monitor_{mon_key}_wallpaper_rotation_playlist_vault_id",
                    effective.playlist_vault_id or "",
                )
                or None,
                favorite_probability=mon_fav,
                style=get_val(
                    f"monitor_{mon_key}_wallpaper_rotation_style",
                    effective.style,
                )
                or effective.style,
            )

    # Check active scheduled rule
    enabled_rules = await crud_rotation_rule.get_active_rotation_rules(db)
    now = datetime.now()
    for rule in enabled_rules:
        if evaluate_rule(rule, now):
            effective.source = rule.source
            if rule.source == "entire_library":
                if getattr(rule, "vault_ids", None):
                    effective.vault_ids = rule.vault_ids
                effective.playlist_id = None
                effective.playlist_vault_id = None
            elif rule.source == "playlist":
                effective.playlist_id = rule.playlist_id
                effective.playlist_vault_id = getattr(rule, "playlist_vault_id", None) or None
            if rule.style:
                effective.style = rule.style
            break

    return effective


def _build_auth_headers(api_key: Optional[str]) -> Dict[str, str]:
    if api_key:
        return {"X-API-Key": api_key}
    return {}


async def fetch_remote_image_context(
    client: httpx.AsyncClient,
    vault_id: str,
    vault_url: str,
    vault_label: Optional[str],
    headers: Dict[str, str],
    image_id: int,
    fallback_image: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """
    Best-effort fetch of ImageWithContext JSON from a secondary/remote vault.
    Safely tolerates non-JSON test mocks or older remote vault versions.
    """
    for suffix in (f"/api/images/{image_id}/context", f"/api/images/{image_id}"):
        try:
            resp = await client.get(f"{vault_url}{suffix}", headers=headers)
            if resp.status_code == status.HTTP_200_OK:
                data = resp.json()
                if isinstance(data, dict) and "id" in data:
                    data.setdefault("set_title", data.get("filename", ""))
                    data.setdefault("creator_names", [])
                    data["vault_id"] = vault_id
                    data["vault_label"] = vault_label
                    return data
        except (httpx.RequestError, ValueError, TypeError):
            continue

    if isinstance(fallback_image, dict) and "id" in fallback_image:
        enriched = dict(fallback_image)
        enriched.setdefault("set_title", enriched.get("filename", ""))
        enriched.setdefault("creator_names", [])
        enriched["vault_id"] = vault_id
        enriched["vault_label"] = vault_label
        return enriched

    return None


async def serve_remote_vault_image_by_id(
    db: AsyncSession,
    vault_entry: VaultHealthEntry,
    image_id: int,
    aspect_ratio: Optional[str] = None,
    target_monitor: Optional[str] = "all",
    log_rot: bool = False,
    target_width: Optional[int] = None,
    target_height: Optional[int] = None,
    output_format: Optional[OutputFormat] = None,
    fallback_meta: Optional[Dict[str, Any]] = None,
    http_client_cls: Any = None,
) -> Response:
    """
    Fetch image bytes (and best-effort context metadata) from a secondary/remote vault,
    optionally transcode/downscale for native wallpaper apply, and log rotation history.
    """
    client_cls = http_client_cls or httpx.AsyncClient
    headers = _build_auth_headers(vault_entry.api_key)
    file_params: Dict[str, Any] = {}
    if target_width is not None:
        file_params["target_width"] = target_width
    if target_height is not None:
        file_params["target_height"] = target_height
    if output_format is not None:
        file_params["format"] = output_format

    file_url = f"{vault_entry.url}/api/images/file/{image_id}"
    try:
        async with client_cls(timeout=REMOTE_FETCH_TIMEOUT_S) as client:
            if file_params:
                resp = await client.get(file_url, headers=headers, params=file_params)
            else:
                resp = await client.get(file_url, headers=headers)

            if resp.status_code != status.HTTP_200_OK:
                raise HTTPException(
                    status_code=resp.status_code,
                    detail=f"Remote vault returned status {resp.status_code}",
                )

            raw_bytes = resp.content
            content_type = resp.headers.get("content-type", "image/jpeg")

            remote_meta: Optional[Dict[str, Any]] = None
            if log_rot:
                remote_meta = await fetch_remote_image_context(
                    client=client,
                    vault_id=vault_entry.vault_id,
                    vault_url=vault_entry.url,
                    vault_label=vault_entry.vault_name,
                    headers=headers,
                    image_id=image_id,
                    fallback_image=fallback_meta,
                )
                effective_ratio = aspect_ratio or (
                    remote_meta.get("aspect_ratio_label") if remote_meta else None
                )
                await log_rotation(
                    db,
                    image_id=None,
                    aspect_ratio=effective_ratio,
                    target_monitor=target_monitor,
                    vault_id=vault_entry.vault_id,
                    vault_image_id=image_id,
                    remote_image_meta=remote_meta,
                )

            filename = remote_meta.get("filename") if remote_meta else None
            return await prepare_wallpaper_bytes_response(
                raw_bytes,
                content_type=content_type,
                filename=filename,
                target_width=target_width,
                target_height=target_height,
                output_format=output_format,
            )
    except httpx.RequestError as exc:
        logger.error(
            "Failed to proxy image file from remote vault",
            vault_id=vault_entry.vault_id,
            image_id=image_id,
            error=str(exc),
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to communicate with vault '{vault_entry.vault_name or vault_entry.vault_id}': {exc}",
        ) from exc


async def _serve_local_db_image(
    db: AsyncSession,
    db_image: Any,
    target_monitor: Optional[str],
    log_rot: bool,
    target_width: Optional[int],
    target_height: Optional[int],
    output_format: Optional[OutputFormat],
) -> Response:
    if log_rot:
        await log_rotation(
            db,
            image_id=db_image.id,
            aspect_ratio=db_image.aspect_ratio_label,
            target_monitor=target_monitor,
        )

    file_path = Path(db_image.local_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Image file not found on disk")

    return await prepare_wallpaper_response(
        file_path,
        filename=db_image.filename,
        target_width=target_width,
        target_height=target_height,
        output_format=output_format,
    )


def _resolve_candidate_vaults(
    local_vault_id: str,
    local_vault_name: str,
    vault_ids_spec: Optional[str],
) -> List[VaultCandidate]:
    mode, requested_ids = parse_vault_ids_spec(vault_ids_spec)
    all_health = get_all_vault_health()

    main_candidate = VaultCandidate(
        vault_id=local_vault_id,
        vault_name=local_vault_name,
        is_main=True,
    )

    if mode == "main":
        return [main_candidate]

    candidates: List[VaultCandidate] = []
    seen_ids: set[str] = set()

    if mode == "all":
        candidates.append(main_candidate)
        seen_ids.add(local_vault_id)
        for v_id, entry in all_health.items():
            if entry.is_online and v_id not in seen_ids:
                candidates.append(
                    VaultCandidate(
                        vault_id=v_id,
                        vault_name=entry.vault_name or v_id,
                        is_main=False,
                        url=entry.url,
                        api_key=entry.api_key,
                    )
                )
                seen_ids.add(v_id)
        return candidates

    # mode == "subset"
    for req_id in requested_ids:
        if req_id.lower() in ("main", "local-vault") or req_id == local_vault_id:
            if local_vault_id not in seen_ids:
                candidates.append(main_candidate)
                seen_ids.add(local_vault_id)
            continue

        entry = all_health.get(req_id)
        if entry and entry.is_online and req_id not in seen_ids:
            candidates.append(
                VaultCandidate(
                    vault_id=req_id,
                    vault_name=entry.vault_name or req_id,
                    is_main=False,
                    url=entry.url,
                    api_key=entry.api_key,
                )
            )
            seen_ids.add(req_id)

    return candidates


def _build_filter_query_params(
    tags: Optional[List[str]] = None,
    aspect_ratio_label: Optional[str] = None,
    min_width: Optional[int] = None,
    min_height: Optional[int] = None,
    creator_id: Optional[int] = None,
    rating: Optional[str] = None,
    orientation: Optional[str] = None,
    favorite_probability: Optional[float] = None,
) -> List[tuple[str, str]]:
    params: List[tuple[str, str]] = []
    if tags:
        for t in tags:
            params.append(("tags", t))
    if aspect_ratio_label:
        params.append(("aspect_ratio_label", aspect_ratio_label))
    if min_width is not None:
        params.append(("min_width", str(min_width)))
    if min_height is not None:
        params.append(("min_height", str(min_height)))
    if creator_id is not None:
        params.append(("creator_id", str(creator_id)))
    if rating:
        params.append(("rating", rating))
    if orientation:
        params.append(("orientation", orientation))
    if favorite_probability is not None:
        params.append(("favorite_probability", str(favorite_probability)))
    return params


async def _populate_candidate_counts(
    db: AsyncSession,
    candidate: VaultCandidate,
    tags: Optional[List[str]],
    aspect_ratio_label: Optional[str],
    min_width: Optional[int],
    min_height: Optional[int],
    creator_id: Optional[int],
    rating: Optional[str],
    orientation: Optional[str],
) -> VaultCandidate:
    if candidate.is_main:
        eligible, favorites = await crud_image.get_random_eligible_counts(
            db,
            tags=tags,
            aspect_ratio_label=aspect_ratio_label,
            min_width=min_width,
            min_height=min_height,
            creator_id=creator_id,
            rating=rating,
            orientation=orientation,
        )
        candidate.eligible_count = eligible
        candidate.favorite_count = favorites
        return candidate

    if not candidate.url:
        return candidate

    params = _build_filter_query_params(
        tags=tags,
        aspect_ratio_label=aspect_ratio_label,
        min_width=min_width,
        min_height=min_height,
        creator_id=creator_id,
        rating=rating,
        orientation=orientation,
    )
    headers = _build_auth_headers(candidate.api_key)
    try:
        async with httpx.AsyncClient(timeout=REMOTE_COUNT_TIMEOUT_S) as client:
            resp = await client.get(
                f"{candidate.url}/api/images/random/count",
                params=params,
                headers=headers,
            )
            if resp.status_code == status.HTTP_200_OK:
                payload = resp.json()
                candidate.eligible_count = int(payload.get("eligible_count", 0))
                candidate.favorite_count = int(payload.get("favorite_count", 0))
            elif resp.status_code == status.HTTP_404_NOT_FOUND:
                # Fallback for older vault versions without /random/count: probe /api/images/ total
                fallback_resp = await client.get(
                    f"{candidate.url}/api/images/",
                    params=[("limit", "1"), *params],
                    headers=headers,
                )
                if fallback_resp.status_code == status.HTTP_200_OK:
                    total = int(fallback_resp.json().get("total", 0))
                    candidate.eligible_count = total
                    candidate.favorite_count = 0
    except (httpx.RequestError, ValueError, TypeError) as exc:
        logger.warning(
            "Skipping vault during count probe due to error",
            vault_id=candidate.vault_id,
            error=str(exc),
        )
    return candidate


async def select_and_serve_multi_vault_wallpaper(
    db: AsyncSession,
    source: Optional[str] = None,
    vault_ids: Optional[str] = None,
    playlist_id: Optional[int] = None,
    playlist_vault_id: Optional[str] = None,
    tags: Optional[List[str]] = None,
    aspect_ratio_label: Optional[str] = None,
    min_width: Optional[int] = None,
    min_height: Optional[int] = None,
    creator_id: Optional[int] = None,
    rating: Optional[str] = None,
    favorite_probability: Optional[float] = None,
    target_monitor: Optional[str] = "all",
    orientation: Optional[str] = None,
    log_rot: bool = False,
    target_width: Optional[int] = None,
    target_height: Optional[int] = None,
    output_format: Optional[OutputFormat] = None,
) -> Response:
    """
    Unified multi-vault rotation entrypoint for both Native Windows Changer and DisplayFusion.
    """
    local_vault_id, local_vault_name = await get_local_vault_identity(db)
    effective = await resolve_effective_rotation_config(db, target_monitor=target_monitor)

    eff_source = source or effective.source
    eff_vault_ids = vault_ids if vault_ids is not None else effective.vault_ids
    eff_playlist_id = playlist_id if playlist_id is not None else effective.playlist_id
    eff_playlist_vault_id = (
        playlist_vault_id if playlist_vault_id is not None else effective.playlist_vault_id
    )
    eff_fav_prob = (
        favorite_probability
        if favorite_probability is not None
        else effective.favorite_probability
    )

    if eff_source == "playlist":
        if not eff_playlist_id:
            raise HTTPException(status_code=400, detail="No playlist_id configured for playlist rotation")

        is_local_playlist = (
            not eff_playlist_vault_id
            or eff_playlist_vault_id.lower() in ("main", "local-vault")
            or eff_playlist_vault_id == local_vault_id
        )

        if is_local_playlist:
            playlist = await crud_playlist.get_playlist(db, eff_playlist_id)
            if playlist is None:
                raise HTTPException(status_code=404, detail="Playlist not found")

            if playlist.is_cross_vault:
                online_ids = get_online_vault_ids() | {local_vault_id}
                cvi = await crud_cross_vault.get_random_image(
                    db,
                    eff_playlist_id,
                    online_vault_ids=online_ids if online_ids else None,
                )
                if cvi is None:
                    raise HTTPException(
                        status_code=404,
                        detail="No online images found in this cross-vault playlist",
                    )
                if cvi.vault_id == local_vault_id or cvi.vault_id.lower() in ("main", "local-vault"):
                    db_img = await crud_image.get_image(db, cvi.image_id)
                    if db_img is None:
                        raise HTTPException(status_code=404, detail="Image not found in Main Vault")
                    return await _serve_local_db_image(
                        db,
                        db_img,
                        target_monitor=target_monitor,
                        log_rot=log_rot,
                        target_width=target_width,
                        target_height=target_height,
                        output_format=output_format,
                    )

                vh = get_vault_health(cvi.vault_id)
                if not vh or not vh.is_online:
                    raise HTTPException(status_code=502, detail=f"Source vault '{cvi.vault_id}' is offline")
                return await serve_remote_vault_image_by_id(
                    db=db,
                    vault_entry=vh,
                    image_id=cvi.image_id,
                    aspect_ratio=aspect_ratio_label,
                    target_monitor=target_monitor,
                    log_rot=log_rot,
                    target_width=target_width,
                    target_height=target_height,
                    output_format=output_format,
                )

            db_image = await crud_image.get_random_image(
                db,
                tags=tags,
                aspect_ratio_label=aspect_ratio_label,
                min_width=min_width,
                min_height=min_height,
                creator_id=creator_id,
                playlist_id=eff_playlist_id,
                rating=rating,
                favorite_probability=eff_fav_prob,
                orientation=orientation,
            )
            if db_image is None:
                raise HTTPException(status_code=404, detail="No images found matching criteria in this playlist")
            return await _serve_local_db_image(
                db,
                db_image,
                target_monitor=target_monitor,
                log_rot=log_rot,
                target_width=target_width,
                target_height=target_height,
                output_format=output_format,
            )

        # Secondary local or remote vault playlist (regular or Smart Playlist)
        vh = get_vault_health(eff_playlist_vault_id)
        if not vh or not vh.is_online:
            raise HTTPException(
                status_code=503,
                detail=f"Playlist source vault '{eff_playlist_vault_id}' is offline or unavailable",
            )

        headers = _build_auth_headers(vh.api_key)
        params = _build_filter_query_params(
            tags=tags,
            aspect_ratio_label=aspect_ratio_label,
            min_width=min_width,
            min_height=min_height,
            creator_id=creator_id,
            rating=rating,
            orientation=orientation,
            favorite_probability=eff_fav_prob,
        )
        params.append(("log_rotation", "false"))

        try:
            async with httpx.AsyncClient(timeout=REMOTE_FETCH_TIMEOUT_S) as client:
                rand_resp = await client.get(
                    f"{vh.url}/api/playlists/{eff_playlist_id}/random",
                    params=params,
                    headers=headers,
                )
                if rand_resp.status_code != status.HTTP_200_OK:
                    raise HTTPException(
                        status_code=rand_resp.status_code,
                        detail=f"Vault '{vh.vault_name or vh.vault_id}' playlist random returned {rand_resp.status_code}",
                    )
                picked_data = rand_resp.json()
                picked_id = int(picked_data["id"])
        except httpx.RequestError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Failed to query playlist on vault '{vh.vault_name or vh.vault_id}': {exc}",
            ) from exc

        return await serve_remote_vault_image_by_id(
            db=db,
            vault_entry=vh,
            image_id=picked_id,
            aspect_ratio=aspect_ratio_label or picked_data.get("aspect_ratio_label"),
            target_monitor=target_monitor,
            log_rot=log_rot,
            target_width=target_width,
            target_height=target_height,
            output_format=output_format,
            fallback_meta=picked_data,
        )

    # --- Entire Library mode across one or multiple vaults ---
    candidates = _resolve_candidate_vaults(
        local_vault_id=local_vault_id,
        local_vault_name=local_vault_name,
        vault_ids_spec=eff_vault_ids,
    )
    if not candidates:
        raise HTTPException(status_code=404, detail="No selected vaults are currently online")

    # Fast path when only Main Vault is targeted
    if len(candidates) == 1 and candidates[0].is_main:
        db_image = await crud_image.get_random_image(
            db,
            tags=tags,
            aspect_ratio_label=aspect_ratio_label,
            min_width=min_width,
            min_height=min_height,
            creator_id=creator_id,
            rating=rating,
            favorite_probability=eff_fav_prob,
            orientation=orientation,
        )
        if db_image is None:
            raise HTTPException(status_code=404, detail="No images found matching criteria")
        return await _serve_local_db_image(
            db,
            db_image,
            target_monitor=target_monitor,
            log_rot=log_rot,
            target_width=target_width,
            target_height=target_height,
            output_format=output_format,
        )

    # Probe counts sequentially for Main DB session + concurrently for remote HTTP vaults
    remote_tasks = []
    for cand in candidates:
        if cand.is_main:
            await _populate_candidate_counts(
                db=db,
                candidate=cand,
                tags=tags,
                aspect_ratio_label=aspect_ratio_label,
                min_width=min_width,
                min_height=min_height,
                creator_id=creator_id,
                rating=rating,
                orientation=orientation,
            )
        else:
            remote_tasks.append(
                _populate_candidate_counts(
                    db=db,
                    candidate=cand,
                    tags=tags,
                    aspect_ratio_label=aspect_ratio_label,
                    min_width=min_width,
                    min_height=min_height,
                    creator_id=creator_id,
                    rating=rating,
                    orientation=orientation,
                )
            )
    if remote_tasks:
        await asyncio.gather(*remote_tasks)

    remaining = [c for c in candidates if c.eligible_count > 0]
    if not remaining:
        raise HTTPException(
            status_code=404,
            detail="No eligible wallpapers found across selected online vaults",
        )

    want_favorite = random.random() < eff_fav_prob

    while remaining:
        total_favorites = sum(c.favorite_count for c in remaining)
        use_favorite_weights = want_favorite and total_favorites > 0
        weights = (
            [c.favorite_count for c in remaining]
            if use_favorite_weights
            else [c.eligible_count for c in remaining]
        )
        chosen = random.choices(remaining, weights=weights, k=1)[0]
        target_fav_prob = 1.0 if (use_favorite_weights and chosen.favorite_count > 0) else 0.0

        if chosen.is_main:
            db_image = await crud_image.get_random_image(
                db,
                tags=tags,
                aspect_ratio_label=aspect_ratio_label,
                min_width=min_width,
                min_height=min_height,
                creator_id=creator_id,
                rating=rating,
                favorite_probability=target_fav_prob,
                orientation=orientation,
            )
            if db_image is not None:
                return await _serve_local_db_image(
                    db,
                    db_image,
                    target_monitor=target_monitor,
                    log_rot=log_rot,
                    target_width=target_width,
                    target_height=target_height,
                    output_format=output_format,
                )
            remaining = [c for c in remaining if c.vault_id != chosen.vault_id]
            continue

        vh = get_vault_health(chosen.vault_id)
        if not vh or not vh.is_online:
            remaining = [c for c in remaining if c.vault_id != chosen.vault_id]
            continue

        headers = _build_auth_headers(vh.api_key)
        params = _build_filter_query_params(
            tags=tags,
            aspect_ratio_label=aspect_ratio_label,
            min_width=min_width,
            min_height=min_height,
            creator_id=creator_id,
            rating=rating,
            orientation=orientation,
            favorite_probability=target_fav_prob,
        )
        params.append(("log_rotation", "false"))

        try:
            async with httpx.AsyncClient(timeout=REMOTE_FETCH_TIMEOUT_S) as client:
                rand_resp = await client.get(
                    f"{vh.url}/api/images/random",
                    params=params,
                    headers=headers,
                )
                if rand_resp.status_code != status.HTTP_200_OK:
                    logger.warning(
                        "Remote vault random image returned non-200; retrying remaining vaults",
                        vault_id=chosen.vault_id,
                        status_code=rand_resp.status_code,
                    )
                    remaining = [c for c in remaining if c.vault_id != chosen.vault_id]
                    continue
                picked_data = rand_resp.json()
                picked_id = int(picked_data["id"])

            return await serve_remote_vault_image_by_id(
                db=db,
                vault_entry=vh,
                image_id=picked_id,
                aspect_ratio=aspect_ratio_label or picked_data.get("aspect_ratio_label"),
                target_monitor=target_monitor,
                log_rot=log_rot,
                target_width=target_width,
                target_height=target_height,
                output_format=output_format,
                fallback_meta=picked_data,
            )
        except (httpx.RequestError, HTTPException, ValueError, KeyError) as exc:
            logger.warning(
                "Remote vault fetch failed during multi-vault rotation; falling back",
                vault_id=chosen.vault_id,
                error=str(exc),
            )
            remaining = [c for c in remaining if c.vault_id != chosen.vault_id]

    raise HTTPException(
        status_code=404,
        detail="Failed to retrieve an eligible wallpaper from any selected online vault",
    )


__all__ = [
    "EffectiveRotationConfig",
    "VaultCandidate",
    "fetch_remote_image_context",
    "get_local_vault_identity",
    "map_image_to_context_schema",
    "parse_vault_ids_spec",
    "resolve_effective_rotation_config",
    "select_and_serve_multi_vault_wallpaper",
    "serve_remote_vault_image_by_id",
]
