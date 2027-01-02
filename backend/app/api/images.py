"""
API endpoints for fetching, updating, and managing images and their duplicates.
"""
from typing import Any
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from app.core.image_transcode import OutputFormat, prepare_wallpaper_response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.db.session import get_db
from app.api.deps import PaginationParams, pagination_params
from app.crud import image as crud_image

from app.services import duplicate_service, image_service
from app.schemas.image import (
    Image, ImageUpdate, ImageCreate, ImageBulkUpdate, ImageBulkMove,
    DuplicateGroup, DuplicateResolutionRequest, ImagePage, ImageDetail,
    ImageWithContext, RandomEligibleCountResponse,
    ImageCropRequest, ImageCropResponse
)
from app.models.image import Image as ImageModel
from app.core.exceptions import AppError
from app.core.rate_limit import limiter
from pathlib import Path
import subprocess
import structlog
import sys
import anyio

from app.api.mappers import map_image_to_context_schema, map_image_to_schema

logger = structlog.get_logger(__name__)

router = APIRouter()

@router.post("/bulk-update", response_model=int)
async def bulk_update_images(
    bulk_in: ImageBulkUpdate,
    db: AsyncSession = Depends(get_db)
) -> int:
    """
    Apply a bulk update to multiple images simultaneously.
    
    This endpoint takes a list of image IDs and a data payload, applying the changes to all specified images in a single transaction. List-like fields (e.g. tags) can be appended or overwritten based on the operation_mode.
    """
    count = await image_service.bulk_update_images(db=db, bulk_in=bulk_in)
    logger.info("Bulk updated images", count=count, mode=bulk_in.operation_mode)
    return count


@router.post("/bulk-move", response_model=int)
async def bulk_move_images(
    move_in: ImageBulkMove,
    db: AsyncSession = Depends(get_db)
) -> int:
    """
    Move multiple images to a different set.
    """
    try:
        count = await image_service.bulk_move_images(db=db, move_in=move_in)
        logger.info("Bulk moved images", count=count, target_set_id=move_in.target_set_id)
        return count
    except AppError as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.get("/", response_model=ImagePage)
async def read_images(
    pagination: PaginationParams = Depends(pagination_params),
    search: Optional[str] = None,
    rating: Optional[str] = None,
    tag: Optional[str] = Query(None, description="Filter by a single tag (matches image or set tags)"),
    color: Optional[str] = Query(None, description="Filter by dominant color bucket"),
    color_tolerance: int = Query(30, description="Tolerance for hue matching in degrees (0-180)"),
    character: Optional[list[str]] = Query(None, description="Filter by character names"),
    franchise: Optional[list[str]] = Query(None, description="Filter by franchise names"),
    orientation: Optional[str] = Query(None, description="Filter by orientation (landscape, portrait, square, custom)"),
    aspect_ratio: Optional[str] = Query(None, description="Filter by custom aspect ratio (e.g., 16:9, 21:9, 16/9, 16x9, 1.78)"),
    rotation_status: Optional[str] = Query(None, description="Filter by rotation history status (all, never_shown, shown)"),
    sort_by: Optional[str] = Query("created_at", description="Sort field (created_at, date_added, file_size, resolution, rating, aspect_ratio, random)"),
    sort_dir: Optional[str] = Query("desc", description="Direction to sort"),
    db: AsyncSession = Depends(get_db)
) -> ImagePage:
    """Retrieve images with pagination, search, character, franchise, color, orientation, aspect ratio and rotation status filters."""
    images, total = await crud_image.get_images(
        db, skip=pagination.skip, limit=pagination.limit, search=search, rating=rating, tag=tag, color=color, color_tolerance=color_tolerance,
        character=character, franchise=franchise, orientation=orientation, aspect_ratio=aspect_ratio, rotation_status=rotation_status, sort_by=sort_by, sort_dir=sort_dir
    )
    items = [map_image_to_context_schema(img) for img in images]
    return ImagePage(items=items, total=total, skip=pagination.skip, limit=pagination.limit)

@router.get("/color-stats", response_model=List[dict[str, Any]])
async def read_color_stats(
    tolerance: int = Query(30, description="Tolerance for hue matching in degrees (0-180)"),
    db: AsyncSession = Depends(get_db)
) -> List[dict[str, Any]]:
    """
    Get aggregated counts for preset dominant color buckets.
    """
    return await crud_image.get_color_stats(db, tolerance=tolerance)

