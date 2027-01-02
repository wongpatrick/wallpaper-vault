"""
Background Automatic Folder Watcher (Drop-to-Import) service.

Uses async filesystem polling (via threadpool) with size/mtime stability checks
and per-entry debouncing so partially copied files are never imported prematurely.
Reuses the existing modular import, parsing, duplicate-check, and AI-tagging pipeline.
"""
import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import time
from typing import Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload
import structlog

from app.core import tasks
from app.core.aspect_ratio import get_aspect_ratio_labels, parse_ratio
from app.core.color_utils import get_color_bucket
from app.core.config import settings
from app.core.crop import (
    collect_image_paths,
    compute_focal_point,
    load_image,
    process_image,
)
from app.core.enums import ImageRating, TaskStatus
from app.core.face_config import load_face_detection_config
from app.core.image_analysis import calculate_dominant_color, calculate_phash
from app.core.log_utils import safe_log_val
from app.core.parsing import DASH_SPLIT_PATTERN, FALLBACK_DASH_SPLIT_PATTERN
from app.core.utils import sanitize_filename
from app.core.vault_utils import resolve_all_vault_roots, resolve_vault_root
from app.crud.creator import create_creator, get_creator_by_name_or_alias
from app.crud.set import get_set_by_title_and_creators
from app.crud.settings import get_setting, update_setting
from app.db.session import SessionLocal
from app.models.image import Image as ImageModel
from app.models.set import Set as SetModel
from app.schemas.creator import CreatorCreate
from app.schemas.settings import SettingUpdate
from app.schemas.watcher import (
    ScanNowResponse,
    WatchedFolderConfig,
    WatcherConfig,
    WatcherScanSummary,
    WatcherStatus,
    normalize_fs_path,
    paths_overlap,
)
from app.services.ai_tagging_service import (
    apply_set_tag_rollups,
    get_ai_tagging_config,
    tag_image_file,
)
from app.services.file_service import delete_dir_if_empty_async, retry_delete
from app.services.import_parser import (
    compile_parsing_regex,
    parse_and_validate_candidates,
)

logger = structlog.get_logger(__name__)

SETTING_WATCHER_ENABLED = "watcher_enabled"
SETTING_WATCHER_FOLDERS = "watcher_folders"
SETTING_WATCHER_SKIP_DUPLICATES = "watcher_skip_duplicates"

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".bmp", ".tiff", ".webp"}
IGNORED_TEMP_EXTENSIONS = {".tmp", ".part", ".crdownload", ".partial"}
DEFAULT_POLL_INTERVAL_S = 2.0


@dataclass
class _EntrySignature:
    total_size: int
    max_mtime: float
    file_count: int

    def as_tuple(self) -> tuple[int, float, int]:
        return (self.total_size, self.max_mtime, self.file_count)


@dataclass
class _PendingEntry:
    path: str
    folder_config: WatchedFolderConfig
    is_dir: bool
    signature: tuple[int, float, int]
    last_changed_at: float


def _is_ignored_filename(name: str) -> bool:
    if name.startswith("."):
        return True
    suffix = Path(name).suffix.lower()
    return suffix in IGNORED_TEMP_EXTENSIONS


def _snapshot_entry_sync(entry_path: Path, is_dir: bool) -> Optional[_EntrySignature]:
    """Compute (total_size, max_mtime, image_file_count) for a file or directory."""
    try:
        if not is_dir:
            if _is_ignored_filename(entry_path.name):
                return None
            if entry_path.suffix.lower() not in IMAGE_EXTENSIONS:
                return None
            stat = entry_path.stat()
            return _EntrySignature(
                total_size=stat.st_size,
                max_mtime=stat.st_mtime,
                file_count=1,
            )

        total_size = 0
        max_mtime = 0.0
        file_count = 0
        stack = [entry_path]
        while stack:
            current = stack.pop()
            try:
                with os.scandir(current) as it:
                    for child in it:
                        if _is_ignored_filename(child.name):
                            continue
                        try:
                            if child.is_dir(follow_symlinks=False):
                                stack.append(Path(child.path))
                            elif child.is_file(follow_symlinks=False):
                                if Path(child.name).suffix.lower() not in IMAGE_EXTENSIONS:
                                    continue
                                stat = child.stat(follow_symlinks=False)
                                total_size += stat.st_size
                                if stat.st_mtime > max_mtime:
                                    max_mtime = stat.st_mtime
                                file_count += 1
                        except OSError:
                            continue
            except OSError:
                continue

        if file_count == 0:
            return None
        return _EntrySignature(
            total_size=total_size,
            max_mtime=max_mtime,
            file_count=file_count,
        )
    except OSError:
        return None


