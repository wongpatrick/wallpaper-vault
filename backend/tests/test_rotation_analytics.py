from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.image import Image
from app.models.rotation_history import RotationHistory
from app.models.set import Set


@pytest.mark.asyncio
async def test_rotation_status_filter_and_smart_playlist(
    client: AsyncClient,
    db_session: AsyncSession,
):
    test_set = Set(title="Rotation Filter Set", local_path="/tmp/rot_filter")
    db_session.add(test_set)
    await db_session.flush()

    img_shown_1 = Image(
        set_id=test_set.id,
        filename="shown_1.jpg",
        local_path="/tmp/rot_filter/shown_1.jpg",
        width=1920,
        height=1080,
        aspect_ratio=16 / 9,
        aspect_ratio_label="16x9",
        rating="safe",
    )
    img_shown_2 = Image(
        set_id=test_set.id,
        filename="shown_2.jpg",
        local_path="/tmp/rot_filter/shown_2.jpg",
        width=1920,
        height=1080,
        aspect_ratio=16 / 9,
        aspect_ratio_label="16x9",
        rating="safe",
    )
    img_never_1 = Image(
        set_id=test_set.id,
        filename="never_1.jpg",
        local_path="/tmp/rot_filter/never_1.jpg",
        width=1920,
        height=1080,
        aspect_ratio=16 / 9,
        aspect_ratio_label="16x9",
        rating="safe",
    )
    db_session.add_all([img_shown_1, img_shown_2, img_never_1])
    await db_session.flush()

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db_session.add_all([
        RotationHistory(image_id=img_shown_1.id, timestamp=now - timedelta(days=1)),
        RotationHistory(image_id=img_shown_1.id, timestamp=now),
        RotationHistory(image_id=img_shown_2.id, timestamp=now - timedelta(days=2)),
    ])
    await db_session.commit()

    # Gallery filter: all
    resp = await client.get("/api/images/", params={"rotation_status": "all"})
    assert resp.status_code == 200
    assert {i["filename"] for i in resp.json()["items"]} == {
        "shown_1.jpg",
        "shown_2.jpg",
        "never_1.jpg",
    }

    # Gallery filter: shown
    resp = await client.get("/api/images/", params={"rotation_status": "shown"})
    assert resp.status_code == 200
    assert {i["filename"] for i in resp.json()["items"]} == {
        "shown_1.jpg",
        "shown_2.jpg",
    }

    # Gallery filter: never_shown
    resp = await client.get("/api/images/", params={"rotation_status": "never_shown"})
    assert resp.status_code == 200
    assert {i["filename"] for i in resp.json()["items"]} == {"never_1.jpg"}

    # Smart playlist: never_shown
    pl_resp = await client.post(
        "/api/playlists",
        json={
            "name": "Unseen Wallpapers",
            "is_smart": True,
            "rules": {"rotation_status": "never_shown"},
        },
    )
    assert pl_resp.status_code == 200, pl_resp.text
    pl_id = pl_resp.json()["id"]
    assert pl_resp.json()["image_count"] == 1

    detail_resp = await client.get(f"/api/playlists/{pl_id}")
    assert detail_resp.status_code == 200
    assert [entry["image"]["filename"] for entry in detail_resp.json()["images"]] == [
        "never_1.jpg"
    ]

    # Smart playlist: shown
    pl_shown_resp = await client.post(
        "/api/playlists",
        json={
            "name": "Seen Wallpapers",
            "is_smart": True,
            "rules": {"rotation_status": "shown"},
        },
    )
    assert pl_shown_resp.status_code == 200, pl_shown_resp.text
    assert pl_shown_resp.json()["image_count"] == 2


@pytest.mark.asyncio
async def test_rotation_analytics_windows_and_empty_library(
    client: AsyncClient,
    db_session: AsyncSession,
):
    # Empty library baseline
    empty_resp = await client.get("/api/rotation-history/analytics", params={"days": 30})
    assert empty_resp.status_code == 200
    empty_data = empty_resp.json()
    assert empty_data["total_rotations"] == 0
    assert empty_data["unique_images_shown"] == 0
    assert empty_data["total_library_images"] == 0
    assert empty_data["never_shown_count"] == 0
    assert empty_data["library_coverage_pct"] == 0.0
    assert empty_data["top_images"] == []
    assert len(empty_data["daily_counts"]) == 30

    # Seed library + history across recent and older dates
    test_set = Set(title="Analytics Set", local_path="/tmp/rot_analytics")
    db_session.add(test_set)
    await db_session.flush()

    imgs = [
        Image(
            set_id=test_set.id,
            filename=f"wall_{i}.jpg",
            local_path=f"/tmp/rot_analytics/wall_{i}.jpg",
            width=1920,
            height=1080,
        )
        for i in range(4)
    ]
    db_session.add_all(imgs)
    await db_session.flush()

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db_session.add_all([
        # Recent (within 7d)
        RotationHistory(image_id=imgs[0].id, timestamp=now),
        RotationHistory(image_id=imgs[0].id, timestamp=now - timedelta(days=1)),
        RotationHistory(image_id=imgs[1].id, timestamp=now - timedelta(days=2)),
        # Older (outside 7d, inside 30d)
        RotationHistory(image_id=imgs[1].id, timestamp=now - timedelta(days=15)),
        # Much older (outside 30d, inside all time)
        RotationHistory(image_id=imgs[2].id, timestamp=now - timedelta(days=60)),
    ])
    # imgs[3] never shown
    await db_session.commit()

    # 7-day window
    r7 = await client.get("/api/rotation-history/analytics", params={"days": 7})
    assert r7.status_code == 200
    d7 = r7.json()
    assert d7["days"] == 7
    assert d7["total_rotations"] == 3
    assert d7["unique_images_shown"] == 2
    assert d7["total_library_images"] == 4
    assert d7["never_shown_count"] == 1
    assert d7["library_coverage_pct"] == 75.0
    assert d7["top_images"][0]["image"]["filename"] == "wall_0.jpg"
    assert d7["top_images"][0]["play_count"] == 2
    assert len(d7["daily_counts"]) == 7

    # 30-day window
    r30 = await client.get("/api/rotation-history/analytics", params={"days": 30})
    assert r30.status_code == 200
    d30 = r30.json()
    assert d30["total_rotations"] == 4
    assert d30["unique_images_shown"] == 2
    assert len(d30["daily_counts"]) == 30

    # All-time window (days=0)
    r_all = await client.get("/api/rotation-history/analytics", params={"days": 0})
    assert r_all.status_code == 200
    d_all = r_all.json()
    assert d_all["days"] == 0
    assert d_all["total_rotations"] == 5
    assert d_all["unique_images_shown"] == 3
    assert len(d_all["top_images"]) == 3
    assert sum(entry["count"] for entry in d_all["daily_counts"]) == 5
