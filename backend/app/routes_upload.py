from __future__ import annotations

import asyncio
import hashlib
import logging
import mimetypes
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import quote, unquote

import aiofiles
from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, RedirectResponse, Response, StreamingResponse
from python_multipart.multipart import MultipartParser, parse_options_header

from .auth import require_channel_access
from .config import Settings
from .db import Database
from .routes_items import _spawn_background_task, classify_text, detect_code_language, enrich_link_item
from .storage import StorageManager, safe_resolve_upload
from .ws import ConnectionManager

logger = logging.getLogger("drop.upload")

CHUNK_SIZE = 64 * 1024  # 64 KiB streaming chunks
MAX_FIELD_BYTES = 256 * 1024  # 256 KiB cap for non-file multipart form fields
MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024  # 2 MiB preview cap

FILENAME_RE = re.compile(r'filename="([^"]*)"', re.IGNORECASE)
FILENAME_STAR_RE = re.compile(r"filename\*=([^;]+)", re.IGNORECASE)
NAME_RE = re.compile(r'\bname="([^"]*)"', re.IGNORECASE)
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")

DANGEROUS_INLINE_MIMES = {
    "text/html",
    "application/xhtml+xml",
    "image/svg+xml",
    "text/xml",
    "application/xml",
    "application/javascript",
    "text/javascript",
}

TEXT_EXTENSION_LANG_MAP = {
    ".py": "python",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".tsx": "typescript",
    ".json": "json",
    ".md": "markdown",
    ".markdown": "markdown",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "ini",
    ".ini": "ini",
    ".cfg": "ini",
    ".env": "bash",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    ".sql": "sql",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".scss": "scss",
    ".xml": "xml",
    ".svg": "xml",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".rb": "ruby",
    ".php": "php",
    ".txt": "plaintext",
    ".log": "plaintext",
    ".csv": "plaintext",
}

router = APIRouter(prefix="/api", tags=["uploads"])


def _sanitize_filename(raw: str | None) -> str:
    if not raw:
        return "upload.bin"
    name = raw.replace("\\", "/").split("/")[-1].strip()
    name = re.sub(r"[\x00-\x1f\x7f]", "", name)
    if not name or name in {".", ".."}:
        return "upload.bin"
    if len(name) > 200:
        stem = Path(name).stem[:160]
        suffix = Path(name).suffix[:30]
        name = f"{stem}{suffix}"
    return name


def _safe_extension(filename: str) -> str:
    suffix = Path(filename).suffix.lower()
    if re.fullmatch(r"\.[a-z0-9]{1,12}", suffix):
        return suffix
    return ""


def _extract_disposition_param(disposition: str) -> tuple[str, str | None]:
    field_name = ""
    m_name = NAME_RE.search(disposition)
    if m_name:
        field_name = m_name.group(1)

    filename: str | None = None
    m_star = FILENAME_STAR_RE.search(disposition)
    if m_star:
        value = m_star.group(1).strip().strip('"')
        if "''" in value:
            _, _, encoded = value.partition("''")
            filename = unquote(encoded)
        else:
            filename = unquote(value)
    else:
        m_fn = FILENAME_RE.search(disposition)
        if m_fn:
            filename = m_fn.group(1)
    return field_name, filename


def _guess_mime(filename: str, part_mime: str | None) -> str:
    cleaned = (part_mime or "").split(";")[0].strip().lower()
    if cleaned and cleaned != "application/octet-stream":
        return cleaned
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or "application/octet-stream"


def _is_image_mime(mime: str) -> bool:
    return mime.startswith("image/")


def _parse_range_header(range_header: str, file_size: int) -> tuple[int, int] | None:
    """Return inclusive (start, end) byte range, or None if unsatisfiable."""
    value = range_header.strip()
    if "," in value:
        return None
    m = RANGE_RE.match(value)
    if not m or file_size <= 0:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if not start_s and not end_s:
        return None
    if start_s and end_s:
        start = int(start_s)
        end = int(end_s)
    elif start_s:
        start = int(start_s)
        end = file_size - 1
    else:
        suffix = int(end_s)
        if suffix <= 0:
            return None
        start = max(0, file_size - suffix)
        end = file_size - 1

    if start >= file_size or start > end:
        return None
    return start, min(end, file_size - 1)