def _scan_inbox_root_sync(inbox_path: Path) -> list[tuple[str, bool, _EntrySignature]]:
    """Scan immediate children of an inbox folder and return (resolved_path, is_dir, signature)."""
    results: list[tuple[str, bool, _EntrySignature]] = []
    if not inbox_path.exists() or not inbox_path.is_dir():
        return results

    try:
        with os.scandir(inbox_path) as it:
            entries = sorted(it, key=lambda e: e.name.lower())
            for entry in entries:
                if _is_ignored_filename(entry.name):
                    continue
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                    is_file = entry.is_file(follow_symlinks=False)
                except OSError:
                    continue
                if not is_dir and not is_file:
                    continue
                child_path = Path(entry.path).resolve()
                sig = _snapshot_entry_sync(child_path, is_dir)
                if sig is not None:
                    results.append((str(child_path), is_dir, sig))
    except OSError as exc:
        logger.warning(
            "Failed to scan watched inbox folder",
            path=safe_log_val(str(inbox_path)),
            error=str(exc),
        )
    return results


def _parse_bool(value: Optional[str], default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in ("true", "1", "yes")


async def load_watcher_config(db: AsyncSession) -> WatcherConfig:
    """Load WatcherConfig from the Setting key-value store."""
    enabled_row = await get_setting(db, SETTING_WATCHER_ENABLED)
    folders_row = await get_setting(db, SETTING_WATCHER_FOLDERS)
    skip_dups_row = await get_setting(db, SETTING_WATCHER_SKIP_DUPLICATES)

    enabled = _parse_bool(enabled_row.value if enabled_row else None, default=False)
    skip_duplicates = _parse_bool(
        skip_dups_row.value if skip_dups_row else None, default=True
    )

    folders: list[WatchedFolderConfig] = []
    if folders_row and folders_row.value:
        try:
            raw_list = json.loads(folders_row.value)
            if isinstance(raw_list, list):
                for item in raw_list:
                    if isinstance(item, dict):
                        folders.append(WatchedFolderConfig.model_validate(item))
        except Exception as exc:
            logger.error("Failed to parse watcher_folders setting", error=str(exc))

    return WatcherConfig(
        watcher_enabled=enabled,
        watcher_folders=folders,
        watcher_skip_duplicates=skip_duplicates,
    )


async def save_watcher_config(db: AsyncSession, config: WatcherConfig) -> WatcherConfig:
    """Persist WatcherConfig to the Setting key-value store."""
    await update_setting(
        db,
        SETTING_WATCHER_ENABLED,
        SettingUpdate(
            value="true" if config.watcher_enabled else "false",
            description="Enable background automatic folder watcher",
        ),
    )
    await update_setting(
        db,
        SETTING_WATCHER_FOLDERS,
        SettingUpdate(
            value=json.dumps([f.model_dump() for f in config.watcher_folders]),
            description="JSON list of watched inbox folder configurations",
        ),
    )
    await update_setting(
        db,
        SETTING_WATCHER_SKIP_DUPLICATES,
        SettingUpdate(
            value="true" if config.watcher_skip_duplicates else "false",
            description="Skip duplicate images (by perceptual hash) during watcher imports",
        ),
    )
    return config


def _build_task_summary_message(summary: WatcherScanSummary) -> Optional[str]:
    parts: list[str] = []
    if summary.imported_count:
        parts.append(f"Imported {summary.imported_count}")
    if summary.skipped_duplicates:
        parts.append(f"Skipped {summary.skipped_duplicates} duplicate(s)")
    if summary.skipped_invalid:
        parts.append(f"Skipped {summary.skipped_invalid} invalid")
    if summary.error_count:
        parts.append(f"{summary.error_count} error(s)")
    return ", ".join(parts) if parts else None


class FolderWatcherService:
    """Manages background watching and drop-to-import execution for inbox folders."""

    def __init__(self, poll_interval: float = DEFAULT_POLL_INTERVAL_S) -> None:
        self.poll_interval = poll_interval
        self._config: WatcherConfig = WatcherConfig()
        self._pending: dict[str, _PendingEntry] = {}
        self._processed_signatures: dict[str, tuple[int, float, int]] = {}
        self._task: Optional[asyncio.Task[None]] = None
        self._stop_event: asyncio.Event = asyncio.Event()
        self._scan_lock: asyncio.Lock = asyncio.Lock()
        self._last_scan_at: Optional[str] = None
        self._last_error: Optional[str] = None
        self._last_summary: Optional[WatcherScanSummary] = None
        self._running: bool = False

    def get_status(self) -> WatcherStatus:
        """Return a snapshot of the service's current runtime status."""
        demo_disabled = bool(settings.DEMO_MODE)
        return WatcherStatus(
            running=self._running and not demo_disabled,
            demo_mode_disabled=demo_disabled,
            active_folders=[f.path for f in self._config.watcher_folders]
            if self._config.watcher_enabled and not demo_disabled
            else [],
            pending_entries=len(self._pending),
            last_scan_at=self._last_scan_at,
            last_error=self._last_error,
            last_summary=self._last_summary,
        )

    async def start(self) -> None:
        """Load configuration and start the background polling loop if enabled."""
        if settings.DEMO_MODE:
            logger.info("Folder watcher disabled in demo mode")
            self._running = False
            return

        async with SessionLocal() as db:
            self._config = await load_watcher_config(db)

        self._stop_event.clear()
        self._pending.clear()

        if not self._config.watcher_enabled:
            logger.info("Folder watcher is disabled in settings")
            self._running = False
            return

        if self._task is None or self._task.done():
            self._running = True
            self._task = asyncio.create_task(
                self._poll_loop(), name="folder-watcher-loop"
            )
            logger.info(
                "Folder watcher started",
                folder_count=len(self._config.watcher_folders),
                poll_interval=self.poll_interval,
            )

    async def stop(self) -> None:
        """Stop the background polling loop cleanly."""
        self._stop_event.set()
        self._running = False
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        self._pending.clear()
        self._processed_signatures.clear()
        logger.info("Folder watcher stopped")

    async def reload_config(self, config: Optional[WatcherConfig] = None) -> None:
        """Reload watcher configuration and start/stop the loop as needed."""
        if settings.DEMO_MODE:
            await self.stop()
            return

        if config is None:
            async with SessionLocal() as db:
                config = await load_watcher_config(db)

        self._config = config
        self._pending.clear()
        self._last_error = None

        if self._config.watcher_enabled:
            if self._task is None or self._task.done():
                self._stop_event.clear()
                self._running = True
                self._task = asyncio.create_task(
                    self._poll_loop(), name="folder-watcher-loop"
                )
                logger.info(
                    "Folder watcher started after config reload",
                    folder_count=len(self._config.watcher_folders),
                )
            else:
                logger.info(
                    "Folder watcher config reloaded",
                    folder_count=len(self._config.watcher_folders),
                )
        else:
            await self.stop()

    async def _poll_loop(self) -> None:
        try:
            while not self._stop_event.is_set():
                try:
                    await self.run_poll_cycle(ignore_debounce=False)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self._last_error = str(exc)
                    logger.error("Folder watcher poll cycle failed", error=str(exc))

                try:
                    await asyncio.wait_for(
                        self._stop_event.wait(), timeout=self.poll_interval
                    )
                except asyncio.TimeoutError:
                    continue
        except asyncio.CancelledError:
            raise
        finally:
            self._running = False

    async def scan_now(self, db: Optional[AsyncSession] = None) -> ScanNowResponse:
        """Trigger an immediate scan and import pass across all configured inbox folders."""
        if settings.DEMO_MODE:
            return ScanNowResponse(
                status="demo_mode_disabled",
                message="Folder watcher is disabled in demo mode.",
                summary=WatcherScanSummary(),
            )

        if db is not None:
            self._config = await load_watcher_config(db)
        else:
            async with SessionLocal() as session:
                self._config = await load_watcher_config(session)

        if not self._config.watcher_folders:
            return ScanNowResponse(
                status="disabled",
                message="No watched folders are configured.",
                summary=WatcherScanSummary(),
            )

        summary = await self.run_poll_cycle(ignore_debounce=True, db=db)
        status_val = "completed" if summary.error_count == 0 else "error"
        msg = _build_task_summary_message(summary) or "Scan completed; no new images to import."
        return ScanNowResponse(status=status_val, message=msg, summary=summary)

    async def run_poll_cycle(
        self,
        ignore_debounce: bool = False,
        db: Optional[AsyncSession] = None,
    ) -> WatcherScanSummary:
        """Execute a single scan cycle: detect changes, check stability/debounce, import ready entries."""
        summary = WatcherScanSummary()
        if settings.DEMO_MODE:
            return summary

        async with self._scan_lock:
            now = time.monotonic()
            seen_keys: set[str] = set()
            ready_entries: list[_PendingEntry] = []

            if db is not None:
                library_roots = await resolve_all_vault_roots(db)
            else:
                async with SessionLocal() as session:
                    library_roots = await resolve_all_vault_roots(session)

            for folder_cfg in self._config.watcher_folders:
                inbox_path = Path(folder_cfg.path).expanduser().resolve()
                if not inbox_path.exists() or not inbox_path.is_dir():
                    summary.error_count += 1
                    summary.errors.append(f"Watched folder not found: {folder_cfg.path}")
                    continue

                if any(paths_overlap(inbox_path, root) for root in library_roots):
                    summary.error_count += 1
                    summary.errors.append(
                        f"Skipping watched folder overlapping library root: {folder_cfg.path}"
                    )
                    continue

                summary.scanned_folders += 1
                discovered = await asyncio.to_thread(_scan_inbox_root_sync, inbox_path)

                for entry_str, is_dir, sig in discovered:
                    norm_key = str(normalize_fs_path(entry_str))
                    seen_keys.add(norm_key)
                    sig_tuple = sig.as_tuple()

                    existing = self._pending.get(norm_key)
                    if existing is None or existing.signature != sig_tuple:
                        if not ignore_debounce and self._processed_signatures.get(norm_key) == sig_tuple:
                            continue
                        pending = _PendingEntry(
                            path=entry_str,
                            folder_config=folder_cfg,
                            is_dir=is_dir,
                            signature=sig_tuple,
                            last_changed_at=now,
                        )
                        self._pending[norm_key] = pending
                        if ignore_debounce or folder_cfg.debounce_seconds <= 0:
                            ready_entries.append(pending)
                    else:
                        existing.folder_config = folder_cfg
                        elapsed = now - existing.last_changed_at
                        if ignore_debounce or elapsed >= folder_cfg.debounce_seconds:
                            ready_entries.append(existing)

            # Drop entries that vanished from disk before becoming ready
            for key in list(self._pending.keys()):
                if key not in seen_keys:
                    self._pending.pop(key, None)
            for key in list(self._processed_signatures.keys()):
                if key not in seen_keys:
                    self._processed_signatures.pop(key, None)

            if ready_entries:
                if db is not None:
                    await self._import_ready_entries(db, ready_entries, summary)
                else:
                    async with SessionLocal() as session:
                        await self._import_ready_entries(session, ready_entries, summary)

            self._last_scan_at = datetime.now(timezone.utc).isoformat()
            self._last_summary = summary
            self._last_error = summary.errors[0] if summary.errors else None
            return summary

    async def _import_ready_entries(
        self,
        db: AsyncSession,
        entries: list[_PendingEntry],
        summary: WatcherScanSummary,
    ) -> None:
        task_id = await tasks.create_task(
            db, status=TaskStatus.PROCESSING, prefix="watcher"
        )
        total = len(entries)
        await tasks.update_task(
            db, task_id, status=TaskStatus.PROCESSING, progress=0, total=total
        )

        template_setting = await get_setting(db, "parsing_template")
        parsing_regex = (
            compile_parsing_regex(template_setting.value)
            if template_setting and template_setting.value
            else None
        )

        h_label, v_label = await get_aspect_ratio_labels(db)
        h_ratio = parse_ratio(h_label, 16.0 / 9.0)
        v_ratio = parse_ratio(v_label, 9.0 / 16.0)
        face_cfg = await load_face_detection_config(db)

        ai_config_cache: Optional[dict] = None
        seen_batch_phashes: set[str] = set()

        try:
            for idx, entry in enumerate(entries):
                if tasks.is_task_cancelled(task_id):
                    logger.info("Watcher import task cancelled", task_id=task_id)
                    return

                norm_key = str(normalize_fs_path(entry.path))
                folder_cfg = entry.folder_config
                inbox_root = Path(folder_cfg.path).expanduser().resolve()

                ai_config: dict = {"enabled": False, "tagger": None, "rollup_threshold": 0.3}
                if folder_cfg.auto_tag:
                    if ai_config_cache is None:
                        ai_config_cache = await get_ai_tagging_config(db)
                    ai_config = ai_config_cache

                try:
                    entry_imported, entry_dups, entry_invalid = await self._import_single_entry(
                        db=db,
                        entry=entry,
                        inbox_root=inbox_root,
                        parsing_regex=parsing_regex,
                        h_ratio=h_ratio,
                        v_ratio=v_ratio,
                        h_label=h_label,
                        v_label=v_label,
                        face_cfg=face_cfg,
                        ai_config=ai_config,
                        skip_duplicates=self._config.watcher_skip_duplicates,
                        seen_batch_phashes=seen_batch_phashes,
                    )
                    summary.imported_count += entry_imported
                    summary.skipped_duplicates += entry_dups
                    summary.skipped_invalid += entry_invalid
                    # Remember handled signature so delete_source=False entries aren't re-imported every tick
                    self._processed_signatures[norm_key] = entry.signature
                    self._pending.pop(norm_key, None)
                except Exception as exc:
                    await db.rollback()
                    summary.error_count += 1
                    summary.errors.append(f"{Path(entry.path).name}: {exc}")
                    logger.error(
                        "Failed to import watched entry",
                        path=safe_log_val(entry.path),
                        error=str(exc),
                    )
                    self._pending.pop(norm_key, None)

                await tasks.update_task(
                    db, task_id, progress=idx + 1, total=total
                )

            final_status = TaskStatus.COMPLETED if summary.error_count == 0 else TaskStatus.ERROR
            await tasks.update_task(
                db,
                task_id,
                status=final_status,
                progress=total,
                total=total,
                error_message=_build_task_summary_message(summary),
            )
        except asyncio.CancelledError:
            await tasks.update_task(
                db,
                task_id,
                status=TaskStatus.CANCELLED,
                error_message="Watcher import cancelled",
            )
            raise
        except Exception as exc:
            await tasks.update_task(
                db,
                task_id,
                status=TaskStatus.ERROR,
                error_message=str(exc),
            )
            raise

    async def _import_single_entry(
        self,
        db: AsyncSession,
        entry: _PendingEntry,
        inbox_root: Path,
        parsing_regex: Optional[re.Pattern],
        h_ratio: float,
        v_ratio: float,
        h_label: str,
        v_label: str,
        face_cfg: object,
        ai_config: dict,
        skip_duplicates: bool,
        seen_batch_phashes: set[str],
    ) -> tuple[int, int, int]:
        """Import a single watched entry (directory or loose image file).

        Returns:
            (imported_count, skipped_duplicates, skipped_invalid)
        """
        folder_cfg = entry.folder_config
        vault_root, target_lp_id = await resolve_vault_root(
            db, folder_cfg.target_library_path_id
        )

        entry_path = Path(entry.path)
        if not entry_path.exists():
            return 0, 0, 0

        if entry.is_dir:
            image_paths = collect_image_paths(str(entry_path), recursive=True)
            image_paths = [
                p for p in image_paths if not _is_ignored_filename(Path(p).name)
            ]
            if not image_paths:
                return 0, 0, 1

            parsed = await parse_and_validate_candidates(
                db,
                [{"path": str(entry_path), "name": entry_path.name}],
                parsing_regex,
            )
            creator_name = parsed[0].creator_name if parsed else "Unknown"
            set_title = parsed[0].set_title if parsed else entry_path.name
            if not set_title or set_title == "Unknown":
                set_title = entry_path.name
        else:
            image_paths = [str(entry_path)]
            creator_name = "Unknown"
            set_title = "Imports"
            stem = entry_path.stem
            parts = DASH_SPLIT_PATTERN.split(stem, maxsplit=1)
            if len(parts) <= 1:
                parts = FALLBACK_DASH_SPLIT_PATTERN.split(stem, maxsplit=1)
            if len(parts) > 1 and parts[0].strip() and parts[1].strip():
                creator_name = parts[0].strip()
                set_title = parts[1].strip()

        db_set, db_creators = await self._get_or_create_target_set(
            db, creator_name, set_title, vault_root, target_lp_id
        )
        dest_dir = Path(db_set.local_path)
        dest_dir.mkdir(parents=True, exist_ok=True)

        imported = 0
        skipped_dups = 0
        skipped_invalid = 0
        new_images: list[ImageModel] = []
        detected_characters: set[str] = set()
        processed_sources: list[Path] = []

        for img_path_str in image_paths:
            src_p = Path(img_path_str)
            if not src_p.exists() or not src_p.is_file():
                continue

            if skip_duplicates:
                src_phash = await asyncio.to_thread(calculate_phash, src_p)
                if not src_phash:
                    skipped_invalid += 1
                    continue
                if await self._is_duplicate_phash(db, src_phash, seen_batch_phashes):
                    skipped_dups += 1
                    processed_sources.append(src_p)
                    continue

            base_out = dest_dir / src_p.name
            ok, final_p_str = await asyncio.to_thread(
                process_image,
                img_path_str,
                str(base_out),
                auto_orient=True,
                sort_output=False,
                horz_ar=h_ratio,
                vert_ar=v_ratio,
                horz_label=h_label,
                vert_label=v_label,
                use_face_detection=getattr(face_cfg, "enabled", False),
                face_detection_mode=getattr(face_cfg, "mode", "both"),
            )

            if not ok or not final_p_str:
                skipped_invalid += 1
                continue

            final_p = Path(final_p_str)
            final_phash = await asyncio.to_thread(calculate_phash, final_p)
            if skip_duplicates and final_phash:
                if await self._is_duplicate_phash(db, final_phash, seen_batch_phashes):
                    final_p.unlink(missing_ok=True)
                    skipped_dups += 1
                    processed_sources.append(src_p)
                    continue

            img_data = await asyncio.to_thread(load_image, final_p_str)
            if img_data is None:
                final_p.unlink(missing_ok=True)
                skipped_invalid += 1
                continue

            h, w = img_data.shape[:2]
            ratio_label = (
                h_label if final_p.name.startswith(f"{h_label}.") else v_label
            )
            fx, fy = await asyncio.to_thread(
                compute_focal_point,
                img_data,
                use_face_detection=getattr(face_cfg, "enabled", False),
                face_detection_mode=getattr(face_cfg, "mode", "both"),
            )
            image_tags, image_chars = await tag_image_file(
                db, ai_config, final_p_str, detected_characters
            )
            dom_color = await asyncio.to_thread(calculate_dominant_color, final_p)

            db_img = ImageModel(
                filename=final_p.name,
                local_path=str(final_p.resolve()),
                width=w,
                height=h,
                file_size=final_p.stat().st_size,
                aspect_ratio=float(w) / float(h) if h != 0 else 0.0,
                aspect_ratio_label=ratio_label,
                phash=final_phash,
                dominant_color=dom_color,
                dominant_color_bucket=get_color_bucket(dom_color),
                rating=ImageRating.QUESTIONABLE,
                focal_point_x=fx,
                focal_point_y=fy,
                tags=image_tags,
                characters=image_chars,
            )
            db_set.images.append(db_img)
            new_images.append(db_img)
            if final_phash:
                seen_batch_phashes.add(final_phash)
            imported += 1
            processed_sources.append(src_p)

        if new_images:
            await apply_set_tag_rollups(
                db,
                db_set,
                new_images,
                detected_characters,
                ai_config.get("rollup_threshold", 0.3),
            )
            db.add(db_set)
            await db.commit()

        if folder_cfg.delete_source and (imported > 0 or skipped_dups > 0):
            await self._safely_delete_sources(
                entry_path=entry_path,
                is_dir=entry.is_dir,
                inbox_root=inbox_root,
                processed_sources=processed_sources,
            )

        return imported, skipped_dups, skipped_invalid

    async def _is_duplicate_phash(
        self,
        db: AsyncSession,
        phash: str,
        seen_batch_phashes: set[str],
    ) -> bool:
        if phash in seen_batch_phashes:
            return True
        stmt = select(ImageModel.id).where(ImageModel.phash == phash).limit(1)
        result = await db.execute(stmt)
        return result.scalar_one_or_none() is not None

    async def _get_or_create_target_set(
        self,
        db: AsyncSession,
        creator_name: str,
        set_title: str,
        vault_root: Path,
        target_lp_id: Optional[int],
    ) -> tuple[SetModel, list]:
        db_creators = []
        if creator_name and creator_name != "Unknown":
            raw_names = re.split(r"\s*[\&＆,/+]\s*", creator_name)
            names = [n.strip() for n in raw_names if n.strip()]
            for name in names:
                c = await get_creator_by_name_or_alias(db, name)
                if not c:
                    c = await create_creator(db, CreatorCreate(canonical_name=name))
                db_creators.append(c)

        if db_creators:
            creator_ids = [c.id for c in db_creators]
            existing = await get_set_by_title_and_creators(
                db, set_title, creator_ids, load_relations=True
            )
            if existing:
                return existing, db_creators
            joined = " & ".join(c.canonical_name for c in db_creators)
            folder_name = sanitize_filename(f"{joined} - {set_title}")
        else:
            stmt = (
                select(SetModel)
                .where(SetModel.title == set_title)
                .options(
                    selectinload(SetModel.creators),
                    selectinload(SetModel.images),
                    selectinload(SetModel.tags),
                    selectinload(SetModel.characters),
                )
            )
            existing = (await db.execute(stmt)).scalars().first()
            if existing:
                return existing, []
            folder_name = sanitize_filename(set_title)

        dest_dir = vault_root / folder_name
        db_set = SetModel(
            title=set_title,
            local_path=os.path.normpath(str(dest_dir.resolve())),
            library_path_id=target_lp_id,
        )
        db_set.creators = db_creators
        db_set.images = []
        db_set.tags = []
        db_set.characters = []
        return db_set, db_creators

    async def _safely_delete_sources(
        self,
        entry_path: Path,
        is_dir: bool,
        inbox_root: Path,
        processed_sources: list[Path],
    ) -> None:
        """Delete imported/duplicate source files and empty subfolders, never deleting inbox_root."""
        norm_inbox = normalize_fs_path(inbox_root)
        for src_p in processed_sources:
            if normalize_fs_path(src_p) == norm_inbox:
                continue
            deleted, err = await retry_delete(src_p, False)
            if not deleted:
                logger.error(
                    "Failed to delete watched source file",
                    path=safe_log_val(str(src_p)),
                    error=err,
                )

        if is_dir and normalize_fs_path(entry_path) != norm_inbox:
            try:
                await delete_dir_if_empty_async(entry_path)
            except Exception as exc:
                logger.warning(
                    "Failed to remove empty watched subfolder",
                    path=safe_log_val(str(entry_path)),
                    error=str(exc),
                )


folder_watcher_service = FolderWatcherService()
