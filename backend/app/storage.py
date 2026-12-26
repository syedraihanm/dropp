from __future__ import annotations

import asyncio
import logging
import shutil
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .config import Settings
from .db import Database
from .ws import ConnectionManager

logger = logging.getLogger("drop.storage")


def safe_resolve_upload(uploads_dir: Path, relative_path: str) -> Path | None:
    """Resolve a stored upload path and ensure it stays strictly inside uploads_dir."""
    if not relative_path or relative_path.startswith("/") or ".." in Path(relative_path).parts:
        return None
    base = uploads_dir.resolve()
    candidate = (base / relative_path).resolve()
    try:
        candidate.relative_to(base)
    except ValueError:
        return None
    return candidate


def _parse_iso_utc(value: str) -> datetime:
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class StorageManager:
    def __init__(self, settings: Settings, db: Database, ws_manager: ConnectionManager) -> None:
        self.settings = settings
        self.db = db
        self.ws_manager = ws_manager
        self._eviction_lock = asyncio.Lock()

    def _compute_disk_usage_bytes(self) -> int:
        uploads_dir = self.settings.uploads_dir
        if not uploads_dir.exists():
            return 0
        total = 0
        for entry in uploads_dir.rglob("*"):
            try:
                if entry.is_file() and not entry.name.startswith(".tmp-"):
                    total += entry.stat().st_size
            except OSError:
                continue
        return total

    def cleanup_stale_temp_files(self, max_age_seconds: int = 3600) -> int:
        uploads_dir = self.settings.uploads_dir
        if not uploads_dir.exists():
            return 0
        cutoff = time.time() - max_age_seconds
        removed = 0
        for entry in uploads_dir.iterdir():
            if not entry.name.startswith(".tmp-"):
                continue
            try:
                if entry.is_file() and entry.stat().st_mtime < cutoff:
                    entry.unlink(missing_ok=True)
                    removed += 1
            except OSError:
                continue
        return removed

    def delete_file(self, relative_path: str | None) -> int:
        if not relative_path:
            return 0
        target = safe_resolve_upload(self.settings.uploads_dir, relative_path)
        if target is None or not target.exists():
            return 0
        try:
            size = target.stat().st_size
            target.unlink(missing_ok=True)
            return size
        except OSError:
            logger.warning("Failed to delete upload file: %s", target, exc_info=True)
            return 0

    async def get_stats(self) -> dict[str, Any]:
        agg = await self.db.get_storage_aggregates()
        disk_bytes = await asyncio.to_thread(self._compute_disk_usage_bytes)
        used_bytes = max(disk_bytes, agg["total_bytes"])
        max_bytes = self.settings.max_storage_bytes
        percent = round((used_bytes / max_bytes) * 100, 2) if max_bytes > 0 else 0.0
        try:
            fs = shutil.disk_usage(self.settings.uploads_dir)
            fs_free_bytes = int(fs.free)
            fs_total_bytes = int(fs.total)
        except OSError:
            fs_free_bytes = 0
            fs_total_bytes = 0
        return {
            "used_bytes": used_bytes,
            "max_bytes": max_bytes,
            "max_storage_gb": self.settings.max_storage_gb,
            "pinned_bytes": agg["pinned_bytes"],
            "unpinned_bytes": agg["unpinned_bytes"],
            "percent": percent,
            "high_watermark": self.settings.eviction_high_watermark,
            "low_watermark": self.settings.eviction_low_watermark,
            "retention_days": self.settings.retention_days,
            "item_count": agg["item_count"],
            "file_count": agg["file_count"],
            "fs_free_bytes": fs_free_bytes,
            "fs_total_bytes": fs_total_bytes,
        }

    async def run_eviction(self) -> dict[str, Any]:
        """Evict expired unpinned files (> RETENTION_DAYS) and enforce 80% -> 70% global cap."""
        async with self._eviction_lock:
            await asyncio.to_thread(self.cleanup_stale_temp_files)

            deleted_ids: list[str] = []
            deleted_by_channel: dict[str, list[str]] = {}
            reclaimed_bytes = 0
            now = datetime.now(timezone.utc)
            retention_cutoff = (
                now - timedelta(days=self.settings.retention_days)
                if self.settings.retention_days > 0
                else None
            )

            max_bytes = self.settings.max_storage_bytes
            high_bytes = max_bytes * self.settings.eviction_high_watermark
            low_bytes = max_bytes * self.settings.eviction_low_watermark

            candidates = await self.db.get_unpinned_files_oldest_first()
            remaining: list[dict[str, Any]] = []

            # Pass 1: Delete unpinned files older than RETENTION_DAYS across all channels
            for item in candidates:
                should_expire = False
                if retention_cutoff is not None:
                    try:
                        created_dt = _parse_iso_utc(item["created_at"])
                        should_expire = created_dt < retention_cutoff
                    except ValueError:
                        should_expire = False

                if should_expire:
                    removed = await self.db.delete_item(item["id"])
                    if removed is not None:
                        freed = await asyncio.to_thread(self.delete_file, removed.get("file_path"))
                        reclaimed_bytes += freed or int(removed.get("size_bytes") or 0)
                        deleted_ids.append(item["id"])
                        cid = removed.get("channel_id") or "public"
                        deleted_by_channel.setdefault(cid, []).append(item["id"])
                else:
                    remaining.append(item)

            # Pass 2: Enforce global high/low storage watermark on unpinned files only
            disk_bytes = await asyncio.to_thread(self._compute_disk_usage_bytes)
            agg = await self.db.get_storage_aggregates()
            current_used = max(disk_bytes, agg["total_bytes"])

            if current_used > high_bytes:
                for item in remaining:
                    if current_used < low_bytes:
                        break
                    removed = await self.db.delete_item(item["id"])
                    if removed is None:
                        continue
                    freed = await asyncio.to_thread(self.delete_file, removed.get("file_path"))
                    delta = freed or int(removed.get("size_bytes") or 0)
                    current_used = max(0, current_used - delta)
                    reclaimed_bytes += delta
                    deleted_ids.append(item["id"])
                    cid = removed.get("channel_id") or "public"
                    deleted_by_channel.setdefault(cid, []).append(item["id"])

            stats = await self.get_stats()
            if deleted_ids:
                logger.info(
                    "Auto-evicted %d unpinned file(s), reclaimed %d bytes (used=%d/%d)",
                    len(deleted_ids),
                    reclaimed_bytes,
                    stats["used_bytes"],
                    stats["max_bytes"],
                )
                # Scope evicted IDs per channel so locked channel item IDs never leak to other channels
                for cid, ids in deleted_by_channel.items():
                    await self.ws_manager.broadcast(
                        cid,
                        {
                            "type": "items_evicted",
                            "channel_id": cid,
                            "ids": ids,
                            "reclaimed_bytes": reclaimed_bytes,
                            "storage": stats,
                        },
                    )
                await self.ws_manager.broadcast_global(
                    {"type": "storage_updated", "storage": stats}
                )
                await self.ws_manager.broadcast_global({"type": "channels_updated"})
            return {
                "deleted_ids": deleted_ids,
                "reclaimed_bytes": reclaimed_bytes,
                "storage": stats,
            }


async def eviction_loop(storage: StorageManager) -> None:
    interval = storage.settings.eviction_interval_seconds
    while True:
        try:
            await storage.run_eviction()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Error during storage eviction pass")
        try:
            await asyncio.sleep(interval)
        except asyncio.CancelledError:
            raise
