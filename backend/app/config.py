from __future__ import annotations

import os
import secrets
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parents[2]
_ENV_PATH = PROJECT_ROOT / ".env"
if _ENV_PATH.exists():
    load_dotenv(_ENV_PATH, override=False)


def _parse_bool(value: str, default: bool = False) -> bool:
    v = value.strip().lower()
    if v in {"1", "true", "yes", "on"}:
        return True
    if v in {"0", "false", "no", "off"}:
        return False
    return default


def _load_or_create_secret(data_dir: Path, env_secret: str) -> str:
    if env_secret:
        return env_secret
    data_dir.mkdir(parents=True, exist_ok=True)
    secret_file = data_dir / ".secret"
    if secret_file.exists():
        stored = secret_file.read_text(encoding="utf-8").strip()
        if len(stored) >= 32:
            return stored
    generated = secrets.token_hex(32)
    secret_file.write_text(generated, encoding="utf-8")
    try:
        os.chmod(secret_file, 0o600)
    except OSError:
        pass
    return generated


@dataclass(frozen=True)
class Settings:
    default_private_pin: str
    secret_key: str
    data_dir: Path
    db_path: Path
    uploads_dir: Path
    frontend_dist_dir: Path
    max_storage_gb: float
    retention_days: int
    eviction_high_watermark: float
    eviction_low_watermark: float
    eviction_interval_seconds: int
    max_upload_mb: int
    host: str
    port: int
    cookie_secure: str  # "auto" | "true" | "false"
    trust_proxy_headers: bool
    rate_limit_max_attempts: int
    rate_limit_window_seconds: int

    @property
    def max_storage_bytes(self) -> int:
        return int(self.max_storage_gb * (1024**3))

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * (1024**2) if self.max_upload_mb > 0 else 0


def _resolve_db_path(data_dir: Path) -> Path:
    db_path = data_dir / "drop.db"
    legacy_path = data_dir / "drophub.db"
    if legacy_path.exists() and not db_path.exists():
        # Preserve existing database and WAL sidecar files when renaming from legacy drophub.db
        for suffix in ("", "-wal", "-shm"):
            src = data_dir / f"drophub.db{suffix}"
            dst = data_dir / f"drop.db{suffix}"
            if src.exists() and not dst.exists():
                src.rename(dst)
    return db_path


def load_settings() -> Settings:
    raw_data_dir = os.getenv("DATA_DIR", str(PROJECT_ROOT / "data"))
    data_dir = Path(raw_data_dir)
    if not data_dir.is_absolute():
        data_dir = (PROJECT_ROOT / data_dir).resolve()

    uploads_dir = data_dir / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)

    raw_dist = os.getenv("FRONTEND_DIST_DIR", str(PROJECT_ROOT / "frontend" / "dist"))
    frontend_dist_dir = Path(raw_dist)
    if not frontend_dist_dir.is_absolute():
        frontend_dist_dir = (PROJECT_ROOT / frontend_dist_dir).resolve()

    # Fallback order for initial Private channel seed PIN: DEFAULT_PRIVATE_PIN -> APP_PIN -> "1234"
    default_private_pin = (
        os.getenv("DEFAULT_PRIVATE_PIN", "").strip()
        or os.getenv("APP_PIN", "").strip()
        or "1234"
    )
    env_secret = (os.getenv("SESSION_SECRET") or os.getenv("SECRET_KEY") or "").strip()
    secret_key = _load_or_create_secret(data_dir, env_secret)

    cookie_secure = os.getenv("COOKIE_SECURE", "auto").strip().lower()
    if cookie_secure not in {"auto", "true", "false"}:
        cookie_secure = "auto"

    return Settings(
        default_private_pin=default_private_pin,
        secret_key=secret_key,
        data_dir=data_dir,
        db_path=_resolve_db_path(data_dir),
        uploads_dir=uploads_dir,
        frontend_dist_dir=frontend_dist_dir,
        max_storage_gb=max(0.000001, float(os.getenv("MAX_STORAGE_GB", "16"))),
        retention_days=max(0, int(os.getenv("RETENTION_DAYS", "7"))),
        eviction_high_watermark=float(os.getenv("EVICTION_HIGH_WATERMARK", "0.80")),
        eviction_low_watermark=float(os.getenv("EVICTION_LOW_WATERMARK", "0.70")),
        eviction_interval_seconds=max(10, int(os.getenv("EVICTION_INTERVAL_SECONDS", "900"))),
        max_upload_mb=max(0, int(os.getenv("MAX_UPLOAD_MB", "0"))),
        host=os.getenv("HOST", "0.0.0.0"),
        port=int(os.getenv("PORT", "8000")),
        cookie_secure=cookie_secure,
        trust_proxy_headers=_parse_bool(os.getenv("TRUST_PROXY_HEADERS", "true"), True),
        rate_limit_max_attempts=int(os.getenv("RATE_LIMIT_MAX_ATTEMPTS", "10")),
        rate_limit_window_seconds=int(os.getenv("RATE_LIMIT_WINDOW_SECONDS", "60")),
    )
