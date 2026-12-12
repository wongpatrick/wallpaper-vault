"""
CRUD operations for retrieving and managing normalized tags.
"""
from typing import Optional, List, Sequence
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, delete
from sqlalchemy.exc import IntegrityError
from app.models.tag import Tag
from app.models.character import Character
from app.models.franchise import Franchise
import structlog

logger = structlog.get_logger(__name__)

async def get_unique_tags(
    db: AsyncSession, 
    search: Optional[str] = None, 
    limit: int = 50
) -> Sequence[str]:
    """Fetches unique tags.

    Args:
        db: Database session.
        search: Optional string to filter tags by (case-insensitive).
        limit: Maximum number of tags to return.

    Returns:
        A sorted list of unique tag strings.
    """
    stmt = select(Tag.name)
    if search:
        stmt = stmt.filter(Tag.name.icontains(search))
    stmt = stmt.order_by(Tag.name.asc()).limit(limit)
    
    result = await db.execute(stmt)
    return result.scalars().all()

async def get_tag_cloud(
    db: AsyncSession,
    limit: Optional[int] = 50,
    scope: str = "sets",
    include_mixed: bool = False,
) -> List[dict]:
    """Returns the top N tags (and optionally characters and franchises) by frequency across sets or images."""
    from app.models.associations import (
        set_tags, set_characters,
        image_tags, image_characters
    )

    if scope == "images":
        count_col = func.count(image_tags.c.image_id)
        tag_stmt = (
            select(
                Tag.name,
                count_col.label("count")
            )
            .join(image_tags, Tag.id == image_tags.c.tag_id)
            .group_by(Tag.id)
            .order_by(count_col.desc(), Tag.name.asc())
        )
    else:
        count_col = func.count(set_tags.c.set_id)
        tag_stmt = (
            select(
                Tag.name,
                count_col.label("count")
            )
            .join(set_tags, Tag.id == set_tags.c.tag_id)
            .group_by(Tag.id)
            .order_by(count_col.desc(), Tag.name.asc())
        )

    if limit is not None:
        tag_stmt = tag_stmt.limit(limit)

    tag_res = await db.execute(tag_stmt)
    items = [
        {"tag": row.name, "type": "tag", "count": row.count}
        for row in tag_res.all()
    ]

    if not include_mixed:
        return items

    if scope == "images":
        char_count_col = func.count(image_characters.c.image_id)
        char_stmt = (
            select(
                Character.name,
                char_count_col.label("count")
            )
            .join(image_characters, Character.id == image_characters.c.character_id)
            .group_by(Character.id)
            .order_by(char_count_col.desc(), Character.name.asc())
        )

        fran_count_col = func.count(image_characters.c.image_id.distinct())
        franchise_stmt = (
            select(
                Franchise.name,
                fran_count_col.label("count")
            )
            .join(Character, Franchise.id == Character.franchise_id)
            .join(image_characters, Character.id == image_characters.c.character_id)
            .group_by(Franchise.id)
            .order_by(fran_count_col.desc(), Franchise.name.asc())
        )
    else:
        char_count_col = func.count(set_characters.c.set_id)
        char_stmt = (
            select(
                Character.name,
                char_count_col.label("count")
            )
            .join(set_characters, Character.id == set_characters.c.character_id)
            .group_by(Character.id)
            .order_by(char_count_col.desc(), Character.name.asc())
        )

        fran_count_col = func.count(set_characters.c.set_id.distinct())
        franchise_stmt = (
            select(
                Franchise.name,
                fran_count_col.label("count")
            )
            .join(Character, Franchise.id == Character.franchise_id)
            .join(set_characters, Character.id == set_characters.c.character_id)
            .group_by(Franchise.id)
            .order_by(fran_count_col.desc(), Franchise.name.asc())
        )

    if limit is not None:
        char_stmt = char_stmt.limit(limit)
        franchise_stmt = franchise_stmt.limit(limit)

    char_res = await db.execute(char_stmt)
    fran_res = await db.execute(franchise_stmt)

    for row in char_res.all():
        items.append({"tag": row.name, "type": "character", "count": row.count})
    for row in fran_res.all():
        items.append({"tag": row.name, "type": "franchise", "count": row.count})

    # Sort all combined items by count descending, then take top N
    items.sort(key=lambda x: (-x["count"], x["tag"]))
    return items[:limit] if limit is not None else items

