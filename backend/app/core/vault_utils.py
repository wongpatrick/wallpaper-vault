"""
Vault root resolution utilities.
Consolidates resolving the active vault/library storage path and finding all vault roots.
"""

from pathlib import Path
from typing import Optional
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.crud.settings import get_setting
from app.models.library_path import LibraryPath
from app.core.config import settings
from app.core.exceptions import FileSystemError


def to_storage_path(abs_path: str) -> str:
    """Convert a filesystem path into its stored representation.

    When VAULT_DIR is active and the path is inside the vault root, stores it
    as a relative POSIX path ('.' for the vault root itself) so the vault
    survives drive-letter changes and relocation. Otherwise stores a normalized
    forward-slash path as-is.
    """
    cleaned = abs_path.strip()
    if not cleaned:
        return cleaned

    vault_root = settings.vault_root
    if vault_root is None:
        return cleaned.replace("\\", "/")

    # Treat explicit '.' as vault root directly
    if cleaned == ".":
        return "."

    candidate = Path(cleaned)
    if not candidate.is_absolute():
        candidate = vault_root / candidate
    try:
        resolved = candidate.resolve()
        rel = resolved.relative_to(vault_root)
        posix = rel.as_posix()
        return "." if posix in ("", ".") else posix
    except ValueError:
        return resolved.as_posix()


def resolve_storage_path(stored: str) -> Path:
    """Resolve a stored library path to an absolute Path on disk.

    Relative paths are resolved against VAULT_DIR when active. Absolute paths
    and main-vault (non-VAULT_DIR) paths are returned unchanged.
    """
    cleaned = stored.strip()
    p = Path(cleaned)
    if p.is_absolute():
        return p
    vault_root = settings.vault_root
    if vault_root is not None:
        if cleaned in (".", ""):
            return vault_root
        return (vault_root / p).resolve()
    return p


async def resolve_vault_root(
    db: AsyncSession,
    library_path_id: Optional[int] = None,
) -> tuple[Path, Optional[int]]:
    """Resolve the active library storage root directory.

    Priority:
    1. Explicit library_path_id (if provided and valid)
    2. Default LibraryPath in database
    3. base_library_path setting in settings table

    Returns:
        tuple[Path, Optional[int]]: (vault_root_path, resolved_library_path_id)

    Raises:
        FileSystemError: If no library storage path is configured.
    """
    from app.crud import library_path as crud_lp

    target_lp = None
    if library_path_id is not None:
        target_lp = await crud_lp.get_library_path(db, int(library_path_id))

    if not target_lp:
        target_lp = await crud_lp.get_default_library_path(db)

    vault_path_str: Optional[str] = None
    resolved_id: Optional[int] = None

    if target_lp and target_lp.path:
        vault_path_str = target_lp.path
        resolved_id = target_lp.id
    else:
        vault_setting = await get_setting(db, "base_library_path")
        if vault_setting and vault_setting.value:
            vault_path_str = vault_setting.value

    if not vault_path_str or not vault_path_str.strip():
        raise FileSystemError("No library storage path configured")

    return resolve_storage_path(vault_path_str), resolved_id


async def resolve_all_vault_roots(
    db: AsyncSession,
    input_roots: Optional[str | list[str]] = None,
) -> list[Path]:
    """Resolve all configured vault roots (for auditing, scanning, etc.).

    Priority:
    1. Explicit input roots if provided.
    2. All registered paths in LibraryPath table.
    3. Fallback to base_library_path setting if no LibraryPath exists.
    """
    vault_roots: list[Path] = []
    if isinstance(input_roots, list):
        for p in input_roots:
            if p and str(p).strip():
                vault_roots.append(Path(str(p).strip()))
    elif isinstance(input_roots, str) and input_roots.strip():
        vault_roots.append(Path(input_roots.strip()))

    if not vault_roots:
        lp_res = await db.execute(select(LibraryPath.path))
        for row in lp_res.scalars().all():
            if row and row.strip():
                vault_roots.append(resolve_storage_path(row))

    if not vault_roots:
        base_setting = await get_setting(db, "base_library_path")
        if base_setting and base_setting.value and base_setting.value.strip():
            vault_roots.append(resolve_storage_path(base_setting.value))

    return vault_roots
