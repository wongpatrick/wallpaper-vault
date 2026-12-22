"""
File-based concurrency lock for self-contained local vaults.
Prevents two backend processes from opening the same SQLite database simultaneously.
Uses atomic O_CREAT | O_EXCL creation to avoid TOCTOU races.
"""
from __future__ import annotations

import json
import os
import socket
import sys
from datetime import datetime, timezone
from pathlib import Path

import structlog

logger = structlog.get_logger(__name__)

# Distinct from Uvicorn's STARTUP_FAILURE (3)
LOCK_CONFLICT_EXIT_CODE = 42
_MAX_ACQUIRE_ATTEMPTS = 3


class VaultLockError(RuntimeError):
    """Raised when a vault directory is already locked by another active process."""


def _is_pid_alive(pid: int) -> bool:
    """Check whether a process ID is currently running on this host."""
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True

    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        ERROR_ACCESS_DENIED = 5
        STILL_ACTIVE = 259
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return ctypes.get_last_error() == ERROR_ACCESS_DENIED
        try:
            exit_code = wintypes.DWORD()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return False
        finally:
            kernel32.CloseHandle(handle)
    else:
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True


def is_pid_alive(pid: int) -> bool:
    """Public wrapper around _is_pid_alive for cross-platform process checks."""
    return _is_pid_alive(pid)


def _write_lock_exclusively(lock_path: Path, payload: bytes) -> None:
    """Atomically create lock_path with O_CREAT | O_EXCL and write payload."""
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    fd = os.open(str(lock_path), flags, 0o600)
    try:
        os.write(fd, payload)
    finally:
        os.close(fd)


def acquire_vault_lock(lock_path: Path) -> None:
    """Acquire an exclusive lock file for a vault directory.

    If a lock file exists and its owning PID is still alive on the same host,
    raises VaultLockError. Stale locks (dead PID or invalid JSON) are taken over.
    """
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    current_host = socket.gethostname()
    current_pid = os.getpid()
    payload = json.dumps(
        {
            "pid": current_pid,
            "hostname": current_host,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        },
        indent=2,
    ).encode("utf-8")

    for _attempt in range(_MAX_ACQUIRE_ATTEMPTS):
        try:
            _write_lock_exclusively(lock_path, payload)
            logger.info("Acquired vault lock", lock_path=str(lock_path), pid=current_pid)
            return
        except FileExistsError:
            try:
                raw = lock_path.read_text(encoding="utf-8")
                data = json.loads(raw)
                existing_pid = int(data.get("pid", 0))
                existing_host = str(data.get("hostname", ""))
                existing_ts = data.get("timestamp", "unknown")

                if existing_host == current_host and existing_pid == current_pid:
                    return

                if existing_host == current_host and _is_pid_alive(existing_pid):
                    raise VaultLockError(
                        f"Vault is already open by another process "
                        f"(pid={existing_pid}, host={existing_host}, since={existing_ts})"
                    )

                logger.warning(
                    "Taking over stale vault lock",
                    lock_path=str(lock_path),
                    stale_pid=existing_pid,
                    stale_host=existing_host,
                    stale_since=existing_ts,
                )
            except VaultLockError:
                raise
            except Exception as e:
                logger.warning(
                    "Taking over unreadable/corrupt vault lock",
                    lock_path=str(lock_path),
                    error=str(e),
                )

            try:
                lock_path.unlink(missing_ok=True)
            except OSError as e:
                raise VaultLockError(f"Could not replace stale vault lock: {e}") from e

    raise VaultLockError(f"Failed to acquire vault lock after {_MAX_ACQUIRE_ATTEMPTS} attempts: {lock_path}")


def release_vault_lock(lock_path: Path) -> None:
    """Release the vault lock file if owned by the current process."""
    if not lock_path.exists():
        return
    try:
        raw = lock_path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if int(data.get("pid", -1)) == os.getpid() and data.get("hostname") == socket.gethostname():
            lock_path.unlink(missing_ok=True)
            logger.info("Released vault lock", lock_path=str(lock_path))
    except Exception as e:
        logger.warning("Failed to release vault lock cleanly", lock_path=str(lock_path), error=str(e))
