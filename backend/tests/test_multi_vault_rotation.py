"""
Tests for Multi-Vault Wallpaper Rotation:
- Eligible/favorite counts endpoint (/api/images/random/count)
- Proportional multi-vault 'entire_library' sampling and offline fallback
- Direct secondary/remote vault playlist & Smart Playlist rotation + transcoding
- Cross-vault rotation history (/current, /history, /current-monitors), set-wallpaper,
  thumbnail/file proxying, and active-image mutations (Favorite / Blacklist)
- Scheduled rules, rotation profiles, and DisplayFusion path-based multi-vault endpoints
"""

import io
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

from httpx import AsyncClient, Request, Response
from PIL import Image as PilImage
import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.vault_health import (
    VaultHealthUpdate,
    _vault_health,
    update_vault_health_entries,
)
from app.models.creator import Creator
from app.models.image import Image
from app.models.set import Set


def _make_png_bytes(width: int = 800, height: int = 450, color=(40, 120, 200)) -> bytes:
    img = PilImage.new("RGB", (width, height), color=color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture(autouse=True)
def reset_vault_health_registry():
    snapshot = dict(_vault_health)
    _vault_health.clear()
    yield
    _vault_health.clear()
    _vault_health.update(snapshot)


@pytest.fixture
async def seeded_main_vault(db_session: AsyncSession, tmp_path: Path):
    creator = Creator(canonical_name="MainArtist")
    db_session.add(creator)
    await db_session.flush()

    set_obj = Set(title="Main Vault Collection", local_path=str(tmp_path))
    set_obj.creators.append(creator)
    db_session.add(set_obj)
    await db_session.flush()

    img_file = tmp_path / "main_landscape.png"
    img_file.write_bytes(_make_png_bytes(1920, 1080))

    fav_img = Image(
        filename="main_landscape.png",
        local_path=str(img_file),
        set_id=set_obj.id,
        width=1920,
        height=1080,
        aspect_ratio=1920 / 1080,
        aspect_ratio_label="16:9",
        is_favorite=True,
        is_blacklisted=False,
    )

    portrait_file = tmp_path / "main_portrait.png"
    portrait_file.write_bytes(_make_png_bytes(1080, 1920))
    portrait_img = Image(
        filename="main_portrait.png",
        local_path=str(portrait_file),
        set_id=set_obj.id,
        width=1080,
        height=1920,
        aspect_ratio=1080 / 1920,
        aspect_ratio_label="9:16",
        is_favorite=False,
        is_blacklisted=False,
    )

    blocked_file = tmp_path / "blocked.png"
    blocked_file.write_bytes(_make_png_bytes(1920, 1080))
    blacklisted_img = Image(
        filename="blocked.png",
        local_path=str(blocked_file),
        set_id=set_obj.id,
        width=1920,
        height=1080,
        aspect_ratio=1920 / 1080,
        aspect_ratio_label="16:9",
        is_favorite=True,
        is_blacklisted=True,
    )

    db_session.add_all([fav_img, portrait_img, blacklisted_img])
    await db_session.commit()
    await db_session.refresh(fav_img)
    await db_session.refresh(portrait_img)
    return {"landscape": fav_img, "portrait": portrait_img, "set": set_obj}


@pytest.mark.asyncio
async def test_random_eligible_count_filters(client: AsyncClient, seeded_main_vault):
    res_all = await client.get("/api/images/random/count")
    assert res_all.status_code == 200
    assert res_all.json() == {"eligible_count": 2, "favorite_count": 1}

    res_land = await client.get("/api/images/random/count?orientation=landscape")
    assert res_land.status_code == 200
    assert res_land.json() == {"eligible_count": 1, "favorite_count": 1}

    res_port = await client.get("/api/images/random/count?orientation=portrait")
    assert res_port.status_code == 200
    assert res_port.json() == {"eligible_count": 1, "favorite_count": 0}


@pytest.mark.asyncio
async def test_proportional_multi_vault_rotation_and_history_parity(
    client: AsyncClient,
    seeded_main_vault,
):
    update_vault_health_entries(
        [
            VaultHealthUpdate(
                vault_id="v-external",
                url="http://127.0.0.1:19001",
                is_online=True,
                vault_name="External Drive Vault",
                api_key="ext-key",
            ),
            VaultHealthUpdate(
                vault_id="v-offline",
                url="http://127.0.0.1:19002",
                is_online=False,
                vault_name="Unplugged Vault",
            ),
        ]
    )

    remote_png = _make_png_bytes(2560, 1440, color=(200, 80, 40))
    remote_img_payload = {
        "id": 777,
        "set_id": 42,
        "filename": "cyberpunk_city.png",
        "local_path": "D:/Vault/Set42/cyberpunk_city.png",
        "phash": "abcdef0123456789",
        "width": 2560,
        "height": 1440,
        "file_size": len(remote_png),
        "aspect_ratio": 2560 / 1440,
        "aspect_ratio_label": "16:9",
        "sort_order": 0,
        "notes": None,
        "rating": "safe",
        "dominant_color": "#c85028",
        "focal_point_x": 50,
        "focal_point_y": 50,
        "is_favorite": False,
        "is_blacklisted": False,
        "created_at": "2026-12-29T00:00:00",
        "tags": ["scifi", "cityscape"],
        "characters": [],
        "set_title": "Neon Horizons",
        "creator_names": ["StudioNova"],
    }

    async def fake_get(url: str, headers=None, params=None):
        req = Request("GET", url)
        if url.endswith("/api/images/random/count"):
            return Response(200, json={"eligible_count": 500, "favorite_count": 100}, request=req)
        if url.endswith("/api/images/random"):
            return Response(200, json=remote_img_payload, request=req)
        if url.endswith("/api/images/777/context"):
            return Response(200, json=remote_img_payload, request=req)
        if url.endswith("/api/images/file/777"):
            return Response(200, content=remote_png, headers={"content-type": "image/png"}, request=req)
        if url.endswith("/api/images/thumb/777"):
            return Response(200, content=b"WEBP_THUMB", headers={"content-type": "image/webp"}, request=req)
        return Response(404, json={"detail": "Not found"}, request=req)

    async def fake_patch(url: str, json=None, headers=None):
        req = Request("PATCH", url)
        if url.endswith("/api/images/777"):
            assert headers and headers.get("X-API-Key") == "ext-key"
            remote_img_payload.update(json or {})
            return Response(200, json=remote_img_payload, request=req)
        return Response(404, json={"detail": "Not found"}, request=req)

    mock_http = AsyncMock()
    mock_http.get.side_effect = fake_get
    mock_http.patch.side_effect = fake_patch
    mock_http.__aenter__.return_value = mock_http
    mock_http.__aexit__.return_value = None

    with (
        patch("app.services.multi_vault_rotation_service.httpx.AsyncClient", return_value=mock_http),
        patch("app.api.rotation_history.httpx.AsyncClient", return_value=mock_http),
    ):
        # 1. Subset targeting ["v-external", "v-offline"] skips offline vault, picks v-external,
        #    and transcodes 2560x1440 PNG down to <=1280x720 JPEG!
        vault_subset = json.dumps(["v-external", "v-offline"])
        rot_res = await client.get(
            "/api/rotation/random/file",
            params={
                "source": "entire_library",
                "vault_ids": vault_subset,
                "target_monitor": "0",
                "orientation": "landscape",
                "target_width": 1280,
                "target_height": 720,
                "format": "jpeg",
                "log_rotation": "true",
            },
        )
        assert rot_res.status_code == 200
        assert rot_res.headers["content-type"] == "image/jpeg"
        with PilImage.open(io.BytesIO(rot_res.content)) as out_img:
            assert out_img.format == "JPEG"
            assert out_img.size == (1280, 720)

        # 2. Verify /current, /history, and /current-monitors return full cross-vault metadata
        curr_res = await client.get("/api/rotation-history/current")
        assert curr_res.status_code == 200
        curr_data = curr_res.json()
        assert curr_data["id"] == 777
        assert curr_data["vault_id"] == "v-external"
        assert curr_data["vault_label"] == "External Drive Vault"
        assert curr_data["set_title"] == "Neon Horizons"
        assert curr_data["creator_names"] == ["StudioNova"]

        mon_res = await client.get("/api/rotation-history/current-monitors")
        assert mon_res.status_code == 200
        monitors = mon_res.json()
        assert monitors["0"]["id"] == 777
        assert monitors["0"]["vault_id"] == "v-external"
        assert monitors["global"]["id"] == 777

        hist_res = await client.get("/api/rotation-history/history")
        assert hist_res.status_code == 200
        hist_list = hist_res.json()
        assert len(hist_list) >= 1
        assert hist_list[0]["id"] == 777
        assert hist_list[0]["vault_id"] == "v-external"

        # 3. Proxy thumbnail & file endpoints through Main Vault
        thumb_res = await client.get("/api/rotation-history/vault-image/v-external/777/thumb?size=sm")
        assert thumb_res.status_code == 200
        assert thumb_res.content == b"WEBP_THUMB"

        proxy_file_res = await client.get(
            "/api/rotation-history/vault-image/v-external/777/file?target_width=640&target_height=360&format=jpeg"
        )
        assert proxy_file_res.status_code == 200
        assert proxy_file_res.headers["content-type"] == "image/jpeg"

        # 4. Favorite mutation routes to owning vault and updates cached metadata
        fav_patch = await client.patch(
            "/api/rotation-history/vault-image/v-external/777",
            json={"is_favorite": True},
        )
        assert fav_patch.status_code == 200
        assert fav_patch.json()["is_favorite"] is True

        # 5. Even if v-external later goes offline, cached metadata_json keeps /current and /history working!
        update_vault_health_entries(
            [
                VaultHealthUpdate(
                    vault_id="v-external",
                    url="http://127.0.0.1:19001",
                    is_online=False,
                    vault_name="External Drive Vault",
                )
            ]
        )
        curr_offline = await client.get("/api/rotation-history/current")
        assert curr_offline.status_code == 200
        assert curr_offline.json()["set_title"] == "Neon Horizons"
        assert curr_offline.json()["is_favorite"] is True

        # 6. With v-external offline, 'vault_ids=all' automatically falls back to Main Vault!
        fallback_res = await client.get(
            "/api/rotation/random/file",
            params={
                "source": "entire_library",
                "vault_ids": "all",
                "orientation": "landscape",
                "log_rotation": "true",
            },
        )
        assert fallback_res.status_code == 200
        curr_after_fallback = await client.get("/api/rotation-history/current")
        assert curr_after_fallback.status_code == 200
        assert curr_after_fallback.json()["id"] == seeded_main_vault["landscape"].id
        assert curr_after_fallback.json()["vault_id"] is None


@pytest.mark.asyncio
async def test_secondary_vault_smart_playlist_rules_profiles_and_displayfusion(
    client: AsyncClient,
    seeded_main_vault,
):
    update_vault_health_entries(
        [
            VaultHealthUpdate(
                vault_id="v-nas",
                url="http://192.168.1.50:8000",
                is_online=True,
                vault_name="NAS Vault",
                api_key="nas-token",
            )
        ]
    )

    nas_jpeg_bytes = _make_png_bytes(1920, 1080)
    nas_playlist_img = {
        "id": 314,
        "set_id": 9,
        "filename": "nas_smart_pick.png",
        "local_path": "/mnt/nas/nas_smart_pick.png",
        "width": 1920,
        "height": 1080,
        "aspect_ratio": 1920 / 1080,
        "aspect_ratio_label": "16:9",
        "is_favorite": True,
        "is_blacklisted": False,
        "created_at": "2026-12-29T00:00:00",
        "set_title": "NAS Curated Landscapes",
        "creator_names": ["Archivist"],
    }

    async def fake_nas_get(url: str, headers=None, params=None):
        req = Request("GET", url)
        if "/api/playlists/12/random" in url:
            return Response(200, json=nas_playlist_img, request=req)
        if "/api/images/314/context" in url:
            return Response(200, json=nas_playlist_img, request=req)
        if "/api/images/file/314" in url:
            return Response(200, content=nas_jpeg_bytes, headers={"content-type": "image/png"}, request=req)
        return Response(404, json={"detail": "Not found"}, request=req)

    mock_http = AsyncMock()
    mock_http.get.side_effect = fake_nas_get
    mock_http.__aenter__.return_value = mock_http
    mock_http.__aexit__.return_value = None

    # 1. Create a Scheduled Rule overriding rotation to Smart Playlist #12 on v-nas
    rule_res = await client.post(
        "/api/rotation-rules/",
        json={
            "name": "NAS Smart Playlist Schedule",
            "priority": 50,
            "enabled": 1,
            "source": "playlist",
            "playlist_id": 12,
            "playlist_vault_id": "v-nas",
            "style": "fill",
        },
    )
    assert rule_res.status_code == 201
    created_rule = rule_res.json()
    assert created_rule["playlist_id"] == 12
    assert created_rule["playlist_vault_id"] == "v-nas"

    # 2. Save & re-apply a Rotation Profile containing multi-vault settings
    await client.put(
        "/api/settings/wallpaper_rotation_vault_ids",
        json={"value": '["main","v-nas"]', "description": "Selected vaults"},
    )
    await client.put(
        "/api/settings/wallpaper_rotation_playlist_vault_id",
        json={"value": "v-nas", "description": "Playlist vault"},
    )
    prof_res = await client.post("/api/rotation-profiles/", json={"name": "Multi-Vault Profile"})
    assert prof_res.status_code == 201
    prof_id = prof_res.json()["id"]

    await client.put(
        "/api/settings/wallpaper_rotation_vault_ids",
        json={"value": "main"},
    )
    apply_res = await client.post(f"/api/rotation-profiles/{prof_id}/apply")
    assert apply_res.status_code == 200
    restored_setting = await client.get("/api/settings/wallpaper_rotation_vault_ids")
    assert restored_setting.json()["value"] == '["main","v-nas"]'

    # 3. DisplayFusion path endpoint automatically honors the active scheduled rule (Playlist #12 on v-nas)!
    with (
        patch("app.services.multi_vault_rotation_service.httpx.AsyncClient", return_value=mock_http),
        patch("app.api.rotation_history.httpx.AsyncClient", return_value=mock_http),
    ):
        df_res = await client.get("/api/rotation/random/file/16:9/image.jpg?target_monitor=1&log_rotation=true")
        assert df_res.status_code == 200
        assert df_res.content == nas_jpeg_bytes

        # 4. Cross-vault manual set-wallpaper works for non-main vault images
        set_wp_res = await client.post(
            "/api/rotation-history/set-wallpaper",
            json={
                "image_id": 314,
                "vault_id": "v-nas",
                "target_monitor": "1",
                "style": "fit",
            },
        )
        assert set_wp_res.status_code == 200
        assert set_wp_res.json()["vault_id"] == "v-nas"
