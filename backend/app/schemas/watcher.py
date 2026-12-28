"""
Pydantic schemas and validation helpers for the Automatic Folder Watcher.
"""
import os
from pathlib import Path
from pydantic import BaseModel, Field, field_validator


def normalize_fs_path(path: str | Path) -> Path:
    """Resolve symlinks and normalize case for reliable cross-platform path comparisons."""
    resolved = Path(path).expanduser().resolve()
    return Path(os.path.normcase(str(resolved)))


def paths_overlap(path_a: str | Path, path_b: str | Path) -> bool:
    """Return True if two paths are equal or one is an ancestor/descendant of the other."""
    norm_a = normalize_fs_path(path_a)
    norm_b = normalize_fs_path(path_b)
    if norm_a == norm_b:
        return True
    try:
        norm_a.relative_to(norm_b)
        return True
    except ValueError:
        pass
    try:
        norm_b.relative_to(norm_a)
        return True
    except ValueError:
        return False


def validate_watched_folder_path(folder_path: str, library_roots: list[Path]) -> Path:
    """Validate that a watched folder exists, is a readable directory, and does not overlap any library root.

    Returns:
        The resolved Path object.

    Raises:
        ValueError: If validation fails.
    """
    cleaned = folder_path.strip()
    if not cleaned:
        raise ValueError("Watched folder path cannot be empty.")

    resolved = Path(cleaned).expanduser().resolve()

    if not resolved.exists():
        raise ValueError(f"Watched folder does not exist: '{cleaned}'")
    if not resolved.is_dir():
        raise ValueError(f"Watched folder path is not a directory: '{cleaned}'")

    if not os.access(resolved, os.R_OK):
        raise ValueError(f"Watched folder is not readable: '{cleaned}'")

    try:
        with os.scandir(resolved) as it:
            next(it, None)
    except OSError as exc:
        raise ValueError(f"Watched folder is not readable: '{cleaned}' ({exc})") from exc

    for lib_root in library_roots:
        if paths_overlap(resolved, lib_root):
            raise ValueError(
                f"Watched folder '{cleaned}' overlaps with library root '{lib_root}'. "
                "Choose a separate inbox directory to prevent self-import loops."
            )

    return resolved


class WatchedFolderConfig(BaseModel):
    """Configuration for a single watched inbox folder."""

    path: str = Field(..., min_length=1, description="Absolute path to the watched inbox folder")
    target_library_path_id: int | None = Field(
        default=None,
        description="Optional target LibraryPath ID to import into (uses default library path when omitted)",
    )
    auto_tag: bool = Field(
        default=True,
        description="Run AI auto-tagging on imported images when AI tagging is configured",
    )
    delete_source: bool = Field(
        default=False,
        description="Delete source files/subfolders after successful import (never deletes the inbox root itself)",
    )
    debounce_seconds: float = Field(
        default=5.0,
        ge=0.0,
        le=300.0,
        description="Seconds an entry must remain unchanged before importing",
    )

    @field_validator("path")
    @classmethod
    def strip_path(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Watched folder path cannot be empty.")
        return stripped


class WatcherConfig(BaseModel):
    """Persisted configuration for the automatic folder watcher."""

    watcher_enabled: bool = Field(default=False, description="Enable background folder watching")
    watcher_folders: list[WatchedFolderConfig] = Field(
        default_factory=list,
        description="List of configured watched inbox folders",
    )
    watcher_skip_duplicates: bool = Field(
        default=True,
        description="Skip importing images whose perceptual hash already exists in the library",
    )


class WatcherConfigUpdate(WatcherConfig):
    """Payload for updating watcher configuration."""


class WatcherScanSummary(BaseModel):
    """Summary counts from a watcher scan/import pass."""

    scanned_folders: int = 0
    imported_count: int = 0
    skipped_duplicates: int = 0
    skipped_invalid: int = 0
    error_count: int = 0
    errors: list[str] = Field(default_factory=list)


class WatcherStatus(BaseModel):
    """Live runtime status of the folder watcher service."""

    running: bool = False
    demo_mode_disabled: bool = False
    active_folders: list[str] = Field(default_factory=list)
    pending_entries: int = 0
    last_scan_at: str | None = None
    last_error: str | None = None
    last_summary: WatcherScanSummary | None = None


class WatcherConfigResponse(WatcherConfig):
    """Combined watcher configuration and live runtime status."""

    status: WatcherStatus


class ScanNowResponse(BaseModel):
    """Response returned by POST /api/watcher/scan-now."""

    status: str = Field(..., description="One of: completed, disabled, demo_mode_disabled, error")
    message: str
    summary: WatcherScanSummary
