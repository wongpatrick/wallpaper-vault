"""
Application configuration management using Pydantic settings.
"""
import json
from pathlib import Path
from typing import Any
from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_ROOT = Path(__file__).resolve().parent.parent.parent


class Settings(BaseSettings):
    PROJECT_NAME: str = "Wallpaper Vault API"
    VERSION: str = "0.1.0"

    VAULT_DIR: str | None = None
    VAULT_NAME: str | None = None
    DATABASE_URL: str = "sqlite+aiosqlite:///../db/wallpapers.db"
    API_KEY: str = ""
    CORS_ORIGINS: list[str] | str = ["*"]
    DEMO_MODE: bool = False

    def model_post_init(self, __context: Any) -> None:
        if self.VAULT_DIR and self.VAULT_DIR.strip():
            vault_root = Path(self.VAULT_DIR.strip()).resolve()
            db_path = vault_root / ".wallpaper-vault" / "vault.db"
            self.DATABASE_URL = f"sqlite+aiosqlite:///{db_path.as_posix()}"

    @property
    def vault_root(self) -> Path | None:
        if self.VAULT_DIR and self.VAULT_DIR.strip():
            return Path(self.VAULT_DIR.strip()).resolve()
        return None

    @property
    def data_dir(self) -> Path:
        if self.vault_root is not None:
            return self.vault_root / ".wallpaper-vault"
        return _BACKEND_ROOT / "db"

    @property
    def thumbs_dir(self) -> Path:
        if self.vault_root is not None:
            return self.data_dir / "thumbs"
        return _BACKEND_ROOT / "db" / "thumbs"

    @property
    def temp_imports_dir(self) -> Path:
        if self.vault_root is not None:
            return self.data_dir / "temp_imports"
        return _BACKEND_ROOT / "temp_imports"

    @property
    def logs_dir(self) -> Path:
        if self.vault_root is not None:
            return self.data_dir / "logs"
        return _BACKEND_ROOT / "logs"

    @property
    def lock_file_path(self) -> Path:
        return self.data_dir / "vault.lock"

    @field_validator("CORS_ORIGINS", mode="before")
    @classmethod
    def parse_cors_origins(cls, v: Any) -> list[str]:
        if isinstance(v, str):
            v_trimmed = v.strip()
            if v_trimmed.startswith("[") and v_trimmed.endswith("]"):
                try:
                    parsed = json.loads(v_trimmed)
                    if isinstance(parsed, list):
                        return [str(item).strip() for item in parsed if str(item).strip()]
                except json.JSONDecodeError:
                    v_trimmed = v_trimmed[1:-1].strip()
            return [item.strip() for item in v_trimmed.split(",") if item.strip()]
        elif isinstance(v, list):
            return [str(item).strip() for item in v if str(item).strip()]
        return ["*"]

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=True,
    )


settings = Settings()
