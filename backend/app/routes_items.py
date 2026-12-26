from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import re
import socket
import time
from html.parser import HTMLParser
from typing import Any, Literal
from urllib.parse import urljoin, urlparse

import httpx
from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from .auth import require_channel_access
from .db import Database, utc_now_iso
from .storage import StorageManager
from .ws import ConnectionManager

logger = logging.getLogger("drop.items")

URL_RE = re.compile(r"^https?://[^\s<>]+$", re.IGNORECASE)
MAX_META_BYTES = 262_144  # 256 KB cap when reading HTML for <title> / favicon
MAX_REDIRECTS = 3

router = APIRouter(prefix="/api", tags=["items"])


def is_single_url(text: str) -> bool:
    stripped = text.strip()
    if not stripped or "\n" in stripped or "\r" in stripped:
        return False
    if not URL_RE.match(stripped):
        return False
    parsed = urlparse(stripped)
    return parsed.scheme in {"http", "https"} and bool(parsed.hostname)


def detect_code_language(text: str) -> str | None:
    stripped = text.strip()
    if not stripped:
        return None

    if (stripped.startswith("{") and stripped.endswith("}")) or (
        stripped.startswith("[") and stripped.endswith("]")
    ):
        try:
            json.loads(stripped)
            return "json"
        except (ValueError, TypeError):
            pass

    if stripped.startswith("#!/"):
        first = stripped.splitlines()[0].lower()
        if "python" in first:
            return "python"
        if "bash" in first or "sh" in first:
            return "bash"
        if "node" in first:
            return "javascript"

    lines = stripped.splitlines()
    if len(lines) >= 2:
        if re.search(r"^\s*(def |class |from \S+ import |import \S+)", stripped, re.M):
            if re.search(r":\s*$", stripped, re.M):
                return "python"
        if re.search(r"^\s*(export\s+)?(interface|type)\s+\w+\s*(=|\{)", stripped, re.M) or re.search(
            r":\s*(string|number|boolean|unknown|any)\b", stripped
        ):
            return "typescript"
        if re.search(r"^\s*(const|let|var|function|import|export)\s+", stripped, re.M) and (
            "=>" in stripped or "{" in stripped or ";" in stripped
        ):
            return "javascript"
        if re.search(r"^\s*(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE)\b", stripped, re.I | re.M):
            return "sql"
        if re.search(r"^\s*(func |package main\b)", stripped, re.M):
            return "go"
        if re.search(r"^\s*(fn |let mut |impl |pub fn |use std::)", stripped, re.M):
            return "rust"
        if re.search(r"^\s*(FROM |RUN |COPY |WORKDIR |CMD |ENTRYPOINT )", stripped, re.M) and len(lines) >= 2:
            return "dockerfile"
        if re.search(r"^\s*<!DOCTYPE html|<html\b|<div\b", stripped, re.I | re.M):
            return "html"
        if re.search(r"^\s*[$#]?\s*(sudo |apt |curl |git |docker |npm |uv |pip |cd |ls |export )", stripped, re.M) and (
            "&&" in stripped or "|" in stripped or stripped.startswith("$ ") or len(lines) >= 2
        ):
            if re.search(r"\b(curl|docker|git|npm|uv|pip|sudo|apt|systemctl)\b", stripped):
                return "bash"
        if re.search(r"^\s*```|^\s*#{1,6}\s+\S", stripped, re.M) and len(lines) >= 2:
            return "markdown"

    if len(lines) == 1 and re.match(
        r"^(sudo |git |docker |curl |npm |npx |uv |pip |pytest |systemctl |ssh |scp |rsync )",
        stripped,
    ):
        return "bash"

    return None


def classify_text(content: str, explicit_kind: str | None = None) -> tuple[str, str | None, str | None]:
    """Return (kind, language, normalized_url)."""
    if explicit_kind == "link":
        return "link", None, content.strip()
    if explicit_kind == "code":
        return "code", detect_code_language(content) or "plaintext", None
    if explicit_kind == "text":
        return "text", None, None

    if is_single_url(content):
        return "link", None, content.strip()
    lang = detect_code_language(content)
    if lang:
        return "code", lang, None
    return "text", None, None


