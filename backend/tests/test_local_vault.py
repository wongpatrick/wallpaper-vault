"""
Tests for self-contained local vault mode (VAULT_DIR), directory isolation,
relative library path helpers, and concurrency lock file handling.
"""
import json
import os
from pathlib import Path

import pytest

from app.core.config import Settings, settings
from app.core.constants import get_thumbs_dir
from app.core.vault_lock import (
    VaultLockError,
    acquire_vault_lock,
    release_vault_lock,
)
from app.core.vault_utils import resolve_storage_path, to_storage_path


def test_settings_vault_dir_derivation(tmp_path: Path):
    vault_dir = tmp_path / "my-vault"
    s = Settings(VAULT_DIR=str(vault_dir))
    expected_root = vault_dir.resolve()
    assert s.vault_root == expected_root
    assert s.data_dir == expected_root / ".wallpaper-vault"
    assert s.thumbs_dir == expected_root / ".wallpaper-vault" / "thumbs"
    assert s.temp_imports_dir == expected_root / ".wallpaper-vault" / "temp_imports"
    assert s.logs_dir == expected_root / ".wallpaper-vault" / "logs"
    assert s.lock_file_path == expected_root / ".wallpaper-vault" / "vault.lock"
    assert s.DATABASE_URL == f"sqlite+aiosqlite:///{(expected_root / '.wallpaper-vault' / 'vault.db').as_posix()}"


def test_settings_default_without_vault_dir():
    s = Settings(VAULT_DIR=None)
    assert s.vault_root is None
    assert s.thumbs_dir.name == "thumbs"
    assert s.temp_imports_dir.name == "temp_imports"
    assert s.logs_dir.name == "logs"


def test_thumbs_and_temp_imports_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    vault_a = tmp_path / "vault_a"
    vault_b = tmp_path / "vault_b"

    monkeypatch.setattr(settings, "VAULT_DIR", str(vault_a))
    thumbs_a = get_thumbs_dir()
    assert thumbs_a == vault_a.resolve() / ".wallpaper-vault" / "thumbs"

    from app.api.image_import import get_temp_imports_root
    temp_a = get_temp_imports_root()
    assert temp_a == vault_a.resolve() / ".wallpaper-vault" / "temp_imports"
    assert temp_a.exists()

    monkeypatch.setattr(settings, "VAULT_DIR", str(vault_b))
    thumbs_b = get_thumbs_dir()
    temp_b = get_temp_imports_root()
    assert thumbs_b == vault_b.resolve() / ".wallpaper-vault" / "thumbs"
    assert temp_b == vault_b.resolve() / ".wallpaper-vault" / "temp_imports"
    assert thumbs_a != thumbs_b
    assert temp_a != temp_b


def test_relative_storage_path_round_trip_and_relocation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    vault_old = tmp_path / "drive_e_vault"
    vault_new = tmp_path / "drive_f_vault"
    sub_dir = vault_old / "Sets" / "Artist"
    sub_dir.mkdir(parents=True, exist_ok=True)
    outside_dir = tmp_path / "outside_library"
    outside_dir.mkdir(parents=True, exist_ok=True)

    # Inside VAULT_DIR -> relative POSIX path
    monkeypatch.setattr(settings, "VAULT_DIR", str(vault_old))
    assert to_storage_path(str(vault_old)) == "."
    assert to_storage_path(".") == "."
    stored_sub = to_storage_path(str(sub_dir))
    assert stored_sub == "Sets/Artist"

    # Outside VAULT_DIR -> stays absolute
    stored_outside = to_storage_path(str(outside_dir))
    assert Path(stored_outside).is_absolute()

    # Simulate relocation / drive letter change
    monkeypatch.setattr(settings, "VAULT_DIR", str(vault_new))
    assert resolve_storage_path(".") == vault_new.resolve()
    assert resolve_storage_path(stored_sub) == (vault_new / "Sets" / "Artist").resolve()
    assert resolve_storage_path(stored_outside) == outside_dir.resolve()


def test_storage_path_noop_for_main_vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "VAULT_DIR", None)
    p = str(tmp_path / "main_library")
    assert to_storage_path(p) == p.replace("\\", "/")
    assert resolve_storage_path(p) == Path(p)


def test_vault_lock_acquire_release_and_reacquire(tmp_path: Path):
    lock_path = tmp_path / ".wallpaper-vault" / "vault.lock"
    acquire_vault_lock(lock_path)
    assert lock_path.exists()

    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["pid"] == os.getpid()

    # Same PID re-acquire is idempotent
    acquire_vault_lock(lock_path)

    release_vault_lock(lock_path)
    assert not lock_path.exists()


def test_vault_lock_conflict_with_live_pid(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import socket

    lock_path = tmp_path / ".wallpaper-vault" / "vault.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text(
        json.dumps(
            {
                "pid": 99999,
                "hostname": socket.gethostname(),
                "timestamp": "2026-12-21T00:00:00+00:00",
            }
        ),
        encoding="utf-8",
    )

    # Simulate that PID 99999 is alive
    monkeypatch.setattr("app.core.vault_lock._is_pid_alive", lambda pid: pid == 99999)
    with pytest.raises(VaultLockError, match="already open"):
        acquire_vault_lock(lock_path)


def test_vault_lock_takes_over_stale_dead_pid(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import socket

    lock_path = tmp_path / ".wallpaper-vault" / "vault.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text(
        json.dumps(
            {
                "pid": 99998,
                "hostname": socket.gethostname(),
                "timestamp": "2026-12-20T00:00:00+00:00",
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr("app.core.vault_lock._is_pid_alive", lambda _pid: False)
    acquire_vault_lock(lock_path)

    data = json.loads(lock_path.read_text(encoding="utf-8"))
    assert data["pid"] == os.getpid()
    release_vault_lock(lock_path)