async def get_or_create_tag(db: AsyncSession, name: str) -> Tag:
    """
    Get an existing tag or create a new one.
    Enforces Title Case and prevents collision with Characters/Franchises.
    """
    name = name.strip()
    if not name:
        raise ValueError("Tag name cannot be empty.")
        
    # 1. Enforce Title Case (or known overrides)
    special = {"cny": "Cny", "ol": "Ol", "kpop": "Kpop"}
    lower_name = name.lower()
    if lower_name in special:
        normalized_name = special[lower_name]
    else:
        normalized_name = name.title()
        
    # 2. Check for collision with characters or franchises
    char_exists = await db.execute(select(Character.id).filter(func.lower(Character.name) == lower_name))
    if char_exists.first():
        raise ValueError(f"Cannot create tag '{normalized_name}': A character with this name already exists.")
        
    franchise_exists = await db.execute(select(Franchise.id).filter(func.lower(Franchise.name) == lower_name))
    if franchise_exists.first():
        raise ValueError(f"Cannot create tag '{normalized_name}': A franchise with this name already exists.")

    # 3. Check for existing tag
    stmt = select(Tag).filter(func.lower(Tag.name) == lower_name)
    result = await db.execute(stmt)
    existing_tag = result.scalars().first()
    if existing_tag:
        return existing_tag
        
    # 4. Create new tag
    new_tag = Tag(name=normalized_name)
    db.add(new_tag)
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError:
        # In case of race condition, try fetching again
        result = await db.execute(stmt)
        existing_tag = result.scalars().first()
        if existing_tag:
            return existing_tag
        raise # Reraise if it wasn't a simple race condition
        
    return new_tag

async def get_tags_by_names(db: AsyncSession, names: List[str]) -> List[Tag]:
    """
    Helper to resolve a list of string names into Tag models.
    Creates them if they don't exist.
    """
    tags = []
    for name in names:
        if name.strip():
            try:
                tag = await get_or_create_tag(db, name)
                tags.append(tag)
            except ValueError as e:
                logger.info("Skipping tag creation/association due to character/franchise name collision", name=name, error=str(e))
    return tags

async def get_tags(
    db: AsyncSession,
    search: Optional[str] = None,
    sort_by: Optional[str] = None,
    sort_dir: Optional[str] = None,
    skip: int = 0,
    limit: int = 25
) -> dict:
    """Retrieve all tags with set and image counts."""
    from app.models.associations import set_tags, image_tags

    set_count_sub = (
        select(func.count(set_tags.c.set_id))
        .where(set_tags.c.tag_id == Tag.id)
        .scalar_subquery()
        .label("set_count")
    )
    image_count_sub = (
        select(func.count(image_tags.c.image_id))
        .where(image_tags.c.tag_id == Tag.id)
        .scalar_subquery()
        .label("image_count")
    )

    count_stmt = select(func.count(Tag.id))
    stmt = select(
        Tag,
        set_count_sub,
        image_count_sub
    )

    if search and search.strip():
        s = f"%{search.strip()}%"
        count_stmt = count_stmt.where(Tag.name.ilike(s))
        stmt = stmt.where(Tag.name.ilike(s))

    total = (await db.execute(count_stmt)).scalar() or 0

    order_cols = []
    if sort_by == 'name':
        col = Tag.name
        order_cols.append(col.desc() if sort_dir == 'desc' else col.asc())
    elif sort_by == 'set_count':
        col = set_count_sub
        order_cols.append(col.desc() if sort_dir == 'desc' else col.asc())
    elif sort_by == 'image_count':
        col = image_count_sub
        order_cols.append(col.desc() if sort_dir == 'desc' else col.asc())
    else:
        if sort_dir == 'asc':
            order_cols.append((set_count_sub + image_count_sub).asc())
        elif sort_dir == 'desc':
            order_cols.append((set_count_sub + image_count_sub).desc())
        else:
            order_cols.append((set_count_sub + image_count_sub).desc())

    order_cols.append(Tag.name.asc())
    stmt = stmt.order_by(*order_cols).offset(skip).limit(limit)

    result = await db.execute(stmt)
    items = [
        {
            "id": row.Tag.id, 
            "name": row.Tag.name, 
            "set_count": row.set_count or 0,
            "image_count": row.image_count or 0
        } for row in result.all()
    ]
    return {"items": items, "total": total}



async def get_tag(db: AsyncSession, tag_id: int) -> Optional[Tag]:
    """Retrieve a tag by ID."""
    result = await db.execute(select(Tag).where(Tag.id == tag_id))
    return result.scalars().first()

