"""Tests for the Automatic Folder Watcher schemas, service, and API endpoints."""

from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.image import Image as ImageModel
from app.models.library_path import LibraryPath
from app.models.set import Set as SetModel
from app.schemas.watcher import (
    WatchedFolderConfig,
    WatcherConfig,
    paths_overlap,
    validate_watched_folder_path,
)
from app.services.folder_watcher_service import (
    FolderWatcherService,
    load_watcher_config,
    save_watcher_config,
)


def _create_test_image(path: Path, color: tuple[int, int, int] = (40, 120, 200), size: tuple[int, int] = (320, 200)) -> Path:
    """Write a valid PNG image with a simple gradient/pattern for deterministic phash."""
    path.parent.mkdir(parents=True, exist_ok=True)
    w, h = size
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[:, :] = color
    cv2.rectangle(img, (20, 20), (w - 20, h - 20), (255 - color[0], color[1], 255 - color[2]), 6)
    cv2.circle(img, (w // 2, h // 2), min(w, h) // 4, (250, 250, 250), -1)
    success, buf = cv2.imencode(".png", img)
    assert success
    buf.tofile(str(path))
    return path


async def _register_library_root(db: AsyncSession, path: Path, is_default: bool = True) -> LibraryPath:
    lp = LibraryPath(path=str(path.resolve()), label="Test Library", is_default=is_default)
    db.add(lp)
    await db.flush()
    await db.refresh(lp)
    return lp


class TestPathValidation:
    def test_paths_overlap_exact_match(self, tmp_path: Path) -> None:
        lib = tmp_path / "library"
        lib.mkdir()
        assert paths_overlap(lib, lib) is True

    def test_paths_overlap_parent_child(self, tmp_path: Path) -> None:
        parent = tmp_path / "root"
        child = parent / "sub" / "inbox"
        child.mkdir(parents=True)
        assert paths_overlap(parent, child) is True
        assert paths_overlap(child, parent) is True

    def test_paths_overlap_sibling_is_false(self, tmp_path: Path) -> None:
        lib = tmp_path / "library"
        inbox = tmp_path / "inbox"
        lib.mkdir()
        inbox.mkdir()
        assert paths_overlap(lib, inbox) is False

    def test_validate_rejects_missing_path(self, tmp_path: Path) -> None:
        missing = tmp_path / "does_not_exist"
        with pytest.raises(ValueError, match="does not exist"):
            validate_watched_folder_path(str(missing), [])

    def test_validate_rejects_file_not_directory(self, tmp_path: Path) -> None:
        file_path = tmp_path / "file.txt"
        file_path.write_text("hello", encoding="utf-8")
        with pytest.raises(ValueError, match="not a directory"):
            validate_watched_folder_path(str(file_path), [])

    def test_validate_rejects_library_root_overlap(self, tmp_path: Path) -> None:
        lib = tmp_path / "library"
        child_inbox = lib / "inbox"
        child_inbox.mkdir(parents=True)
        parent_inbox = tmp_path

        # Exact match
        with pytest.raises(ValueError, match="overlaps with library root"):
            validate_watched_folder_path(str(lib), [lib])
        # Child of library root
        with pytest.raises(ValueError, match="overlaps with library root"):
            validate_watched_folder_path(str(child_inbox), [lib])
        # Parent of library root
        with pytest.raises(ValueError, match="overlaps with library root"):
            validate_watched_folder_path(str(parent_inbox), [lib])

    def test_validate_accepts_separate_directory(self, tmp_path: Path) -> None:
        lib = tmp_path / "library"
        inbox = tmp_path / "inbox"
        lib.mkdir()
        inbox.mkdir()
        resolved = validate_watched_folder_path(str(inbox), [lib])
        assert resolved == inbox.resolve()


@pytest.mark.asyncio
class TestFolderWatcherService:
    async def test_debounce_and_stability_waits_for_unchanged_file(
        self, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        inbox_dir = tmp_path / "inbox"
        lib_dir.mkdir()
        inbox_dir.mkdir()
        await _register_library_root(db_session, lib_dir)

        set_folder = inbox_dir / "ArtistA - Cool Set"
        img_path = _create_test_image(set_folder / "shot1.png")

        service = FolderWatcherService(poll_interval=60.0)
        service._config = WatcherConfig(
            watcher_enabled=True,
            watcher_folders=[
                WatchedFolderConfig(
                    path=str(inbox_dir),
                    auto_tag=False,
                    delete_source=False,
                    debounce_seconds=5.0,
                )
            ],
            watcher_skip_duplicates=True,
        )

        # t=100: first discovery records pending entry, does NOT import
        with patch("app.services.folder_watcher_service.time.monotonic", return_value=100.0):
            s1 = await service.run_poll_cycle(ignore_debounce=False, db=db_session)
        assert s1.imported_count == 0
        assert service.get_status().pending_entries == 1

        # t=103: file changed (append bytes) -> signature changes, resets debounce clock
        with open(img_path, "ab") as f:
            f.write(b"\x00" * 16)
        with patch("app.services.folder_watcher_service.time.monotonic", return_value=103.0):
            s2 = await service.run_poll_cycle(ignore_debounce=False, db=db_session)
        assert s2.imported_count == 0

        # t=107: only 4s since change at 103 (< 5s debounce) -> still waiting
        with patch("app.services.folder_watcher_service.time.monotonic", return_value=107.0):
            s3 = await service.run_poll_cycle(ignore_debounce=False, db=db_session)
        assert s3.imported_count == 0

        # t=109: 6s since change at 103 (>= 5s debounce) -> imports!
        with patch("app.services.folder_watcher_service.time.monotonic", return_value=109.0):
            s4 = await service.run_poll_cycle(ignore_debounce=False, db=db_session)
        assert s4.imported_count == 1
        assert s4.error_count == 0
        assert service.get_status().pending_entries == 0

        sets = (await db_session.execute(select(SetModel))).scalars().all()
        assert len(sets) == 1
        assert sets[0].title == "Cool Set"

        images = (await db_session.execute(select(ImageModel))).scalars().all()
        assert len(images) == 1

    async def test_duplicate_skipping(
        self, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        inbox_dir = tmp_path / "inbox"
        lib_dir.mkdir()
        inbox_dir.mkdir()
        await _register_library_root(db_session, lib_dir)

        _create_test_image(inbox_dir / "ArtistB - First Drop" / "same.png", color=(20, 80, 160))

        service = FolderWatcherService(poll_interval=60.0)
        service._config = WatcherConfig(
            watcher_enabled=True,
            watcher_folders=[
                WatchedFolderConfig(
                    path=str(inbox_dir),
                    auto_tag=False,
                    delete_source=False,
                    debounce_seconds=0.0,
                )
            ],
            watcher_skip_duplicates=True,
        )

        # First pass imports the image
        s1 = await service.run_poll_cycle(ignore_debounce=True, db=db_session)
        assert s1.imported_count == 1
        assert s1.skipped_duplicates == 0

        # Drop identical image in another folder
        _create_test_image(inbox_dir / "ArtistB - Duplicate Drop" / "same_copy.png", color=(20, 80, 160))
        s2 = await service.run_poll_cycle(ignore_debounce=True, db=db_session)
        assert s2.imported_count == 0
        assert s2.skipped_duplicates >= 1

        images = (await db_session.execute(select(ImageModel))).scalars().all()
        assert len(images) == 1

    async def test_delete_source_never_deletes_inbox_root(
        self, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        inbox_dir = tmp_path / "inbox"
        lib_dir.mkdir()
        inbox_dir.mkdir()
        await _register_library_root(db_session, lib_dir)

        sub_dir = inbox_dir / "ArtistC - Cleanup Set"
        img_path = _create_test_image(sub_dir / "wall.png", color=(180, 60, 90))

        service = FolderWatcherService(poll_interval=60.0)
        service._config = WatcherConfig(
            watcher_enabled=True,
            watcher_folders=[
                WatchedFolderConfig(
                    path=str(inbox_dir),
                    auto_tag=False,
                    delete_source=True,
                    debounce_seconds=0.0,
                )
            ],
            watcher_skip_duplicates=True,
        )

        s = await service.run_poll_cycle(ignore_debounce=True, db=db_session)
        assert s.imported_count == 1
        assert not img_path.exists()
        assert not sub_dir.exists()
        assert inbox_dir.exists()

    async def test_demo_mode_disables_watcher(
        self, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(settings, "DEMO_MODE", True)
        service = FolderWatcherService(poll_interval=60.0)

        await service.start()
        status = service.get_status()
        assert status.demo_mode_disabled is True
        assert status.running is False

        resp = await service.scan_now(db=db_session)
        assert resp.status == "demo_mode_disabled"
        assert resp.summary.imported_count == 0


@pytest.mark.asyncio
class TestWatcherAPI:
    async def test_get_and_put_watcher_config(
        self, client: AsyncClient, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        inbox_dir = tmp_path / "inbox"
        lib_dir.mkdir()
        inbox_dir.mkdir()
        lp = await _register_library_root(db_session, lib_dir)

        # GET defaults
        get_res = await client.get("/api/watcher/config")
        assert get_res.status_code == 200
        body = get_res.json()
        assert body["watcher_enabled"] is False
        assert body["watcher_folders"] == []
        assert body["watcher_skip_duplicates"] is True
        assert "status" in body

        # PUT valid config
        payload = {
            "watcher_enabled": True,
            "watcher_skip_duplicates": False,
            "watcher_folders": [
                {
                    "path": str(inbox_dir),
                    "target_library_path_id": lp.id,
                    "auto_tag": False,
                    "delete_source": False,
                    "debounce_seconds": 3.0,
                }
            ],
        }
        with patch("app.api.watcher.folder_watcher_service.reload_config") as mock_reload:
            put_res = await client.put("/api/watcher/config", json=payload)
        assert put_res.status_code == 200
        mock_reload.assert_awaited_once()
        updated = put_res.json()
        assert updated["watcher_enabled"] is True
        assert updated["watcher_skip_duplicates"] is False
        assert len(updated["watcher_folders"]) == 1
        assert Path(updated["watcher_folders"][0]["path"]) == inbox_dir.resolve()

        # Verify persisted in DB settings
        loaded = await load_watcher_config(db_session)
        assert loaded.watcher_enabled is True
        assert loaded.watcher_skip_duplicates is False
        assert len(loaded.watcher_folders) == 1

    async def test_put_rejects_overlap_and_missing_path(
        self, client: AsyncClient, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        lib_dir.mkdir()
        await _register_library_root(db_session, lib_dir)

        # Overlapping library root -> 400
        res_overlap = await client.put(
            "/api/watcher/config",
            json={
                "watcher_enabled": True,
                "watcher_skip_duplicates": True,
                "watcher_folders": [{"path": str(lib_dir)}],
            },
        )
        assert res_overlap.status_code == 400
        assert "overlaps" in res_overlap.json()["detail"].lower()

        # Non-existent path -> 400
        res_missing = await client.put(
            "/api/watcher/config",
            json={
                "watcher_enabled": True,
                "watcher_skip_duplicates": True,
                "watcher_folders": [{"path": str(tmp_path / "missing")}],
            },
        )
        assert res_missing.status_code == 400
        assert "does not exist" in res_missing.json()["detail"].lower()

    async def test_scan_now_endpoint(
        self, client: AsyncClient, db_session: AsyncSession, tmp_path: Path
    ) -> None:
        lib_dir = tmp_path / "library"
        inbox_dir = tmp_path / "inbox"
        lib_dir.mkdir()
        inbox_dir.mkdir()
        await _register_library_root(db_session, lib_dir)
        await save_watcher_config(
            db_session,
            WatcherConfig(
                watcher_enabled=True,
                watcher_folders=[
                    WatchedFolderConfig(
                        path=str(inbox_dir),
                        auto_tag=False,
                        delete_source=False,
                        debounce_seconds=0.0,
                    )
                ],
                watcher_skip_duplicates=True,
            ),
        )
        _create_test_image(inbox_dir / "ArtistD - ScanNow Set" / "img1.png", color=(90, 200, 120))

        res = await client.post("/api/watcher/scan-now")
        assert res.status_code == 200
        data = res.json()
        assert data["status"] == "completed"
        assert data["summary"]["imported_count"] == 1
        assert data["summary"]["scanned_folders"] == 1

    async def test_api_respects_demo_mode(
        self, client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(settings, "DEMO_MODE", True)

        put_res = await client.put(
            "/api/watcher/config",
            json={"watcher_enabled": True, "watcher_folders": [], "watcher_skip_duplicates": True},
        )
        assert put_res.status_code == 403

        scan_res = await client.post("/api/watcher/scan-now")
        assert scan_res.status_code == 403
