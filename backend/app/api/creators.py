"""
API endpoints for managing creator (artist) profiles and their associated settings.
"""
from fastapi import APIRouter, Depends, HTTPException, status, Query
from typing import Optional
from sqlalchemy.ext.asyncio import AsyncSession
from app.db.session import get_db
from app.api.deps import PaginationParams, pagination_params
from app.crud import creator as crud_creator

from app.schemas.creator import Creator, CreatorCreate, CreatorWithSets, CreatorMerge, CreatorPage
from sqlalchemy.exc import IntegrityError

router = APIRouter()

@router.post("/", response_model=Creator)
async def create_creator(
        creator: CreatorCreate,
        db: AsyncSession = Depends(get_db)
) -> Creator:
    """
    Create a new creator (artist) profile.
    
    Validates that the canonical name is unique to prevent duplicates.
    """
    try:
        res = await crud_creator.create_creator(db=db, creator=creator)
        await db.commit()
        return res
    except crud_creator.CreatorAliasConflictError as e:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "message": e.message,
                "conflicting_id": e.conflicting_id,
                "conflicting_alias": e.alias,
            },
        )
    except IntegrityError as e:
        await db.rollback()
        error_msg = str(e.orig)
        if "UNIQUE constraint failed" in error_msg:
            existing = await crud_creator.get_creator_by_name(db, creator.canonical_name)
            conflicting_id = existing.id if existing else None
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, 
                detail={
                    "message": f"An artist with the name '{creator.canonical_name}' already exists!",
                    "conflicting_id": conflicting_id
                }
            )

        raise e 

@router.get("/", response_model=CreatorPage)
async def read_creators(
        pagination: PaginationParams = Depends(pagination_params),
        search: Optional[str] = None,
        creator_type: Optional[str] = None,
        sort_by: Optional[str] = Query("name", description="Sort field (name, set_count, total_image_count)"),
        sort_dir: Optional[str] = Query("asc", description="Sort direction (asc, desc)"),
        db: AsyncSession = Depends(get_db)
) -> CreatorPage:
    """
    Retrieve a paginated list of all creators.
    
    Supports text search against canonical names and filtering by creator type (e.g., photographer, illustrator).
    """
    creators, total = await crud_creator.get_creators(db, skip=pagination.skip, limit=pagination.limit, search=search, creator_type=creator_type, sort_by=sort_by, sort_dir=sort_dir)
    return CreatorPage(items=creators, total=total, skip=pagination.skip, limit=pagination.limit)


@router.get("/{creator_id}", response_model=CreatorWithSets)
async def read_creator(
        creator_id: int,
        db: AsyncSession = Depends(get_db)
) -> CreatorWithSets:
    db_creator = await crud_creator.get_creator(db, creator_id=creator_id)
    if db_creator is None:
        raise HTTPException(status_code=404, detail="Creator not found")
    return db_creator

@router.patch("/{creator_id}", response_model=Creator)
async def update_creator(
        creator_id: int,
        creator_in: crud_creator.CreatorUpdate,
        db: AsyncSession = Depends(get_db)
) -> Creator:
    try:
        db_creator = await crud_creator.update_creator(db, creator_id=creator_id, creator_in=creator_in)
        if db_creator is None:
            raise HTTPException(status_code=404, detail="Creator not found")
        await db.commit()
        return db_creator
    except crud_creator.CreatorAliasConflictError as e:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "message": e.message,
                "conflicting_id": e.conflicting_id,
                "conflicting_alias": e.alias,
            },
        )
    except IntegrityError as e:
        await db.rollback()
        error_msg = str(e.orig)
        if "UNIQUE constraint failed" in error_msg:
            # We assume it's the canonical_name as it's the only unique field besides ID
            name = creator_in.canonical_name or "this name"
            existing = await crud_creator.get_creator_by_name(db, name)
            conflicting_id = existing.id if existing else None
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, 
                detail={
                    "message": f"An artist with the name '{name}' already exists!",
                    "conflicting_id": conflicting_id
                }
            )
        raise e

@router.delete("/{creator_id}", response_model=Creator)
async def delete_creator(
        creator_id: int,
        db: AsyncSession = Depends(get_db)
) -> Creator:
    db_creator = await crud_creator.delete_creator(db, creator_id=creator_id)
    if db_creator is None:
        raise HTTPException(status_code=404, detail="Creator not found")
    await db.commit()
    return db_creator

@router.post("/merge", response_model=Creator)
async def merge_creators(
    merge_in: CreatorMerge,
    db: AsyncSession = Depends(get_db)
) -> Creator:
    """
    Merge multiple duplicate creators into a single primary creator.
    
    All sets associated with the source IDs will be reassigned to the target ID. The source creator records will then be permanently deleted.
    """
    if merge_in.target_id in merge_in.source_ids:
        raise HTTPException(status_code=400, detail="Cannot merge an artist into itself")

    db_creator = await crud_creator.merge_creators(
        db, 
        source_ids=merge_in.source_ids, 
        target_id=merge_in.target_id
    )
    if db_creator is None:
        raise HTTPException(status_code=404, detail="Target artist not found")
    await db.commit()
    return db_creator