class _MetaHTMLParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_title = False
        self.title_parts: list[str] = []
        self.og_title: str | None = None
        self.icons: list[tuple[int, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t == "title" and not self.title_parts:
            self._in_title = True
        elif t == "meta":
            prop = attr_map.get("property", "").lower()
            name = attr_map.get("name", "").lower()
            if prop == "og:title" or name == "twitter:title":
                content = attr_map.get("content", "").strip()
                if content and not self.og_title:
                    self.og_title = content
        elif t == "link":
            rel = attr_map.get("rel", "").lower()
            href = attr_map.get("href", "").strip()
            if not href:
                return
            rels = set(rel.split())
            if "icon" in rels or "apple-touch-icon" in rels:
                priority = 1 if ("icon" in rels and "shortcut" not in rels) else 2
                if "apple-touch-icon" in rels:
                    priority = 3
                self.icons.append((priority, href))

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title and len("".join(self.title_parts)) < 512:
            self.title_parts.append(data)

    @property
    def best_title(self) -> str | None:
        raw = " ".join("".join(self.title_parts).split()).strip()
        if raw:
            return raw[:300]
        if self.og_title:
            return " ".join(self.og_title.split())[:300]
        return None

    @property
    def best_icon(self) -> str | None:
        if not self.icons:
            return None
        self.icons.sort(key=lambda pair: pair[0])
        return self.icons[0][1]


def _is_public_ip(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    return not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


async def _url_targets_public_ip(url: str) -> bool:
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    host = parsed.hostname
    if host.lower() == "localhost":
        return False
    try:
        ipaddress.ip_address(host)
        return _is_public_ip(host)
    except ValueError:
        pass
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(
            host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM
        )
    except OSError:
        return False
    if not infos:
        return False
    return all(_is_public_ip(info[4][0]) for info in infos)


async def _fetch_link_metadata(url: str) -> tuple[str | None, str | None]:
    current = url
    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; DropBot/1.0)",
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
    }
    timeout = httpx.Timeout(3.0, connect=2.0, read=2.5)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False, verify=True) as client:
        for _ in range(MAX_REDIRECTS + 1):
            if not await _url_targets_public_ip(current):
                return None, None
            async with client.stream("GET", current, headers=headers) as resp:
                if resp.status_code in {301, 302, 303, 307, 308}:
                    location = resp.headers.get("location")
                    if not location:
                        return None, None
                    current = urljoin(current, location)
                    continue
                if resp.status_code >= 400:
                    return None, None
                content_type = resp.headers.get("content-type", "").lower()
                if "html" not in content_type and "xml" not in content_type:
                    return None, None
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_bytes():
                    chunks.append(chunk)
                    total += len(chunk)
                    if total >= MAX_META_BYTES:
                        break
                html_bytes = b"".join(chunks)
                encoding = resp.encoding or "utf-8"
                try:
                    html_text = html_bytes.decode(encoding, errors="replace")
                except LookupError:
                    html_text = html_bytes.decode("utf-8", errors="replace")
                parser = _MetaHTMLParser()
                parser.feed(html_text)
                title = parser.best_title
                favicon: str | None = None
                if parser.best_icon:
                    candidate = urljoin(current, parser.best_icon)
                    if urlparse(candidate).scheme in {"http", "https"}:
                        favicon = candidate[:1024]
                if not favicon:
                    parsed_final = urlparse(current)
                    favicon = f"{parsed_final.scheme}://{parsed_final.netloc}/favicon.ico"
                return title, favicon
    return None, None


async def enrich_link_item(
    item_id: str,
    url: str,
    db: Database,
    ws_manager: ConnectionManager,
) -> None:
    try:
        title, favicon = await asyncio.wait_for(_fetch_link_metadata(url), timeout=3.0)
    except asyncio.TimeoutError:
        logger.debug("Link metadata fetch timed out (3s) for %s", url)
        return
    except Exception:
        logger.debug("Link metadata fetch failed for %s", url, exc_info=True)
        return

    updates: dict[str, Any] = {}
    if title:
        updates["title"] = title
    if favicon:
        updates["favicon_url"] = favicon
    if not updates:
        return

    updated = await db.update_item(item_id, updates=updates)
    if updated and updated.get("channel_id"):
        await ws_manager.broadcast(updated["channel_id"], {"type": "item_updated", "item": updated})


def _spawn_background_task(app: Any, coro: Any) -> None:
    task = asyncio.create_task(coro)
    tasks: set[asyncio.Task[Any]] = app.state.bg_tasks
    tasks.add(task)
    task.add_done_callback(tasks.discard)


async def _resolve_channel_id(request: Request, explicit_id: str | None) -> str:
    if explicit_id:
        return explicit_id
    db: Database = request.app.state.db
    default_ch = await db.get_default_channel()
    return default_ch["id"]


class CreateItemRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=1_000_000)
    channel_id: str | None = None
    kind: Literal["text", "code", "link"] | None = None
    title: str | None = Field(default=None, max_length=300)
    language: str | None = Field(default=None, max_length=64)
    is_pinned: bool = False


class UpdateItemRequest(BaseModel):
    title: str | None = Field(default=None, max_length=300)
    content: str | None = Field(default=None, max_length=1_000_000)
    language: str | None = Field(default=None, max_length=64)
    is_pinned: bool | None = None


class ClipboardUpdateRequest(BaseModel):
    content: str = Field(default="", max_length=512_000)
    channel_id: str | None = None
    client_id: str | None = None


@router.get("/health")
async def health(request: Request) -> dict[str, Any]:
    started_at: float = request.app.state.started_at
    return {
        "status": "ok",
        "timestamp": utc_now_iso(),
        "uptime_seconds": round(time.monotonic() - started_at, 2),
    }