@router.get("/duplicates/groups", response_model=List[DuplicateGroup])
async def read_duplicate_groups(
    max_distance: int = Query(
        0,
        ge=0,
        le=16,
        description="Maximum bitwise Hamming distance (0 = exact match, 1-8 = near duplicates)",
    ),
    set_id: Optional[int] = Query(None, description="Optional set filter to scope duplicate search"),
    limit: Optional[int] = Query(None, ge=1, le=500, description="Optional limit on number of duplicate groups returned"),
    db: AsyncSession = Depends(get_db),
) -> List[DuplicateGroup]:
    """
    Get all groups of duplicate or near-duplicate images.
    Supports exact pHash matching (max_distance=0) and similarity-based near-duplicate detection.
    """
    return await duplicate_service.get_duplicate_groups(
        db, max_distance=max_distance, set_id=set_id, limit=limit
    )

@router.post("/duplicates/resolve")
async def resolve_duplicates(
    request: DuplicateResolutionRequest,
    db: AsyncSession = Depends(get_db)
) -> dict[str, Any]:
    """
    Resolve a group of visually identical duplicate images.
    
    This endpoint retains the specified `keep_image_id` and permanently deletes the files and database records for all `remove_image_ids`. Use this carefully as deletion is irreversible.
    """
    try:
        removed, saved = await image_service.resolve_duplicates(
            db, 
            keep_id=request.keep_image_id, 
            remove_ids=request.remove_image_ids
        )
        logger.info("Resolved duplicates", keep_id=request.keep_image_id, removed_count=removed, space_saved_bytes=saved)
        return {"status": "success", "removed_count": removed, "space_saved_bytes": saved}
    except AppError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("Unexpected error resolving duplicates", error=str(e))
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/random/file/{ratio}/tags/{tags:path}/image.jpg")
async def read_random_image_file_path_tags(
    ratio: str,
    tags: str,
    log_rotation: bool = Query(False),
    target_monitor: Optional[str] = Query("all"),
    db: AsyncSession = Depends(get_db)
) -> FileResponse:
    """
    Get a random image file based on ratio and tags in the path (DisplayFusion compatible).
    """
    tag_list = [t.strip() for t in tags.split("/") if t.strip()]
    db_image = await crud_image.get_random_image(
        db, 
        aspect_ratio_label=ratio,
        tags=tag_list
    )
    if db_image is None:
        raise HTTPException(status_code=404, detail="No images found matching criteria")
    
    if log_rotation:
        from app.core.rotation import log_rotation
        await log_rotation(db, image_id=db_image.id, aspect_ratio=db_image.aspect_ratio_label, target_monitor=target_monitor)
    
    file_path = Path(db_image.local_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Image file not found on disk")
    
    return FileResponse(
        str(file_path), 
        filename=db_image.filename,
        content_disposition_type="inline"
    )

@router.get("/random/file/{ratio}/image.jpg")
async def read_random_image_file_path(
    ratio: str,
    log_rotation: bool = Query(False),
    target_monitor: Optional[str] = Query("all"),
    db: AsyncSession = Depends(get_db)
) -> FileResponse:
    """
    Get a random image file based on ratio in the path (DisplayFusion compatible).
    """
    db_image = await crud_image.get_random_image(
        db, 
        aspect_ratio_label=ratio
    )
    if db_image is None:
        raise HTTPException(status_code=404, detail="No images found matching criteria")
    
    if log_rotation:
        from app.core.rotation import log_rotation
        await log_rotation(db, image_id=db_image.id, aspect_ratio=db_image.aspect_ratio_label, target_monitor=target_monitor)
    
    file_path = Path(db_image.local_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Image file not found on disk")
    
    return FileResponse(
        str(file_path), 
        filename=db_image.filename,
        content_disposition_type="inline"
    )

@router.get("/random/count", response_model=RandomEligibleCountResponse)
async def read_random_eligible_count(
    tags: Optional[List[str]] = Query(None),
    ratio: Optional[str] = Query(None, alias="aspect_ratio_label"),
    min_w: Optional[int] = Query(None, alias="min_width"),
    min_h: Optional[int] = Query(None, alias="min_height"),
    creator_id: Optional[int] = None,
    playlist_id: Optional[int] = None,
    rating: Optional[str] = Query(None),
    orientation: Optional[str] = Query(None),
    db: AsyncSession = Depends(get_db),
) -> RandomEligibleCountResponse:
    """Return eligible and favorite non-blacklisted image counts for proportional multi-vault rotation."""
    eligible, favorites = await crud_image.get_random_eligible_counts(
        db,
        tags=tags,
        aspect_ratio_label=ratio,
        min_width=min_w,
        min_height=min_h,
        creator_id=creator_id,
        playlist_id=playlist_id,
        rating=rating,
        orientation=orientation,
    )
    return RandomEligibleCountResponse(eligible_count=eligible, favorite_count=favorites)

@router.get("/random", response_model=Image)
async def read_random_image(
    tags: Optional[List[str]] = Query(None),
    ratio: Optional[str] = Query(None, alias="aspect_ratio_label"),
    min_w: Optional[int] = Query(None, alias="min_width"),
    min_h: Optional[int] = Query(None, alias="min_height"),
    creator_id: Optional[int] = None,
    playlist_id: Optional[int] = None,
    rating: Optional[str] = Query(None),
    favorite_probability: Optional[float] = Query(None),
    target_monitor: Optional[str] = Query("all"),
    orientation: Optional[str] = Query(None),
    log_rotation: bool = Query(False),
    db: AsyncSession = Depends(get_db)
) -> Image:
    """
    Get a random image based on filters.
    """
    db_image = await crud_image.get_random_image(
        db, 
        tags=tags, 
        aspect_ratio_label=ratio, 
        min_width=min_w, 
        min_height=min_h,
        creator_id=creator_id,
        playlist_id=playlist_id,
        rating=rating,
        favorite_probability=favorite_probability,
        orientation=orientation
    )
    if db_image is None:
        raise HTTPException(status_code=404, detail="No images found matching criteria")
    
    if log_rotation:
        from app.core.rotation import log_rotation
        await log_rotation(db, image_id=db_image.id, aspect_ratio=db_image.aspect_ratio_label, target_monitor=target_monitor)
    
    return map_image_to_schema(db_image)

@router.get("/random/file")
async def read_random_image_file(
    tags: Optional[List[str]] = Query(None),
    ratio: Optional[str] = Query(None, alias="aspect_ratio_label"),
    min_w: Optional[int] = Query(None, alias="min_width"),
    min_h: Optional[int] = Query(None, alias="min_height"),
    creator_id: Optional[int] = None,
    playlist_id: Optional[int] = None,
    rating: Optional[str] = Query(None),
    favorite_probability: Optional[float] = Query(None),
    target_monitor: Optional[str] = Query("all"),
    orientation: Optional[str] = Query(None),
    log_rotation: bool = Query(False),
    target_width: Optional[int] = Query(None, gt=0),
    target_height: Optional[int] = Query(None, gt=0),
    output_format: Optional[OutputFormat] = Query(None, alias="format"),
    db: AsyncSession = Depends(get_db)
) -> Response:
    """
    Get a random image file based on filters.
    """
    db_image = await crud_image.get_random_image(
        db, 
        tags=tags, 
        aspect_ratio_label=ratio, 
        min_width=min_w, 
        min_height=min_h,
        creator_id=creator_id,
        playlist_id=playlist_id,
        rating=rating,
        favorite_probability=favorite_probability,
        orientation=orientation
    )
    if db_image is None:
        raise HTTPException(status_code=404, detail="No images found matching criteria")
    
    if log_rotation:
        from app.core.rotation import log_rotation
        await log_rotation(db, image_id=db_image.id, aspect_ratio=db_image.aspect_ratio_label, target_monitor=target_monitor)
    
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

@router.get("/{image_id}/context", response_model=ImageWithContext)
async def read_image_context(
    image_id: int,
    db: AsyncSession = Depends(get_db),
) -> ImageWithContext:
    """Retrieve an image together with its parent set title and creator names."""
    db_image = await crud_image.get_image(db, image_id=image_id)
    if db_image is None:
        raise HTTPException(status_code=404, detail="Image not found")
    return map_image_to_context_schema(db_image)

@router.get("/{image_id}", response_model=ImageDetail)
async def read_image(
    image_id: int,
    db: AsyncSession = Depends(get_db)
) -> ImageDetail:
    db_image = await crud_image.get_image(db, image_id=image_id)
    if db_image is None:
        raise HTTPException(status_code=404, detail="Image not found")
    return map_image_to_schema(db_image)

@router.patch("/{image_id}", response_model=ImageDetail)
async def update_image(
    image_id: int,
    image_in: ImageUpdate,
    db: AsyncSession = Depends(get_db)
) -> ImageDetail:
    db_image = await crud_image.update_image(db, image_id=image_id, image_in=image_in)
    if db_image is None:
        raise HTTPException(status_code=404, detail="Image not found")
    await db.commit()
    logger.info("Updated image", image_id=image_id)
    return map_image_to_schema(db_image)

@router.delete("/{image_id}", response_model=ImageDetail)
async def delete_image(
    image_id: int,
    db: AsyncSession = Depends(get_db)
) -> ImageDetail:
    db_image = await image_service.delete_image(db, image_id=image_id)
    if db_image is None:
        raise HTTPException(status_code=404, detail="Image not found")
    logger.info("Deleted image", image_id=image_id)
    return map_image_to_schema(db_image)

def _run_reveal_file_process(file_path: Path) -> None:
    if sys.platform == "win32":
        subprocess.run(['explorer', '/select,', str(file_path)])
    elif sys.platform == "darwin":
        subprocess.run(['open', '-R', str(file_path)])
    else:
        # Linux / Unix
        try:
            subprocess.run([
                'dbus-send', '--print-reply', '--dest=org.freedesktop.FileManager1',
                '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1.ShowItems',
                f'array:string:"file://{file_path}"', 'string:""'
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (subprocess.CalledProcessError, FileNotFoundError):
            subprocess.run(['xdg-open', str(file_path.parent)])


@router.get("/file/{image_id}")
@limiter.limit("60/minute")
async def get_image_file(
    request: Request,
    image_id: int,
    target_width: Optional[int] = Query(None, gt=0),
    target_height: Optional[int] = Query(None, gt=0),
    output_format: Optional[OutputFormat] = Query(None, alias="format"),
    db: AsyncSession = Depends(get_db)
) -> Response:
    res = await db.execute(select(ImageModel.local_path).where(ImageModel.id == image_id))
    local_path = res.scalar_one_or_none()
    if local_path is None:
        raise HTTPException(status_code=404, detail="Image not found")
    
    file_path = Path(local_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Image file not found on disk")
    
    return await prepare_wallpaper_response(
        file_path,
        target_width=target_width,
        target_height=target_height,
        output_format=output_format,
        headers={"Cache-Control": "public, max-age=86400"},
    )

@router.post("/{image_id}/reveal")
async def reveal_image(
    image_id: int,
    db: AsyncSession = Depends(get_db)
) -> dict[str, str]:
    """
    Open the image's directory in the system file explorer and select the file.
    """
    res = await db.execute(select(ImageModel.local_path).where(ImageModel.id == image_id))
    local_path = res.scalar_one_or_none()
    if local_path is None:
        raise HTTPException(status_code=404, detail="Image not found")
    
    file_path = Path(local_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Image file not found on disk")
    
    try:
        await anyio.to_thread.run_sync(_run_reveal_file_process, file_path)
        logger.info("Revealed image in file manager", image_id=image_id, path=str(file_path))
        return {"status": "success"}
    except Exception as e:
        logger.exception("Failed to reveal image in file manager", error=str(e))
        raise HTTPException(status_code=500, detail=f"Failed to open file manager: {e}")

@router.post("/{image_id}/crop", response_model=ImageCropResponse)
@limiter.limit("10/minute")
async def crop_image(
    request: Request,
    image_id: int,
    crop_req: ImageCropRequest,
    db: AsyncSession = Depends(get_db)
) -> ImageCropResponse:
    """
    Crop an image using automatic saliency-aware cropping or custom coordinates.
    Can be run in preview mode or save mode.
    """
    try:
        res = await image_service.crop_image(db, image_id=image_id, crop_req=crop_req)
        
        mapped_img = None
        if res.get("image") is not None:
            mapped_img = map_image_to_schema(res["image"])
            
        return ImageCropResponse(
            x=res["x"],
            y=res["y"],
            width=res["width"],
            height=res["height"],
            image=mapped_img
        )
    except AppError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("Failed to crop image", image_id=image_id)
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/set/{set_id}", response_model=ImageDetail)
async def create_image_for_set(
    set_id: int,
    image_in: ImageCreate,
    db: AsyncSession = Depends(get_db)
) -> ImageDetail:
    try:
        db_image = await image_service.create_image(db, image_in=image_in, set_id=set_id)
        logger.info("Created image for set", set_id=set_id, image_id=db_image.id)
        return map_image_to_schema(db_image)
    except AppError as e:
        raise HTTPException(status_code=400, detail=str(e))

