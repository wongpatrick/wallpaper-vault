"""
Pydantic schemas for rotation history database entities.
"""
from datetime import datetime
from typing import Optional, Literal, List
from pydantic import BaseModel, Field, ConfigDict
from app.schemas.image import ImageDetail

class RotationHistoryBase(BaseModel):
    image_id: int = Field(..., description="ID of the served image.")
    aspect_ratio: Optional[str] = Field(None, description="Aspect ratio label at the time of rotation.")

class RotationHistoryCreate(RotationHistoryBase):
    pass

class RotationHistory(RotationHistoryBase):
    id: int
    timestamp: datetime = Field(..., description="Timestamp when the rotation occurred.")

    model_config = ConfigDict(from_attributes=True)

class RotationHistoryDetail(RotationHistory):
    image: Optional[ImageDetail] = Field(None, description="Detailed image details of the rotated wallpaper.")

class SetWallpaperRequest(BaseModel):
    image_id: int = Field(..., description="ID of the image to set as active wallpaper.")
    vault_id: Optional[str] = Field(None, description="Optional UUID of the owning vault when applying a cross-vault wallpaper.")
    target_monitor: Optional[str] = Field("all", description="Target monitor index ('all', '0', '1', etc.).")
    style: Optional[Literal["fill", "fit", "stretch", "center", "span", "tile"]] = Field("fill", description="Wallpaper fit style: 'fill', 'fit', 'stretch', 'center', 'span', 'tile'.")

class SetWallpaperResponse(BaseModel):
    status: str = Field("success", description="Status string.")
    image_id: int = Field(..., description="ID of the applied image.")
    vault_id: Optional[str] = Field(None, description="UUID of the owning vault if cross-vault.")
    target_monitor: str = Field("all", description="Target monitor index.")
    style: str = Field("fill", description="Fit style applied.")

class RotationTopImage(BaseModel):
    image: ImageDetail = Field(..., description="Detailed image record.")
    play_count: int = Field(..., description="Number of times shown in the selected window.")
    last_shown: datetime = Field(..., description="Timestamp of the most recent rotation in the window.")

class RotationDailyCount(BaseModel):
    date: str = Field(..., description="UTC date string in YYYY-MM-DD format.")
    count: int = Field(..., description="Number of rotations recorded on this date.")

class RotationAnalyticsResponse(BaseModel):
    days: int = Field(..., description="Trailing day window applied (0 means all time).")
    total_rotations: int = Field(..., description="Total rotations logged for local images in the window.")
    unique_images_shown: int = Field(..., description="Unique local images shown in the window.")
    total_library_images: int = Field(..., description="Total local images in the library.")
    never_shown_count: int = Field(..., description="Total local images never shown in rotation history (all time).")
    library_coverage_pct: float = Field(..., description="Percentage of library images shown at least once (all time).")
    top_images: List[RotationTopImage] = Field(default_factory=list, description="Top shown images in the window (max 10).")
    daily_counts: List[RotationDailyCount] = Field(default_factory=list, description="Daily rotation counts ordered ascending.")