@router.get("/items")
async def list_items(
    request: Request,
    channel_id: str | None = Query(default=None),
    kind: str = Query(default="all"),
    q: str = Query(default=""),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    after: str | None = Query(default=None),
) -> dict[str, Any]:
    target_id = await _resolve_channel_id(request, channel_id)
    await require_channel_access(target_id, request)

    db: Database = request.app.state.db
    storage: StorageManager = request.app.state.storage
    items, total = await db.list_items(
        channel_id=target_id,
        kind=kind,
        query=q,
        limit=limit,
        offset=offset,
        after=after,
    )
    stats = await storage.get_stats()
    return {"items": items, "total": total, "channel_id": target_id, "storage": stats}


@router.get("/items/{item_id}")
async def get_item(item_id: str, request: Request) -> dict[str, Any]:
    db: Database = request.app.state.db
    item = await db.get_item(item_id)
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    await require_channel_access(item["channel_id"], request)
    return item


@router.post("/items", status_code=status.HTTP_201_CREATED)
async def create_item(payload: CreateItemRequest, request: Request) -> dict[str, Any]:
    target_id = await _resolve_channel_id(request, payload.channel_id)
    await require_channel_access(target_id, request)

    db: Database = request.app.state.db
    ws_manager: ConnectionManager = request.app.state.ws_manager

    kind, detected_lang, url = classify_text(payload.content, payload.kind)
    language = payload.language or detected_lang
    title = payload.title.strip() if payload.title else None
    stored_content = payload.content.strip() if kind == "link" else payload.content
    if kind == "link" and not title and url:
        title = urlparse(url).netloc or url

    item = await db.create_item(
        channel_id=target_id,
        kind=kind,
        title=title,
        content=stored_content,
        language=language,
        url=url,
        size_bytes=len(stored_content.encode("utf-8")),
        is_pinned=payload.is_pinned,
    )
    await ws_manager.broadcast(target_id, {"type": "item_created", "item": item})
    await ws_manager.broadcast_global({"type": "channels_updated"})

    if kind == "link" and url:
        _spawn_background_task(request.app, enrich_link_item(item["id"], url, db, ws_manager))

    return item


@router.patch("/items/{item_id}")
async def update_item(item_id: str, payload: UpdateItemRequest, request: Request) -> dict[str, Any]:
    db: Database = request.app.state.db
    ws_manager: ConnectionManager = request.app.state.ws_manager

    existing = await db.get_item(item_id)
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    await require_channel_access(existing["channel_id"], request)

    updates = payload.model_dump(exclude_unset=True)
    updated = await db.update_item(item_id, updates=updates)
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    await ws_manager.broadcast(updated["channel_id"], {"type": "item_updated", "item": updated})
    return updated


@router.delete("/items/{item_id}")
async def delete_item(item_id: str, request: Request) -> dict[str, Any]:
    db: Database = request.app.state.db
    storage: StorageManager = request.app.state.storage
    ws_manager: ConnectionManager = request.app.state.ws_manager

    existing = await db.get_item(item_id)
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    channel_id = existing["channel_id"]
    await require_channel_access(channel_id, request)

    removed = await db.delete_item(item_id)
    if not removed:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")

    if removed.get("file_path"):
        await asyncio.to_thread(storage.delete_file, removed["file_path"])

    stats = await storage.get_stats()
    await ws_manager.broadcast(
        channel_id,
        {"type": "item_deleted", "channel_id": channel_id, "id": item_id, "storage": stats},
    )
    await ws_manager.broadcast_global({"type": "storage_updated", "storage": stats})
    await ws_manager.broadcast_global({"type": "channels_updated"})
    return {"ok": True, "id": item_id, "channel_id": channel_id, "storage": stats}


@router.get("/clipboard")
async def get_clipboard(
    request: Request,
    channel_id: str | None = Query(default=None),
) -> dict[str, Any]:
    target_id = await _resolve_channel_id(request, channel_id)
    await require_channel_access(target_id, request)
    db: Database = request.app.state.db
    return await db.get_channel_clipboard(target_id)


@router.put("/clipboard")
async def update_clipboard(payload: ClipboardUpdateRequest, request: Request) -> dict[str, Any]:
    target_id = await _resolve_channel_id(request, payload.channel_id)
    await require_channel_access(target_id, request)
    db: Database = request.app.state.db
    ws_manager: ConnectionManager = request.app.state.ws_manager
    updated = await db.set_channel_clipboard(target_id, payload.content)
    await ws_manager.broadcast(
        target_id,
        {
            "type": "clipboard_updated",
            **updated,
            "senderId": payload.client_id,
        },
    )
    return updated


@router.get("/storage")
async def get_storage(request: Request) -> dict[str, Any]:
    storage: StorageManager = request.app.state.storage
    return await storage.get_stats()
