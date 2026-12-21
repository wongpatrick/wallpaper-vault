"""
Aspect ratio utilities and default constants.
"""
from typing import Optional
from sqlalchemy.ext.asyncio import AsyncSession
from app.crud.settings import get_setting

DEFAULT_HORIZONTAL_RATIO = "16x9"
DEFAULT_VERTICAL_RATIO = "9x16"
ASPECT_RATIO_TOLERANCE = 0.05
_RATIO_PARTS_COUNT = 2


def parse_positive_ratio(r_str: Optional[str]) -> Optional[float]:
    """Parses ratio string formatted like '16:9', '16/9', '16x9', or float into a positive float ratio.

    Returns None if the string is empty, malformed, or non-positive.
    """
    if not r_str:
        return None
    cleaned = r_str.strip().lower()
    if not cleaned:
        return None
    try:
        for sep in (":", "/", "x"):
            if sep in cleaned:
                parts = cleaned.split(sep)
                if len(parts) != _RATIO_PARTS_COUNT:
                    return None
                num, den = float(parts[0].strip()), float(parts[1].strip())
                if num <= 0 or den <= 0:
                    return None
                return num / den
        val = float(cleaned)
        return val if val > 0 else None
    except (ValueError, TypeError, ZeroDivisionError):
        return None


def parse_ratio(r_str: str, default: float) -> float:
    """Parses ratio string formatted like '16:9', '16/9', '16x9', or float into a float ratio value."""
    parsed = parse_positive_ratio(r_str)
    return parsed if parsed is not None else default


async def get_aspect_ratio_labels(db: AsyncSession) -> tuple[str, str]:
    """Fetches horizontal and vertical target ratio settings from the DB,
    returning formatted labels with 'x' (e.g. ('16x9', '9x16')).
    """
    h_setting = await get_setting(db, "horizontal_target_ratio")
    v_setting = await get_setting(db, "vertical_target_ratio")
    
    h_raw = h_setting.value if h_setting and h_setting.value else "16/9"
    v_raw = v_setting.value if v_setting and v_setting.value else "9/16"
    
    h_label = h_raw.replace("/", "x")
    v_label = v_raw.replace("/", "x")
    return h_label, v_label
