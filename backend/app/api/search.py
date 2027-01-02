"""
API endpoints for global fuzzy search across Sets, Creators, Characters, Franchises, and Tags.
"""
from typing import List
from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, case, or_
from sqlalchemy.orm import selectinload

from app.db.session import get_db
from app.models.set import Set
from app.models.creator import Creator, CreatorAlias
from app.models.character import Character
from app.models.franchise import Franchise
from app.models.tag import Tag
from app.models.associations import set_creators, set_characters, set_tags
from app.schemas.search import SearchResultItem

router = APIRouter()


async def _search_sets(db: AsyncSession, q: str) -> List[SearchResultItem]:
    set_stmt = (
        select(Set)
        .options(selectinload(Set.creators))
        .where(Set.title.icontains(q))
        .order_by(
            case(
                (func.lower(Set.title).like(func.lower(q) + "%"), 0),
                else_=1
            ),
            func.lower(Set.title).asc()
        )
        .limit(5)
    )
    set_result = await db.execute(set_stmt)
    results = []
    for s in set_result.scalars().all():
        creator_str = " & ".join(c.canonical_name for c in s.creators) if s.creators else "Unknown"
        results.append(SearchResultItem(
            id=s.id,
            name=s.title or "Untitled Set",
            type="set",
            detail=creator_str
        ))
    return results


async def _search_creators(db: AsyncSession, q: str) -> List[SearchResultItem]:
    q_lower = q.lower()
    creator_stmt = (
        select(Creator, func.count(set_creators.c.set_id).label("set_count"))
        .options(selectinload(Creator.alias_records))
        .outerjoin(set_creators, Creator.id == set_creators.c.creator_id)
        .where(
            or_(
                Creator.canonical_name.icontains(q),
                Creator.alias_records.any(CreatorAlias.alias.icontains(q)),
            )
        )
        .group_by(Creator.id)
        .order_by(
            case(
                (func.lower(Creator.canonical_name).like(q_lower + "%"), 0),
                (Creator.alias_records.any(func.lower(CreatorAlias.alias).like(q_lower + "%")), 1),
                (func.lower(Creator.canonical_name).icontains(q_lower), 2),
                else_=3
            ),
            func.count(set_creators.c.set_id).desc(),
            func.lower(Creator.canonical_name).asc()
        )
        .limit(5)
    )
    creator_result = await db.execute(creator_stmt)
    results = []
    for row in creator_result.all():
        c = row.Creator
        count = row.set_count
        set_label = f"{count} set" if count == 1 else f"{count} sets"
        if q_lower not in c.canonical_name.lower():
            matched_alias = next((a.alias for a in c.alias_records if q_lower in a.alias.lower()), None)
            detail_str = f"aka {matched_alias} · {set_label}" if matched_alias else set_label
        else:
            detail_str = set_label
        results.append(SearchResultItem(
            id=c.id,
            name=c.canonical_name,
            type="creator",
            detail=detail_str
        ))
    return results


async def _search_characters(db: AsyncSession, q: str) -> List[SearchResultItem]:
    char_stmt = (
        select(Character)
        .options(selectinload(Character.franchise))
        .where(Character.name.icontains(q))
        .order_by(
            case(
                (func.lower(Character.name).like(func.lower(q) + "%"), 0),
                else_=1
            ),
            func.lower(Character.name).asc()
        )
        .limit(5)
    )
    char_result = await db.execute(char_stmt)
    results = []
    for char in char_result.scalars().all():
        franchise_name = char.franchise.name if char.franchise else "Original"
        results.append(SearchResultItem(
            id=char.id,
            name=char.name,
            type="character",
            detail=franchise_name
        ))
    return results


async def _search_franchises(db: AsyncSession, q: str) -> List[SearchResultItem]:
    franchise_stmt = (
        select(Franchise, func.count(set_characters.c.set_id.distinct()).label("set_count"))
        .outerjoin(Character, Franchise.id == Character.franchise_id)
        .outerjoin(set_characters, Character.id == set_characters.c.character_id)
        .where(Franchise.name.icontains(q))
        .group_by(Franchise.id)
        .order_by(
            case(
                (func.lower(Franchise.name).like(func.lower(q) + "%"), 0),
                else_=1
            ),
            func.count(set_characters.c.set_id.distinct()).desc(),
            func.lower(Franchise.name).asc()
        )
        .limit(5)
    )
    franchise_result = await db.execute(franchise_stmt)
    results = []
    for row in franchise_result.all():
        f = row.Franchise
        count = row.set_count
        detail_str = f"{count} set" if count == 1 else f"{count} sets"
        results.append(SearchResultItem(
            id=f.id,
            name=f.name,
            type="franchise",
            detail=detail_str
        ))
    return results


async def _search_tags(db: AsyncSession, q: str) -> List[SearchResultItem]:
    tag_stmt = (
        select(Tag, func.count(set_tags.c.set_id).label("set_count"))
        .outerjoin(set_tags, Tag.id == set_tags.c.tag_id)
        .where(Tag.name.icontains(q))
        .group_by(Tag.id)
        .order_by(
            case(
                (func.lower(Tag.name).like(func.lower(q) + "%"), 0),
                else_=1
            ),
            func.count(set_tags.c.set_id).desc(),
            func.lower(Tag.name).asc()
        )
        .limit(5)
    )
    tag_result = await db.execute(tag_stmt)
    results = []
    for row in tag_result.all():
        t = row.Tag
        count = row.set_count
        detail_str = f"{count} set" if count == 1 else f"{count} sets"
        results.append(SearchResultItem(
            id=t.id,
            name=t.name,
            type="tag",
            detail=detail_str
        ))
    return results


@router.get("", response_model=List[SearchResultItem])
async def search_all(
    q: str = Query(..., min_length=1, description="The search term"),
    db: AsyncSession = Depends(get_db)
) -> List[SearchResultItem]:
    """
    Search for potential matches across Sets, Creators, Characters, Franchises, and Tags.
    Sorts matches starting with the search query first, followed by substring matches.
    """
    sets_res = await _search_sets(db, q)
    creators_res = await _search_creators(db, q)
    chars_res = await _search_characters(db, q)
    franchises_res = await _search_franchises(db, q)
    tags_res = await _search_tags(db, q)
    return sets_res + creators_res + chars_res + franchises_res + tags_res