async def _parse_streaming_multipart(
    request: Request,
    settings: Settings,
) -> tuple[list[dict[str, Any]], dict[str, list[str]]]:
    """Stream multipart/form-data file parts directly to disk via aiofiles."""
    content_type = request.headers.get("content-type", "")
    ct_bytes, params = parse_options_header(content_type.encode("latin-1", errors="ignore"))
    if ct_bytes.lower() != b"multipart/form-data":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expected multipart/form-data request.",
        )
    boundary = params.get(b"boundary")
    if not boundary:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Missing multipart boundary.",
        )

    events: list[tuple[str, Any]] = []
    cur_field = bytearray()
    cur_value = bytearray()
    cur_headers: dict[str, str] = {}

    def flush_header() -> None:
        if cur_field:
            key = cur_field.decode("latin-1", errors="ignore").strip().lower()
            val = cur_value.decode("utf-8", errors="replace").strip()
            cur_headers[key] = val
            cur_field.clear()
            cur_value.clear()

    def on_part_begin() -> None:
        cur_headers.clear()
        cur_field.clear()
        cur_value.clear()

    def on_header_field(data: bytes, start: int, end: int) -> None:
        if cur_value:
            flush_header()
        cur_field.extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int) -> None:
        cur_value.extend(data[start:end])

    def on_header_end() -> None:
        flush_header()

    def on_headers_finished() -> None:
        flush_header()
        events.append(("headers", dict(cur_headers)))

    def on_part_data(data: bytes, start: int, end: int) -> None:
        events.append(("data", bytes(data[start:end])))

    def on_part_end() -> None:
        events.append(("end", None))

    callbacks = {
        "on_part_begin": on_part_begin,
        "on_header_field": on_header_field,
        "on_header_value": on_header_value,
        "on_header_end": on_header_end,
        "on_headers_finished": on_headers_finished,
        "on_part_data": on_part_data,
        "on_part_end": on_part_end,
    }
    parser = MultipartParser(boundary, callbacks)

    uploaded_files: list[dict[str, Any]] = []
    form_fields: dict[str, list[str]] = {}
    max_upload_bytes = settings.max_upload_bytes

    active_is_file = False
    active_field_name = ""
    active_filename = ""
    active_mime = "application/octet-stream"
    active_item_id = ""
    active_tmp_path: Path | None = None
    active_final_rel = ""
    active_fh: Any = None
    active_hasher: Any = None
    active_size = 0
    active_text_buf = bytearray()

    completed_tmp_paths: list[Path] = []

    async def cleanup_all_files() -> None:
        nonlocal active_fh, active_tmp_path
        if active_fh is not None:
            try:
                await active_fh.close()
            except Exception:
                pass
            active_fh = None
        if active_tmp_path is not None:
            active_tmp_path.unlink(missing_ok=True)
            active_tmp_path = None
        for p in completed_tmp_paths:
            p.unlink(missing_ok=True)
        for info in uploaded_files:
            fp = settings.uploads_dir / info["file_path"]
            fp.unlink(missing_ok=True)

    async def process_events() -> None:
        nonlocal active_is_file, active_field_name, active_filename, active_mime
        nonlocal active_item_id, active_tmp_path, active_final_rel, active_fh
        nonlocal active_hasher, active_size

        while events:
            ev_type, payload = events.pop(0)
            if ev_type == "headers":
                disposition = payload.get("content-disposition", "")
                field_name, raw_filename = _extract_disposition_param(disposition)
                active_field_name = field_name
                active_size = 0
                active_text_buf.clear()

                if raw_filename is not None and raw_filename != "":
                    active_is_file = True
                    active_filename = _sanitize_filename(raw_filename)
                    active_mime = _guess_mime(active_filename, payload.get("content-type"))
                    active_item_id = uuid.uuid4().hex
                    ext = _safe_extension(active_filename)
                    active_final_rel = f"{active_item_id}{ext}"
                    active_tmp_path = settings.uploads_dir / f".tmp-{active_item_id}"
                    active_hasher = hashlib.sha256()
                    active_fh = await aiofiles.open(active_tmp_path, "wb")
                elif raw_filename == "":
                    active_is_file = False
                    active_field_name = ""
                else:
                    active_is_file = False
            elif ev_type == "data":
                chunk: bytes = payload
                if active_is_file and active_fh is not None:
                    active_size += len(chunk)
                    if max_upload_bytes > 0 and active_size > max_upload_bytes:
                        raise HTTPException(
                            status_code=413,
                            detail=f"File exceeds MAX_UPLOAD_MB ({settings.max_upload_mb} MiB).",
                        )
                    await active_fh.write(chunk)
                    active_hasher.update(chunk)
                elif active_field_name:
                    if len(active_text_buf) + len(chunk) <= MAX_FIELD_BYTES:
                        active_text_buf.extend(chunk)
            elif ev_type == "end":
                if active_is_file and active_fh is not None and active_tmp_path is not None:
                    await active_fh.flush()
                    await active_fh.close()
                    active_fh = None
                    final_path = settings.uploads_dir / active_final_rel
                    await asyncio.to_thread(os.replace, active_tmp_path, final_path)
                    completed_tmp_paths.append(final_path)
                    uploaded_files.append(
                        {
                            "item_id": active_item_id,
                            "file_path": active_final_rel,
                            "original_filename": active_filename,
                            "mime_type": active_mime,
                            "size_bytes": active_size,
                            "sha256": active_hasher.hexdigest(),
                        }
                    )
                    active_tmp_path = None
                    active_hasher = None
                elif active_field_name:
                    val = active_text_buf.decode("utf-8", errors="replace")
                    form_fields.setdefault(active_field_name, []).append(val)
                active_is_file = False
                active_field_name = ""

    try:
        try:
            free = shutil.disk_usage(settings.uploads_dir).free
            if free < 16 * 1024 * 1024:
                raise HTTPException(
                    status_code=status.HTTP_507_INSUFFICIENT_STORAGE,
                    detail="Insufficient disk space available on server.",
                )
        except OSError:
            pass

        async for chunk in request.stream():
            if not chunk:
                continue
            parser.write(chunk)
            if events:
                await process_events()
        parser.finalize()
        if events:
            await process_events()
    except HTTPException:
        await cleanup_all_files()
        raise
    except Exception as exc:
        await cleanup_all_files()
        logger.warning("Multipart upload failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to process multipart upload.",
        ) from exc

    return uploaded_files, form_fields


