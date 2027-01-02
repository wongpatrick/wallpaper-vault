"""
Tests for creator aliases CRUD, uniqueness conflicts, search matching, and merge preservation.
"""
import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_create_creator_normalizes_aliases(client: AsyncClient):
    resp = await client.post(
        "/api/creators/",
        json={
            "canonical_name": "Alpha Artist",
            "aliases": ["  PixivAlpha  ", "pixivalpha", "alpha artist", "AltHandle", ""],
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["canonical_name"] == "Alpha Artist"
    assert data["aliases"] == ["PixivAlpha", "AltHandle"]


@pytest.mark.asyncio
async def test_update_creator_aliases_and_case_rename(client: AsyncClient):
    create_resp = await client.post(
        "/api/creators/",
        json={"canonical_name": "Beta Artist", "aliases": ["beta_old"]},
    )
    assert create_resp.status_code == 200
    creator_id = create_resp.json()["id"]

    # Update aliases: case-only rename + add + remove
    patch_resp = await client.patch(
        f"/api/creators/{creator_id}",
        json={"aliases": ["BETA_OLD", "BetaNew"]},
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["aliases"] == ["BETA_OLD", "BetaNew"]

    # Partial PATCH without aliases leaves existing aliases untouched
    notes_resp = await client.patch(
        f"/api/creators/{creator_id}",
        json={"notes": "Updated notes"},
    )
    assert notes_resp.status_code == 200
    assert notes_resp.json()["aliases"] == ["BETA_OLD", "BetaNew"]
    assert notes_resp.json()["notes"] == "Updated notes"


@pytest.mark.asyncio
async def test_creator_alias_conflict_with_existing_alias(client: AsyncClient):
    c1 = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Gamma", "aliases": ["GammaAlt"]},
        )
    ).json()
    c2 = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Delta", "aliases": []},
        )
    ).json()

    # Conflict against another creator's alias (case-insensitive)
    dup_alias_resp = await client.patch(
        f"/api/creators/{c2['id']}",
        json={"aliases": ["gammaalt"]},
    )
    assert dup_alias_resp.status_code == 409
    assert dup_alias_resp.json()["detail"]["conflicting_id"] == c1["id"]


@pytest.mark.asyncio
async def test_creator_alias_conflict_with_canonical_name(client: AsyncClient):
    c1 = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Gamma", "aliases": ["GammaAlt"]},
        )
    ).json()
    c2 = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Delta", "aliases": []},
        )
    ).json()

    # Conflict against another creator's canonical name (case-insensitive)
    dup_name_resp = await client.patch(
        f"/api/creators/{c2['id']}",
        json={"aliases": ["gamma"]},
    )
    assert dup_name_resp.status_code == 409
    assert dup_name_resp.json()["detail"]["conflicting_id"] == c1["id"]


@pytest.mark.asyncio
async def test_search_creators_and_global_search_match_aliases(client: AsyncClient):
    c = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Epsilon Studio", "aliases": ["EpsArt", "Epsi_Pixiv"]},
        )
    ).json()

    # Creator list search matches alias and returns single record
    list_resp = await client.get("/api/creators/", params={"search": "epsi_pix"})
    assert list_resp.status_code == 200
    items = list_resp.json()["items"]
    matching = [item for item in items if item["id"] == c["id"]]
    assert len(matching) == 1
    assert matching[0]["aliases"] == ["EpsArt", "Epsi_Pixiv"]

    # Global fuzzy search matches alias and surfaces 'aka <alias>'
    search_resp = await client.get("/api/search", params={"q": "EpsArt"})
    assert search_resp.status_code == 200
    results = search_resp.json()
    creator_matches = [r for r in results if r["type"] == "creator" and r["id"] == c["id"]]
    assert len(creator_matches) == 1
    assert creator_matches[0]["name"] == "Epsilon Studio"
    assert "aka EpsArt" in creator_matches[0]["detail"]


@pytest.mark.asyncio
async def test_merge_creators_preserves_source_name_and_aliases(client: AsyncClient):
    target = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Primary Name", "aliases": ["ExistingAlias"]},
        )
    ).json()
    source = (
        await client.post(
            "/api/creators/",
            json={"canonical_name": "Old Name", "aliases": ["OldAlias1", "OldAlias2"]},
        )
    ).json()

    merge_resp = await client.post(
        "/api/creators/merge",
        json={"source_ids": [source["id"]], "target_id": target["id"]},
    )
    assert merge_resp.status_code == 200
    merged = merge_resp.json()
    assert merged["canonical_name"] == "Primary Name"
    assert set(merged["aliases"]) == {"ExistingAlias", "Old Name", "OldAlias1", "OldAlias2"}

    # Source creator is removed
    get_source = await client.get(f"/api/creators/{source['id']}")
    assert get_source.status_code == 404
