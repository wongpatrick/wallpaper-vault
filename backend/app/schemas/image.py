"""
Pydantic schemas for image entities.
Defines models for creating, updating, bulk operations, and deduplication of images.
"""
from typing import Optional, List, Any
from pydantic import BaseModel, ConfigDict, Field, field_validator, computed_field

class ImageBase(BaseModel):
    filename: str = Field(..., description="The original filename of the image.")
    local_path: str = Field(..., description="The absolute local path to the image file on disk.")
    phash: Optional[str] = Field(None, description="Perceptual hash used to detect visually similar or duplicate images.")
    width: Optional[int] = Field(None, description="Image width in pixels.")
    height: Optional[int] = Field(None, description="Image height in pixels.")
    file_size: Optional[int] = Field(None, description="Image file size in bytes.")
    aspect_ratio: Optional[float] = Field(None, description="Calculated aspect ratio (width / height).")
    aspect_ratio_label: Optional[str] = Field(None, description="Human-readable aspect ratio label (e.g., '16:9', 'Ultrawide').")
    sort_order: Optional[int] = Field(0, description="Display order within a set. Lower numbers appear first.")
    notes: Optional[str] = Field(None, description="User-provided notes or description for the image.")
    rating: Optional[str] = Field("questionable", description="Content rating (e.g., 'safe', 'questionable', 'explicit').")
    dominant_color: Optional[str] = Field(None, description="Hex code of the image's dominant color extracted during import.")
    focal_point_x: Optional[int] = Field(50, description="Computed X percentage for the focal point.")
    focal_point_y: Optional[int] = Field(50, description="Computed Y percentage for the focal point.")
    is_favorite: bool = Field(False, description="Whether this image is marked as a favorite wallpaper.")
    is_blacklisted: bool = Field(False, description="Whether this image is blacklisted from rotations.")
class ImageCreate(ImageBase):
    pass

class ImageUpdate(BaseModel):
    filename: Optional[str] = Field(None, description="The original filename of the image.")
    notes: Optional[str] = Field(None, description="User-provided notes or description for the image.")
    sort_order: Optional[int] = Field(None, description="Display order within a set.")
    phash: Optional[str] = Field(None, description="Perceptual hash.")
    width: Optional[int] = Field(None, description="Image width in pixels.")
    height: Optional[int] = Field(None, description="Image height in pixels.")
    file_size: Optional[int] = Field(None, description="Image file size in bytes.")
    aspect_ratio: Optional[float] = Field(None, description="Calculated aspect ratio.")
    aspect_ratio_label: Optional[str] = Field(None, description="Human-readable aspect ratio label.")
    local_path: Optional[str] = Field(None, description="The absolute local path to the image file.")
    rating: Optional[str] = Field(None, description="Content rating.")
    dominant_color: Optional[str] = Field(None, description="Hex code of the dominant color.")
    focal_point_x: Optional[int] = Field(None, description="Computed X percentage for the focal point.")
    focal_point_y: Optional[int] = Field(None, description="Computed Y percentage for the focal point.")
    is_favorite: Optional[bool] = Field(None, description="Whether this image is marked as a favorite wallpaper.")
    is_blacklisted: Optional[bool] = Field(None, description="Whether this image is blacklisted from rotations.")
    tags: Optional[list[str]] = Field(None, description="Updated list of tag names for this image.")
    characters: Optional[list[str]] = Field(None, description="Updated list of character names for this image.")

class Image(ImageBase):
    id: int = Field(..., description="Unique database identifier for the image.")
    set_id: int = Field(..., description="ID of the set this image belongs to.")
    created_at: str = Field(..., description="Timestamp when the image was added to the database.")
    vault_id: Optional[str] = Field(None, description="Optional UUID of the owning vault when served across vaults.")
    vault_label: Optional[str] = Field(None, description="Optional display name of the owning vault.")

    @computed_field
    def date_added(self) -> str:
        return self.created_at

    model_config = ConfigDict(from_attributes=True)

class RandomEligibleCountResponse(BaseModel):
    eligible_count: int = Field(..., description="Total non-blacklisted images matching the rotation filters.")
    favorite_count: int = Field(..., description="Total favorite non-blacklisted images matching the rotation filters.")

class ImageDetail(Image):
    tags: list[str] = Field(default_factory=list, description="List of descriptive tag names for the image.")
    characters: list[str] = Field(default_factory=list, description="List of character names for the image.")

    @field_validator('tags', mode='before')
    @classmethod
    def extract_tag_names(cls, v):
        if not v:
            return []
        return [tag.name if hasattr(tag, 'name') else str(tag) for tag in v]

    @field_validator('characters', mode='before')
    @classmethod
    def extract_character_names(cls, v):
        if not v:
            return []
        return [f"{c.name} ({c.franchise.name})" if hasattr(c, 'franchise') and c.franchise else (c.name if hasattr(c, 'name') else str(c)) for c in v]

