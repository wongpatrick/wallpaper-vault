"""
Desktop wallpaper rotation history helper and real-time SSE broadcaster.
"""
from datetime import datetime, timezone
import json
import asyncio
from typing import Optional, Dict, Any, Set
from sqlalchemy.ext.asyncio import AsyncSession
from app.models.rotation_history import RotationHistory
from app.core.vault_health import get_vault_health

class RotationBroadcaster:
    def __init__(self):
        self.subscribers: Set[asyncio.Queue] = set()

    def subscribe(self) -> asyncio.Queue:
        queue = asyncio.Queue()
        self.subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self.subscribers.discard(queue)

    async def broadcast(self, event_data: Dict[str, Any]) -> None:
        if not self.subscribers:
            return
        
        message = json.dumps(event_data)
        for queue in self.subscribers:
            await queue.put(message)

rotation_broadcaster = RotationBroadcaster()

def build_fallback_remote_image_meta(
    vault_id: str,
    vault_image_id: int,
    aspect_ratio: Optional[str] = None,
    vault_label: Optional[str] = None,
) -> Dict[str, Any]:
    """Construct a valid ImageWithContext-compatible dictionary when remote JSON metadata is unavailable."""
    vh = get_vault_health(vault_id)
    resolved_label = vault_label or (vh.vault_name if vh else None) or vault_id[:8]
    return {
        "id": vault_image_id,
        "set_id": 0,
        "filename": f"Wallpaper #{vault_image_id}",
        "local_path": "",
        "phash": None,
        "width": None,
        "height": None,
        "file_size": None,
        "aspect_ratio": None,
        "aspect_ratio_label": aspect_ratio or "16:9",
        "sort_order": 0,
        "notes": None,
        "rating": "safe",
        "dominant_color": None,
        "focal_point_x": 50,
        "focal_point_y": 50,
        "is_favorite": False,
        "is_blacklisted": False,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "tags": [],
        "characters": [],
        "set_title": f"{resolved_label} Wallpaper #{vault_image_id}",
        "creator_names": [],
        "vault_id": vault_id,
        "vault_label": resolved_label,
    }


async def log_rotation(
    db: AsyncSession,
    image_id: Optional[int] = None,
    aspect_ratio: Optional[str] = None,
    target_monitor: Optional[str] = "all",
    vault_id: Optional[str] = None,
    vault_image_id: Optional[int] = None,
    remote_image_meta: Optional[Dict[str, Any]] = None,
) -> None:
    """Logs a rotation event to the database and broadcasts it to all connected SSE clients."""
    effective_remote_meta: Optional[Dict[str, Any]] = None
    if image_id is None and vault_id is not None and vault_image_id is not None:
        vh = get_vault_health(vault_id)
        v_label = vh.vault_name if vh else None
        if isinstance(remote_image_meta, dict) and "id" in remote_image_meta:
            effective_remote_meta = dict(remote_image_meta)
            effective_remote_meta.setdefault("set_id", 0)
            effective_remote_meta.setdefault("filename", f"Wallpaper #{vault_image_id}")
            effective_remote_meta.setdefault("local_path", "")
            effective_remote_meta.setdefault("created_at", datetime.now(timezone.utc).isoformat())
            effective_remote_meta.setdefault("set_title", effective_remote_meta.get("filename", ""))
            effective_remote_meta.setdefault("creator_names", [])
            effective_remote_meta.setdefault("tags", [])
            effective_remote_meta.setdefault("characters", [])
            effective_remote_meta["vault_id"] = vault_id
            effective_remote_meta["vault_label"] = effective_remote_meta.get("vault_label") or v_label
        else:
            effective_remote_meta = build_fallback_remote_image_meta(
                vault_id=vault_id,
                vault_image_id=vault_image_id,
                aspect_ratio=aspect_ratio,
                vault_label=v_label,
            )

    # Write the history record
    history_entry = RotationHistory(
        image_id=image_id,
        aspect_ratio=aspect_ratio,
        vault_id=vault_id,
        vault_image_id=vault_image_id,
        metadata_json=json.dumps(effective_remote_meta) if effective_remote_meta is not None else None,
    )
    db.add(history_entry)
    await db.commit()
    await db.refresh(history_entry)
    
    # Save the active image ID for this monitor in the settings registry so it persists across refreshes
    from app.models.settings import Setting
    from sqlalchemy import select
    
    active_val = str(image_id) if image_id is not None else (f"{vault_id}:{vault_image_id}" if vault_id else "")
    if active_val:
        keys_to_update = ["wallpaper_active_image_id"]
        if target_monitor is not None and target_monitor != "all":
            keys_to_update.append(f"monitor_{target_monitor}_active_image_id")
            
        for key in keys_to_update:
            stmt = select(Setting).where(Setting.key == key)
            res = await db.execute(stmt)
            setting = res.scalar_one_or_none()
            if setting:
                setting.value = active_val
            else:
                setting = Setting(key=key, value=active_val, description=f"Active image ID for {key}")
                db.add(setting)
                
        await db.commit()
    
    if image_id is not None:
        # Import locally to avoid circular dependencies
        from app.crud.image import get_image
        from app.api.mappers import map_image_to_context_schema
        
        db_image = await get_image(db, image_id)
        if db_image:
            schema_img = map_image_to_context_schema(db_image)
            await rotation_broadcaster.broadcast({
                "event": "rotation",
                "image": schema_img.model_dump(),
                "target_monitor": target_monitor
            })
    elif vault_id is not None and vault_image_id is not None:
        await rotation_broadcaster.broadcast({
            "event": "rotation",
            "is_cross_vault": True,
            "vault_id": vault_id,
            "vault_image_id": vault_image_id,
            "aspect_ratio": aspect_ratio,
            "image": effective_remote_meta,
            "target_monitor": target_monitor
        })

