from __future__ import annotations

import asyncio
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aiosqlite

from .auth import hash_pin

DEFAULT_PUBLIC_ID = "public"
DEFAULT_PRIVATE_ID = "private"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def slugify_channel_name(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    slug = slug[:40].strip("-")
    return slug or "channel"


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    pin_hash TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    clipboard_text TEXT NOT NULL DEFAULT '',
    clipboard_updated_at TEXT NOT NULL,
    clipboard_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('text', 'code', 'link', 'image', 'file')),
    title TEXT,
    content TEXT,
    language TEXT,
    url TEXT,
    favicon_url TEXT,
    file_path TEXT,
    original_filename TEXT,
    mime_type TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_created_at ON items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_kind ON items(kind);
CREATE INDEX IF NOT EXISTS idx_items_is_pinned ON items(is_pinned);
"""


def row_to_item(row: aiosqlite.Row) -> dict[str, Any]:
    item = dict(row)
    item["is_pinned"] = bool(item["is_pinned"])
    if item.get("file_path"):
        item["download_url"] = f"/api/files/{item['id']}/download"
        item["preview_url"] = f"/api/files/{item['id']}/download?inline=1"
    else:
        item["download_url"] = None
        item["preview_url"] = None
    return item


def row_to_channel(row: aiosqlite.Row) -> dict[str, Any]:
    ch = dict(row)
    ch["is_default"] = bool(ch["is_default"])
    return ch


class Database:
    def __init__(self, db_path: Path, default_private_pin: str = "1234") -> None:
        self.db_path = db_path
        self.default_private_pin = default_private_pin
        self._conn: aiosqlite.Connection | None = None
        self._write_lock = asyncio.Lock()

    async def connect(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = await aiosqlite.connect(self.db_path)
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA journal_mode = WAL;")
        await conn.execute("PRAGMA synchronous = NORMAL;")
        await conn.execute("PRAGMA busy_timeout = 5000;")
        await conn.execute("PRAGMA foreign_keys = ON;")
        await conn.execute("PRAGMA temp_store = MEMORY;")
        await conn.executescript(SCHEMA_SQL)
        await self._migrate_schema(conn)
        self._conn = conn

    async def _migrate_schema(self, conn: aiosqlite.Connection) -> None:
        """Idempotent startup migration to multi-channel schema while preserving existing data."""
        # 1. Add channel_id column to legacy items table if absent
        cur = await conn.execute("PRAGMA table_info(items)")
        columns = {row["name"] for row in await cur.fetchall()}
        if "channel_id" not in columns:
            await conn.execute("ALTER TABLE items ADD COLUMN channel_id TEXT REFERENCES channels(id)")

        await conn.execute("CREATE INDEX IF NOT EXISTS idx_items_channel_id ON items(channel_id)")

        # 2. Seed default Public & Private channels if table is empty
        now = utc_now_iso()
        count_cur = await conn.execute("SELECT COUNT(*) AS cnt FROM channels")
        count_row = await count_cur.fetchone()
        if int(count_row["cnt"]) == 0:
            await conn.execute(
                """
                INSERT INTO channels (
                    id, name, pin_hash, is_default,
                    clipboard_text, clipboard_updated_at, clipboard_version, created_at
                ) VALUES (?, ?, NULL, 1, '', ?, 0, ?)
                """,
                (DEFAULT_PUBLIC_ID, "Public", now, now),
            )
            await conn.execute(
                """
                INSERT INTO channels (
                    id, name, pin_hash, is_default,
                    clipboard_text, clipboard_updated_at, clipboard_version, created_at
                ) VALUES (?, ?, ?, 0, '', ?, 0, ?)
                """,
                (DEFAULT_PRIVATE_ID, "Private", hash_pin(self.default_private_pin), now, now),
            )

        # Ensure we always have a default channel id
        def_cur = await conn.execute(
            "SELECT id, clipboard_text FROM channels WHERE is_default = 1 ORDER BY created_at ASC LIMIT 1"
        )
        def_row = await def_cur.fetchone()
        if def_row is None:
            fallback_cur = await conn.execute("SELECT id, clipboard_text FROM channels ORDER BY created_at ASC LIMIT 1")
            def_row = await fallback_cur.fetchone()
        default_channel_id = def_row["id"]
        default_clip_text = def_row["clipboard_text"]

        # 3. Assign pre-existing items without a channel to the default Public channel
        await conn.execute(
            "UPDATE items SET channel_id = ? WHERE channel_id IS NULL",
            (default_channel_id,),
        )

        # 4. Migrate legacy global clipboard row (if present and non-empty) into Public once
        tbl_cur = await conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clipboard'"
        )
        if await tbl_cur.fetchone() is not None:
            legacy_cur = await conn.execute(
                "SELECT content, updated_at, version FROM clipboard WHERE id = 1"
            )
            legacy_row = await legacy_cur.fetchone()
            if legacy_row is not None and legacy_row["content"]:
                if not default_clip_text:
                    await conn.execute(
                        """
                        UPDATE channels
                        SET clipboard_text = ?, clipboard_updated_at = ?, clipboard_version = ?
                        WHERE id = ?
                        """,
                        (
                            legacy_row["content"],
                            legacy_row["updated_at"] or now,
                            int(legacy_row["version"] or 1),
                            default_channel_id,
                        ),
                    )
                # Clear legacy clipboard row so a future user-initiated clear stays cleared across restarts
                await conn.execute("UPDATE clipboard SET content = '' WHERE id = 1")

        await conn.commit()

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    @property
    def conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("Database is not connected")
        return self._conn

    # ── Channels ──────────────────────────────────────────────────────────────

    async def get_default_channel(self) -> dict[str, Any]:
        cur = await self.conn.execute(
            "SELECT * FROM channels WHERE is_default = 1 ORDER BY created_at ASC LIMIT 1"
        )
        row = await cur.fetchone()
        if row is None:
            cur = await self.conn.execute("SELECT * FROM channels ORDER BY created_at ASC LIMIT 1")
            row = await cur.fetchone()
        assert row is not None, "No channels exist in database"
        return row_to_channel(row)

    async def list_channels(self) -> list[dict[str, Any]]:
        cur = await self.conn.execute(
            "SELECT * FROM channels ORDER BY is_default DESC, created_at ASC"
        )
        rows = await cur.fetchall()
        return [row_to_channel(r) for r in rows]

    async def get_channel(self, channel_id: str) -> dict[str, Any] | None:
        cur = await self.conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,))
        row = await cur.fetchone()
        return row_to_channel(row) if row else None

    async def get_channel_by_name(self, name: str) -> dict[str, Any] | None:
        cur = await self.conn.execute("SELECT * FROM channels WHERE name = ? COLLATE NOCASE", (name,))
        row = await cur.fetchone()
        return row_to_channel(row) if row else None

    async def get_channel_item_counts(self) -> dict[str, int]:
        cur = await self.conn.execute(
            "SELECT channel_id, COUNT(*) AS cnt FROM items GROUP BY channel_id"
        )
        rows = await cur.fetchall()
        return {row["channel_id"]: int(row["cnt"]) for row in rows if row["channel_id"]}

    async def _generate_unique_channel_id(self, name: str) -> str:
        base = slugify_channel_name(name)
        candidate = base
        counter = 2
        while True:
            cur = await self.conn.execute("SELECT 1 FROM channels WHERE id = ?", (candidate,))
            if await cur.fetchone() is None:
                return candidate
            candidate = f"{base}-{counter}"
            counter += 1

    async def create_channel(
        self,
        *,
        name: str,
        pin_hash: str | None = None,
    ) -> dict[str, Any]:
        now = utc_now_iso()
        async with self._write_lock:
            channel_id = await self._generate_unique_channel_id(name)
            await self.conn.execute(
                """
                INSERT INTO channels (
                    id, name, pin_hash, is_default,
                    clipboard_text, clipboard_updated_at, clipboard_version, created_at
                ) VALUES (?, ?, ?, 0, '', ?, 0, ?)
                """,
                (channel_id, name, pin_hash, now, now),
            )
            await self.conn.commit()
        ch = await self.get_channel(channel_id)
        assert ch is not None
        return ch

    async def update_channel(
        self,
        channel_id: str,
        *,
        updates: dict[str, Any],
    ) -> dict[str, Any] | None:
        allowed = {"name", "pin_hash"}
        filtered = {k: v for k, v in updates.items() if k in allowed}
        if not filtered:
            return await self.get_channel(channel_id)
        set_sql = ", ".join(f"{col} = ?" for col in filtered.keys())
        values = [*filtered.values(), channel_id]
        async with self._write_lock:
            cur = await self.conn.execute(f"UPDATE channels SET {set_sql} WHERE id = ?", values)
            await self.conn.commit()
            if cur.rowcount == 0:
                return None
        return await self.get_channel(channel_id)

    async def delete_channel(self, channel_id: str) -> tuple[dict[str, Any], list[str]] | None:
        async with self._write_lock:
            ch_cur = await self.conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,))
            ch_row = await ch_cur.fetchone()
            if ch_row is None:
                return None
            files_cur = await self.conn.execute(
                "SELECT file_path FROM items WHERE channel_id = ? AND file_path IS NOT NULL",
                (channel_id,),
            )
            file_paths = [r["file_path"] for r in await files_cur.fetchall() if r["file_path"]]
            await self.conn.execute("DELETE FROM items WHERE channel_id = ?", (channel_id,))
            await self.conn.execute("DELETE FROM channels WHERE id = ?", (channel_id,))
            await self.conn.commit()
            return row_to_channel(ch_row), file_paths

    # ── Per-Channel Clipboard ─────────────────────────────────────────────────

    async def get_channel_clipboard(self, channel_id: str) -> dict[str, Any]:
        cur = await self.conn.execute(
            "SELECT clipboard_text, clipboard_updated_at, clipboard_version FROM channels WHERE id = ?",
            (channel_id,),
        )
        row = await cur.fetchone()
        if row is None:
            return {"channel_id": channel_id, "content": "", "updated_at": utc_now_iso(), "version": 0}
        return {
            "channel_id": channel_id,
            "content": row["clipboard_text"],
            "updated_at": row["clipboard_updated_at"],
            "version": int(row["clipboard_version"]),
        }

    async def set_channel_clipboard(self, channel_id: str, content: str) -> dict[str, Any]:
        now = utc_now_iso()
        async with self._write_lock:
            await self.conn.execute(
                """
                UPDATE channels
                SET clipboard_text = ?, clipboard_updated_at = ?, clipboard_version = clipboard_version + 1
                WHERE id = ?
                """,
                (content, now, channel_id),
            )
            await self.conn.commit()
        return await self.get_channel_clipboard(channel_id)

    # ── Items ─────────────────────────────────────────────────────────────────

    async def create_item(
        self,
        *,
        channel_id: str | None = None,
        kind: str,
        title: str | None = None,
        content: str | None = None,
        language: str | None = None,
        url: str | None = None,
        favicon_url: str | None = None,
        file_path: str | None = None,
        original_filename: str | None = None,
        mime_type: str | None = None,
        size_bytes: int = 0,
        sha256: str | None = None,
        is_pinned: bool = False,
        item_id: str | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        rid = item_id or uuid.uuid4().hex
        now = created_at or utc_now_iso()
        target_channel = channel_id or (await self.get_default_channel())["id"]
        async with self._write_lock:
            await self.conn.execute(
                """
                INSERT INTO items (
                    id, channel_id, kind, title, content, language, url, favicon_url,
                    file_path, original_filename, mime_type, size_bytes,
                    sha256, is_pinned, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rid,
                    target_channel,
                    kind,
                    title,
                    content,
                    language,
                    url,
                    favicon_url,
                    file_path,
                    original_filename,
                    mime_type,
                    int(size_bytes),
                    sha256,
                    1 if is_pinned else 0,
                    now,
                    now,
                ),
            )
            await self.conn.commit()
        cursor = await self.conn.execute("SELECT * FROM items WHERE id = ?", (rid,))
        row = await cursor.fetchone()
        assert row is not None
        return row_to_item(row)

    async def get_item(self, item_id: str) -> dict[str, Any] | None:
        cursor = await self.conn.execute("SELECT * FROM items WHERE id = ?", (item_id,))
        row = await cursor.fetchone()
        return row_to_item(row) if row else None

    async def list_items(
        self,
        *,
        channel_id: str,
        kind: str = "all",
        query: str = "",
        limit: int = 50,
        offset: int = 0,
        after: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        clauses: list[str] = ["channel_id = ?"]
        params: list[Any] = [channel_id]

        k = kind.strip().lower()
        if k in {"text_code", "text-code", "textcode"}:
            clauses.append("kind IN ('text', 'code')")
        elif k in {"images", "image"}:
            clauses.append("kind = 'image'")
        elif k in {"files", "file"}:
            clauses.append("kind = 'file'")
        elif k in {"links", "link"}:
            clauses.append("kind = 'link'")
        elif k == "pinned":
            clauses.append("is_pinned = 1")
        elif k in {"text", "code"}:
            clauses.append("kind = ?")
            params.append(k)

        q = query.strip()
        if q:
            like = f"%{_escape_like(q)}%"
            clauses.append(
                "(COALESCE(title, '') LIKE ? ESCAPE '\\' "
                "OR COALESCE(content, '') LIKE ? ESCAPE '\\' "
                "OR COALESCE(original_filename, '') LIKE ? ESCAPE '\\' "
                "OR COALESCE(url, '') LIKE ? ESCAPE '\\' "
                "OR COALESCE(language, '') LIKE ? ESCAPE '\\')"
            )
            params.extend([like, like, like, like, like])

        if after:
            clauses.append("updated_at > ?")
            params.append(after)

        where = f"WHERE {' AND '.join(clauses)}"

        count_cursor = await self.conn.execute(f"SELECT COUNT(*) AS cnt FROM items {where}", params)
        count_row = await count_cursor.fetchone()
        total = int(count_row["cnt"]) if count_row else 0

        data_cursor = await self.conn.execute(
            f"SELECT * FROM items {where} ORDER BY created_at DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        )
        rows = await data_cursor.fetchall()
        return [row_to_item(r) for r in rows], total

    async def update_item(
        self,
        item_id: str,
        *,
        updates: dict[str, Any],
    ) -> dict[str, Any] | None:
        allowed = {"title", "content", "language", "favicon_url", "is_pinned"}
        filtered = {k: v for k, v in updates.items() if k in allowed}
        if not filtered:
            return await self.get_item(item_id)

        if "is_pinned" in filtered:
            filtered["is_pinned"] = 1 if filtered["is_pinned"] else 0

        filtered["updated_at"] = utc_now_iso()
        set_sql = ", ".join(f"{col} = ?" for col in filtered.keys())
        values = [*filtered.values(), item_id]

        async with self._write_lock:
            cursor = await self.conn.execute(f"UPDATE items SET {set_sql} WHERE id = ?", values)
            await self.conn.commit()
            if cursor.rowcount == 0:
                return None
        return await self.get_item(item_id)

    async def delete_item(self, item_id: str) -> dict[str, Any] | None:
        async with self._write_lock:
            cursor = await self.conn.execute("SELECT * FROM items WHERE id = ?", (item_id,))
            row = await cursor.fetchone()
            if not row:
                return None
            await self.conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
            await self.conn.commit()
            return row_to_item(row)

    async def get_unpinned_files_oldest_first(self) -> list[dict[str, Any]]:
        cursor = await self.conn.execute(
            """
            SELECT * FROM items
            WHERE is_pinned = 0 AND file_path IS NOT NULL
            ORDER BY created_at ASC
            """
        )
        rows = await cursor.fetchall()
        return [row_to_item(r) for r in rows]

    async def get_storage_aggregates(self) -> dict[str, int]:
        cursor = await self.conn.execute(
            """
            SELECT
                COUNT(*) AS item_count,
                SUM(CASE WHEN file_path IS NOT NULL THEN 1 ELSE 0 END) AS file_count,
                COALESCE(SUM(CASE WHEN file_path IS NOT NULL THEN size_bytes ELSE 0 END), 0) AS total_bytes,
                COALESCE(SUM(CASE WHEN file_path IS NOT NULL AND is_pinned = 1 THEN size_bytes ELSE 0 END), 0) AS pinned_bytes,
                COALESCE(SUM(CASE WHEN file_path IS NOT NULL AND is_pinned = 0 THEN size_bytes ELSE 0 END), 0) AS unpinned_bytes
            FROM items
            """
        )
        row = await cursor.fetchone()
        return {
            "item_count": int(row["item_count"] or 0),
            "file_count": int(row["file_count"] or 0),
            "total_bytes": int(row["total_bytes"] or 0),
            "pinned_bytes": int(row["pinned_bytes"] or 0),
            "unpinned_bytes": int(row["unpinned_bytes"] or 0),
        }
