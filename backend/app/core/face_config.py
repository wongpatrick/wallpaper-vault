"""
Face detection configuration dataclass and database settings loader.
"""
from dataclasses import dataclass
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.face_detection import MODE_BOTH, VALID_FACE_DETECTION_MODES
from app.crud.settings import get_setting


@dataclass(frozen=True)
class FaceDetectionConfig:
    """Configuration controlling optional face-detection focal point and cropping."""

    enabled: bool = False
    mode: str = MODE_BOTH


async def load_face_detection_config(db: AsyncSession) -> FaceDetectionConfig:
    """Loads face detection settings from the database with safe defaults."""
    enabled_setting = await get_setting(db, "face_detection_enabled")
    enabled = (
        enabled_setting.value.lower() in ("true", "1", "yes")
        if enabled_setting and enabled_setting.value
        else False
    )

    mode_setting = await get_setting(db, "face_detection_mode")
    raw_mode = mode_setting.value.strip().lower() if mode_setting and mode_setting.value else MODE_BOTH
    mode = raw_mode if raw_mode in VALID_FACE_DETECTION_MODES else MODE_BOTH

    return FaceDetectionConfig(enabled=enabled, mode=mode)
