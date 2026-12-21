import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.aspect_ratio import parse_positive_ratio
from app.models.image import Image
from app.models.set import Set


def test_parse_positive_ratio():
    assert parse_positive_ratio("16:9") == pytest.approx(16 / 9)
    assert parse_positive_ratio("21/9") == pytest.approx(21 / 9)
    assert parse_positive_ratio("16x9") == pytest.approx(16 / 9)
    assert parse_positive_ratio("1.78") == pytest.approx(1.78)
    assert parse_positive_ratio("  4 : 3  ") == pytest.approx(4 / 3)
    assert parse_positive_ratio("") is None
    assert parse_positive_ratio(None) is None
    assert parse_positive_ratio("0:9") is None
    assert parse_positive_ratio("16:0") is None
    assert parse_positive_ratio("-16:9") is None
    assert parse_positive_ratio("abc") is None
    assert parse_positive_ratio("16:9:3") is None


@pytest.mark.asyncio
async def test_filter_images_by_orientation_and_custom_ratio(
    client: AsyncClient,
    db_session: AsyncSession,
):
    test_set = Set(title="Orientation Test Set", local_path="/tmp/orientation_test")
    db_session.add(test_set)
    await db_session.flush()

    images = [
        Image(
            set_id=test_set.id,
            filename="landscape_16_9.jpg",
            local_path="/tmp/orientation_test/landscape_16_9.jpg",
            width=1920,
            height=1080,
            aspect_ratio=1920 / 1080,
            aspect_ratio_label="16x9",
        ),
        Image(
            set_id=test_set.id,
            filename="ultrawide_3440_1440.jpg",
            local_path="/tmp/orientation_test/ultrawide_3440_1440.jpg",
            width=3440,
            height=1440,
            aspect_ratio=3440 / 1440,
            aspect_ratio_label="21x9",
        ),
        Image(
            set_id=test_set.id,
            filename="portrait_9_16.jpg",
            local_path="/tmp/orientation_test/portrait_9_16.jpg",
            width=1080,
            height=1920,
            aspect_ratio=1080 / 1920,
            aspect_ratio_label="9x16",
        ),
        Image(
            set_id=test_set.id,
            filename="square_1_1.jpg",
            local_path="/tmp/orientation_test/square_1_1.jpg",
            width=1000,
            height=1000,
            aspect_ratio=1.0,
            aspect_ratio_label="1x1",
        ),
    ]
    db_session.add_all(images)
    await db_session.commit()

    # Landscape
    resp = await client.get("/api/images/", params={"orientation": "landscape"})
    assert resp.status_code == 200
    names = {item["filename"] for item in resp.json()["items"]}
    assert names == {"landscape_16_9.jpg", "ultrawide_3440_1440.jpg"}

    # Portrait
    resp = await client.get("/api/images/", params={"orientation": "portrait"})
    assert resp.status_code == 200
    names = {item["filename"] for item in resp.json()["items"]}
    assert names == {"portrait_9_16.jpg"}

    # Square
    resp = await client.get("/api/images/", params={"orientation": "square"})
    assert resp.status_code == 200
    names = {item["filename"] for item in resp.json()["items"]}
    assert names == {"square_1_1.jpg"}

    # Custom ratio: 16:9
    resp = await client.get("/api/images/", params={"orientation": "custom", "aspect_ratio": "16:9"})
    assert resp.status_code == 200
    names = {item["filename"] for item in resp.json()["items"]}
    assert names == {"landscape_16_9.jpg"}

    # Custom ratio: 21:9 (matches 3440x1440 = 2.3889 within 5% tolerance of 2.3333)
    resp = await client.get("/api/images/", params={"orientation": "custom", "aspect_ratio": "21:9"})
    assert resp.status_code == 200
    names = {item["filename"] for item in resp.json()["items"]}
    assert names == {"ultrawide_3440_1440.jpg"}

    # Custom ratio: slash, x, and decimal formats
    for ratio_value in ("9/16", "9x16", "0.5625"):
        resp = await client.get("/api/images/", params={"aspect_ratio": ratio_value})
        assert resp.status_code == 200
        names = {item["filename"] for item in resp.json()["items"]}
        assert names == {"portrait_9_16.jpg"}

    # Random endpoint also supports square orientation
    resp = await client.get("/api/images/random", params={"orientation": "square"})
    assert resp.status_code == 200
    assert resp.json()["filename"] == "square_1_1.jpg"