async def _persist_uploaded_files(
    uploaded_files: list[dict[str, Any]],
    form_fields: dict[str, list[str]],
    channel_id: str,
    request: Request,
) -> list[dict[str, Any]]:
    db: Database = request.app.state.db
    ws_manager: ConnectionManager = request.app.state.ws_manager
    title_override = (form_fields.get("title") or [""])[0].strip() or None
    raw_pin = (form_fields.get("is_pinned") or [""])[0].strip().lower()
    is_pinned = raw_pin in {"1", "true", "yes", "on"}

    created: list[dict[str, Any]] = []
    for info in uploaded_files:
        kind = "image" if _is_image_mime(info["mime_type"]) else "file"
        title = title_override if (title_override and len(uploaded_files) == 1) else info["original_filename"]
        item = await db.create_item(
            channel_id=channel_id,
            item_id=info["item_id"],
            kind=kind,
            title=title,
            file_path=info["file_path"],
            original_filename=info["original_filename"],
            mime_type=info["mime_type"],
            size_bytes=info["size_bytes"],
            sha256=info["sha256"],
            is_pinned=is_pinned,
        )
        created.append(item)
        await ws_manager.broadcast(channel_id, {"type": "item_created", "item": item})
    await ws_manager.broadcast_global({"type": "channels_updated"})
    return created