class ImageWithContext(Image):
    set_title: str = Field(..., description="The title of the set this image belongs to.")
    creator_names: List[str] = Field(..., description="List of creator names associated with this image's set.")

class DuplicateGroup(BaseModel):
    group_id: str = Field(default="", description="Unique identifier for this duplicate group.")
    phash: str = Field(..., description="The perceptual hash shared by this group of duplicates.")
    images: List[ImageWithContext] = Field(..., description="List of visually similar images in this group.")
    recommended_keep_id: int = Field(..., description="The ID of the image recommended to be kept (usually highest resolution).")
    max_distance: int = Field(0, description="Maximum pairwise Hamming distance among images in this group.")
    similarity_percentage: float = Field(100.0, description="Calculated similarity percentage of this group.")

    def model_post_init(self, __context: Any) -> None:
        if not self.group_id:
            self.group_id = self.phash

class DuplicateResolutionRequest(BaseModel):
    keep_image_id: int = Field(..., description="The ID of the image to keep. All others will be deleted.")
    remove_image_ids: List[int] = Field(..., description="List of image IDs to permanently delete from disk and database.")

from app.core.enums import BulkOperationMode  # noqa: E402

class ImageBulkUpdate(BaseModel):
    image_ids: list[int] = Field(..., description="List of image IDs to apply the bulk update to.")
    update_data: ImageUpdate = Field(..., description="The data to apply to all selected images.")
    operation_mode: BulkOperationMode = Field(BulkOperationMode.APPEND, description="How to apply list-like fields (e.g., tags, characters, notes). APPEND, REPLACE, or REMOVE.")

class ImagePage(BaseModel):
    items: List[ImageWithContext] = Field(..., description="Paginated list of images.")
    total: int = Field(..., description="Total number of images matching the query.")
    skip: int = Field(..., description="Number of items skipped.")
    limit: int = Field(..., description="Maximum number of items returned.")

class ImageBulkMove(BaseModel):
    image_ids: List[int] = Field(..., description="List of image IDs to move.")
    target_set_id: int = Field(..., description="The ID of the destination set.")

class ImageValidationItem(BaseModel):
    local_path: str
    filename: str
    is_valid: bool
    error: Optional[str] = None
    phash: Optional[str] = None
    is_duplicate: bool
    existing_image_id: Optional[int] = None
    existing_set_title: Optional[str] = None
    existing_creator_names: list[str] = Field(default_factory=list)

class ImageImportValidationRequest(BaseModel):
    local_paths: list[str] = Field(..., description="List of local absolute file paths (files or folders) to validate.")

class ImageImportValidationResponse(BaseModel):
    items: list[ImageValidationItem]

class ImageImportItem(BaseModel):
    local_path: str
    filename: Optional[str] = None
    rating: Optional[str] = None
    tags: Optional[list[str]] = None

class ImageImportRequest(BaseModel):
    items: list[ImageImportItem] = Field(..., description="List of items to import.")
    creator_name: Optional[str] = Field(None, description="Global creator/artist to assign by default.")
    set_title: Optional[str] = Field(None, description="Global set name/title to assign by default.")
    set_id: Optional[int] = Field(None, description="Global set ID to import into, if assigning to an existing set.")
    library_path_id: Optional[int] = Field(None, description="Optional library path ID to import into.")
    tags: Optional[list[str]] = Field(None, description="Global tags to assign to all imported files.")
    rating: Optional[str] = Field("questionable", description="Global content rating.")
    delete_source: bool = Field(False, description="Whether to delete source files after successful import.")

class ImageCropRequest(BaseModel):
    aspect_ratio: Optional[str] = Field(None, description="Target aspect ratio, e.g. '16:9', '21:9', '16:10', '9:16'")
    x: Optional[int] = Field(None, description="Top-left X coordinate for custom crop")
    y: Optional[int] = Field(None, description="Top-left Y coordinate for custom crop")
    width: Optional[int] = Field(None, description="Width for custom crop")
    height: Optional[int] = Field(None, description="Height for custom crop")
    save_mode: str = Field("new", description="Save mode: 'new' or 'replace'")
    preview_only: bool = Field(False, description="If True, only return the calculated crop coordinates without performing the crop operation")

class ImageCropResponse(BaseModel):
    x: Optional[int] = Field(None, description="Calculated top-left X coordinate")
    y: Optional[int] = Field(None, description="Calculated top-left Y coordinate")
    width: Optional[int] = Field(None, description="Calculated crop width")
    height: Optional[int] = Field(None, description="Calculated crop height")
    image: Optional[ImageDetail] = Field(None, description="The resulting image object (populated when preview_only=False)")

class ImageImportCleanupRequest(BaseModel):
    paths: Optional[list[str]] = Field(default_factory=list, description="List of temp file paths or directory paths to remove.")
    session_id: Optional[str] = Field(None, description="Optional temp session uuid to remove.")

class ImageImportCleanupResponse(BaseModel):
    removed_count: int
    message: str
