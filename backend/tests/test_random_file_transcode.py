import io
from pathlib import Path
import pytest
from httpx import AsyncClient
from PIL import Image


def _create_image_file(path: Path, size: tuple[int, int], fmt: str) -> None:
    img = Image.new("RGB", size, color=(40, 120, 200))
    img.save(path, format=fmt)


async def _seed_image_and_playlist(
    client: AsyncClient, tmp_path: Path, filename: str, size: tuple[int, int], fmt: str
) -> tuple[int, int]:
    file_path = tmp_path / filename
    _create_image_file(file_path, size, fmt)

    creator_res = await client.post(
        "/api/creators/",
        json={"canonical_name": f"Artist-{filename}", "creator_type": "illustrator"},
    )
    assert creator_res.status_code == 200
    creator_id = creator_res.json()["id"]

    set_res = await client.post(
        "/api/sets/",
        json={
            "title": f"Set-{filename}",
            "creator_ids": [creator_id],
            "local_path": str(tmp_path),
        },
    )
    assert set_res.status_code == 200
    set_id = set_res.json()["id"]

    w, h = size
    img_res = await client.post(
        f"/api/images/set/{set_id}",
        json={
            "filename": filename,
            "local_path": str(file_path),
            "width": w,
            "height": h,
            "aspect_ratio": w / h,
            "aspect_ratio_label": "16x9",
            "file_size": file_path.stat().st_size,
        },
    )
    assert img_res.status_code == 200
    image_id = img_res.json()["id"]

    pl_res = await client.post(
        "/api/playlists",
        json={"name": f"Playlist-{filename}", "description": "test"},
    )
    assert pl_res.status_code == 200
    playlist_id = pl_res.json()["id"]

    add_res = await client.post(
        f"/api/playlists/{playlist_id}/images",
        json={"image_ids": [image_id]},
    )
    assert add_res.status_code == 200
    return image_id, playlist_id


@pytest.mark.asyncio
async def test_random_file_resizes_oversized_png_to_jpeg(client: AsyncClient, tmp_path: Path):
    _, playlist_id = await _seed_image_and_playlist(
        client, tmp_path, "oversized_4k.png", (3840, 2160), "PNG"
    )

    for url in (
        "/api/images/random/file?target_width=1920&target_height=1080&format=jpeg",
        f"/api/playlists/{playlist_id}/random/file?target_width=1920&target_height=1080&format=jpeg",
    ):
        resp = await client.get(url)
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "image/jpeg"
        with Image.open(io.BytesIO(resp.content)) as out_img:
            assert out_img.format == "JPEG"
            assert out_img.size == (1920, 1080)


@pytest.mark.asyncio
async def test_random_file_does_not_upscale_small_image(client: AsyncClient, tmp_path: Path):
    image_id, _ = await _seed_image_and_playlist(
        client, tmp_path, "small.webp", (800, 600), "WEBP"
    )

    resp = await client.get(
        f"/api/images/file/{image_id}?target_width=1920&target_height=1080&format=bmp"
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/bmp"
    with Image.open(io.BytesIO(resp.content)) as out_img:
        assert out_img.format == "BMP"
        assert out_img.size == (800, 600)


@pytest.mark.asyncio
async def test_random_file_passes_through_fast_jpeg_within_bounds(client: AsyncClient, tmp_path: Path):
    file_path = tmp_path / "already_fast.jpg"
    _create_image_file(file_path, (1280, 720), "JPEG")
    original_bytes = file_path.read_bytes()

    creator_res = await client.post(
        "/api/creators/",
        json={"canonical_name": "Fast Artist", "creator_type": "illustrator"},
    )
    creator_id = creator_res.json()["id"]
    set_res = await client.post(
        "/api/sets/",
        json={"title": "Fast Set", "creator_ids": [creator_id], "local_path": str(tmp_path)},
    )
    set_id = set_res.json()["id"]
    img_res = await client.post(
        f"/api/images/set/{set_id}",
        json={
            "filename": "already_fast.jpg",
            "local_path": str(file_path),
            "width": 1280,
            "height": 720,
            "aspect_ratio": 1280 / 720,
            "aspect_ratio_label": "16x9",
            "file_size": len(original_bytes),
        },
    )
    image_id = img_res.json()["id"]

    resp = await client.get(f"/api/images/file/{image_id}?target_width=1920&target_height=1080&format=jpeg")
    assert resp.status_code == 200
    assert resp.content == original_bytes


@pytest.mark.asyncio
async def test_random_file_handles_unicode_filename_in_content_disposition(
    client: AsyncClient, tmp_path: Path
):
    await _seed_image_and_playlist(
        client, tmp_path, "壁纸_アート_01.png", (2560, 1440), "PNG"
    )
    resp = await client.get(
        "/api/images/random/file?target_width=1920&target_height=1080&format=jpeg"
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/jpeg"
    assert "filename*=utf-8''" in resp.headers["content-disposition"]


@pytest.mark.asyncio
async def test_random_file_rejects_invalid_dimensions_and_format(client: AsyncClient):
    for url in (
        "/api/images/random/file?target_width=0",
        "/api/images/random/file?target_height=-100",
        "/api/images/random/file?format=gif",
        "/api/playlists/1/random/file?target_width=-1",
    ):
        resp = await client.get(url)
        assert resp.status_code == 422