@router.post("/uploads", status_code=status.HTTP_201_CREATED)
async def upload_files(
    request: Request,
    channel_id: str | None = Query(default=None),
) -> dict[str, Any]:
    settings: Settings = request.app.state.settings
    db: Database = request.app.state.db
    storage: StorageManager = request.app.state.storage

    # Pre-check channel access before streaming bytes to disk when channel_id is in query string
    pre_channel_id = channel_id
    if pre_channel_id is not None:
        await require_channel_access(pre_channel_id, request)

    uploaded_files, form_fields = await _parse_streaming_multipart(request, settings)

    # Allow channel_id to be supplied as a multipart field as well
    form_channel_id = (form_fields.get("channel_id") or [""])[0].strip() or None
    if pre_channel_id is None:
        target_id = form_channel_id or (await db.get_default_channel())["id"]
        try:
            await require_channel_access(target_id, request)
        except HTTPException:
            for info in uploaded_files:
                (settings.uploads_dir / info["file_path"]).unlink(missing_ok=True)
            raise
    else:
        target_id = pre_channel_id

    if not uploaded_files:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No files found in multipart upload.",
        )

    created = await _persist_uploaded_files(uploaded_files, form_fields, target_id, request)
    eviction = await storage.run_eviction()
    await request.app.state.ws_manager.broadcast_global(
        {"type": "storage_updated", "storage": eviction["storage"]}
    )
    return {
        "items": created,
        "item": created[0],
        "channel_id": target_id,
        "storage": eviction["storage"],
    }


@router.post("/share-target")
async def share_target(request: Request) -> Response:
    """Route incoming OS Share Sheet payloads straight into the default Public channel."""
    wants_json = "application/json" in request.headers.get("accept", "").lower()
    settings: Settings = request.app.state.settings
    db: Database = request.app.state.db
    storage: StorageManager = request.app.state.storage
    ws_manager: ConnectionManager = request.app.state.ws_manager

    default_channel = await db.get_default_channel()
    target_id = default_channel["id"]

    uploaded_files, form_fields = await _parse_streaming_multipart(request, settings)
    created: list[dict[str, Any]] = []

    if uploaded_files:
        created.extend(await _persist_uploaded_files(uploaded_files, form_fields, target_id, request))

    shared_title = (form_fields.get("title") or [""])[0].strip()
    shared_text = (form_fields.get("text") or [""])[0].strip()
    shared_url = (form_fields.get("url") or [""])[0].strip()

    candidate_text = shared_url or shared_text
    if candidate_text:
        kind, detected_lang, normalized_url = classify_text(candidate_text)
        if kind == "link" and normalized_url:
            item = await db.create_item(
                channel_id=target_id,
                kind="link",
                title=shared_title or normalized_url,
                content=normalized_url,
                url=normalized_url,
                size_bytes=len(normalized_url.encode("utf-8")),
            )
            created.append(item)
            await ws_manager.broadcast(target_id, {"type": "item_created", "item": item})
            _spawn_background_task(request.app, enrich_link_item(item["id"], normalized_url, db, ws_manager))
        else:
            combined = shared_text
            if shared_url and shared_url not in shared_text:
                combined = f"{shared_text}\n{shared_url}".strip()
            item = await db.create_item(
                channel_id=target_id,
                kind=kind,
                title=shared_title or None,
                content=combined,
                language=detected_lang,
                size_bytes=len(combined.encode("utf-8")),
            )
            created.append(item)
            await ws_manager.broadcast(target_id, {"type": "item_created", "item": item})
        await ws_manager.broadcast_global({"type": "channels_updated"})

    if uploaded_files:
        await storage.run_eviction()

    if wants_json:
        return JSONResponse({"ok": True, "channel_id": target_id, "items": created}, status_code=201)
    return RedirectResponse(url=f"/?channel={quote(target_id)}&shared=1", status_code=303)