async def update_tag(db: AsyncSession, tag_id: int, name: str) -> Optional[Tag]:
    """Update a tag's name."""
    db_tag = await get_tag(db, tag_id)
    if not db_tag:
        return None
        
    name = name.strip()
    if not name:
        raise ValueError("Tag name cannot be empty.")
        
    # Enforce Title Case
    special = {"cny": "Cny", "ol": "Ol", "kpop": "Kpop"}
    lower_name = name.lower()
    if lower_name in special:
        normalized_name = special[lower_name]
    else:
        normalized_name = name.title()
        
    # Check for collision with characters or franchises
    char_exists = await db.execute(select(Character.id).filter(func.lower(Character.name) == lower_name))
    if char_exists.first():
        raise ValueError(f"Cannot update tag to '{normalized_name}': A character with this name already exists.")
        
    franchise_exists = await db.execute(select(Franchise.id).filter(func.lower(Franchise.name) == lower_name))
    if franchise_exists.first():
        raise ValueError(f"Cannot update tag to '{normalized_name}': A franchise with this name already exists.")

    # Check for existing tag collision
    stmt = select(Tag).filter(func.lower(Tag.name) == lower_name, Tag.id != tag_id)
    existing_tag = await db.execute(stmt)
    if existing_tag.first():
        raise ValueError(f"Cannot update tag to '{normalized_name}': A tag with this name already exists.")

    db_tag.name = normalized_name
    await db.flush()
    await db.refresh(db_tag)
    return db_tag

async def delete_tag(db: AsyncSession, tag_id: int) -> bool:
    """Delete a tag."""
    db_tag = await get_tag(db, tag_id)
    if not db_tag:
        return False
    await db.delete(db_tag)
    await db.flush()
    return True

async def bulk_delete_tags(db: AsyncSession, ids: list[int]) -> int:
    """Bulk deletes multiple tags by ID, cleaning up associations and recalculating rollups."""
    if not ids:
        return 0
        
    from app.models.associations import set_tags, image_tags
    from app.crud.set import recalculate_set_rollup_tags
    
    # 1. Find all sets associated with these tag IDs, so we can recalculate their rollup tags
    stmt = select(set_tags.c.set_id).where(set_tags.c.tag_id.in_(ids))
    affected_set_ids = (await db.execute(stmt)).scalars().all()
    
    # 2. Delete associations from set_tags
    await db.execute(
        delete(set_tags).where(set_tags.c.tag_id.in_(ids))
    )
    
    # 3. Delete associations from image_tags
    await db.execute(
        delete(image_tags).where(image_tags.c.tag_id.in_(ids))
    )
    
    # 4. Delete the tags themselves
    result = await db.execute(
        delete(Tag).where(Tag.id.in_(ids))
    )
    await db.flush()
    db.expire_all()
    
    # 5. Recalculate rollup tags for affected sets
    for set_id in affected_set_ids:
        await recalculate_set_rollup_tags(db, set_id)
        
    return result.rowcount


async def merge_tags(db: AsyncSession, source_ids: list[int], target_id: int) -> Optional[Tag]:
    """Merges multiple source tags into a single target tag.

    Re-associates all sets and images from the source tags to the target tag,
    and deletes the source tags.
    """
    from sqlalchemy import text

    target = await db.execute(
        select(Tag).where(Tag.id == target_id)
    )
    target = target.scalars().first()
    if not target:
        return None

    for sid in source_ids:
        source = await db.execute(
            select(Tag).where(Tag.id == sid)
        )
        source = source.scalars().first()
        if not source:
            continue

        # Direct SQL: add target tag to sets that have source but not target
        await db.execute(text(
            "INSERT OR IGNORE INTO set_tags (set_id, tag_id) "
            "SELECT set_id, :target_id FROM set_tags WHERE tag_id = :source_id"
        ), {"target_id": target_id, "source_id": sid})

        # Direct SQL: remove source tag from all sets
        await db.execute(text(
            "DELETE FROM set_tags WHERE tag_id = :source_id"
        ), {"source_id": sid})

        # Direct SQL: add target tag to images that have source but not target
        await db.execute(text(
            "INSERT OR IGNORE INTO image_tags (image_id, tag_id) "
            "SELECT image_id, :target_id FROM image_tags WHERE tag_id = :source_id"
        ), {"target_id": target_id, "source_id": sid})

        # Direct SQL: remove source tag from all images
        await db.execute(text(
            "DELETE FROM image_tags WHERE tag_id = :source_id"
        ), {"source_id": sid})

        await db.flush()
        await db.delete(source)

    await db.flush()
    await db.refresh(target)
    return await get_tag(db, target_id)