async def _stream_file_range(path: Path, start: int, length: int) -> AsyncIterator[bytes]:
    remaining = length
    async with aiofiles.open(path, "rb") as fh:
        await fh.seek(start)
        while remaining > 0:
            to_read = min(CHUNK_SIZE, remaining)
            chunk = await fh.read(to_read)
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@router.api_route(
    "/files/{item_id}/download",
    methods=["GET", "HEAD"],
)
async def download_file(
    item_id: str,
    request: Request,
    inline: bool = Query(default=False),
) -> Response:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings

    item = await db.get_item(item_id)
    if not item or not item.get("file_path"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File not found")
    await require_channel_access(item["channel_id"], request)

    target = safe_resolve_upload(settings.uploads_dir, item["file_path"])
    if target is None or not target.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File missing on disk")

    file_size = target.stat().st_size
    mime_type = item.get("mime_type") or "application/octet-stream"
    orig_name = _sanitize_filename(item.get("original_filename") or item.get("title") or target.name)
    encoded_name = quote(orig_name, safe="")
    ascii_fallback = orig_name.encode("ascii", errors="ignore").decode("ascii") or "download"
    ascii_fallback = ascii_fallback.replace('"', "")
    disposition_type = "inline" if inline else "attachment"

    headers: dict[str, str] = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": f'{disposition_type}; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded_name}',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600",
    }
    if item.get("sha256"):
        headers["ETag"] = f'"{item["sha256"]}"'
    if inline and mime_type.split(";")[0].strip().lower() in DANGEROUS_INLINE_MIMES:
        headers["Content-Security-Policy"] = (
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
        )

    range_header = request.headers.get("range")
    if range_header:
        parsed_range = _parse_range_header(range_header, file_size)
        if parsed_range is None:
            return Response(
                status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{file_size}", "Accept-Ranges": "bytes"},
            )
        start, end = parsed_range
        content_length = end - start + 1
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
        headers["Content-Length"] = str(content_length)
        if request.method == "HEAD":
            return Response(status_code=status.HTTP_206_PARTIAL_CONTENT, headers=headers, media_type=mime_type)
        return StreamingResponse(
            _stream_file_range(target, start, content_length),
            status_code=status.HTTP_206_PARTIAL_CONTENT,
            headers=headers,
            media_type=mime_type,
        )

    headers["Content-Length"] = str(file_size)
    if request.method == "HEAD":
        return Response(status_code=status.HTTP_200_OK, headers=headers, media_type=mime_type)
    return StreamingResponse(
        _stream_file_range(target, 0, file_size),
        status_code=status.HTTP_200_OK,
        headers=headers,
        media_type=mime_type,
    )


@router.get("/files/{item_id}/content")
async def preview_file_content(item_id: str, request: Request) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings

    item = await db.get_item(item_id)
    if not item or not item.get("file_path"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File not found")
    await require_channel_access(item["channel_id"], request)

    target = safe_resolve_upload(settings.uploads_dir, item["file_path"])
    if target is None or not target.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File missing on disk")

    file_size = target.stat().st_size
    truncated = file_size > MAX_TEXT_PREVIEW_BYTES
    async with aiofiles.open(target, "rb") as fh:
        raw = await fh.read(MAX_TEXT_PREVIEW_BYTES)

    text = raw.decode("utf-8", errors="replace")
    orig_name = item.get("original_filename") or target.name
    ext = Path(orig_name).suffix.lower()
    language = TEXT_EXTENSION_LANG_MAP.get(ext) or detect_code_language(text) or "plaintext"
    return {
        "content": text,
        "truncated": truncated,
        "size_bytes": file_size,
        "language": language,
        "filename": orig_name,
    }
