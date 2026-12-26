from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, Field

from .auth import (
    LoginRateLimiter,
    get_client_ip,
    get_unlocked_map_from_cookies,
    hash_pin,
    is_channel_unlocked,
    pin_version_prefix,
    require_channel_access,
    verify_pin,
    write_unlock_cookie,
)
from .config import Settings
from .db import Database
from .storage import StorageManager
from .ws import ConnectionManager

router = APIRouter(prefix="/api/channels", tags=["channels"])


def serialize_channel(
    channel: dict[str, Any],
    *,
    unlocked_map: dict[str, str],
    item_counts: dict[str, int],
) -> dict[str, Any]:
    is_private = bool(channel.get("pin_hash"))
    is_unlocked = is_channel_unlocked(channel, unlocked_map)
    return {
        "id": channel["id"],
        "name": channel["name"],
        "is_default": bool(channel["is_default"]),
        "is_private": is_private,
        "is_unlocked": is_unlocked,
        "item_count": item_counts.get(channel["id"], 0) if (not is_private or is_unlocked) else None,
        "created_at": channel["created_at"],
    }


class CreateChannelRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    pin: str | None = Field(default=None, max_length=128)


class UnlockChannelRequest(BaseModel):
    pin: str = Field(..., min_length=1, max_length=128)


class UpdateChannelRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    pin: str | None = Field(default=None, max_length=128)


@router.get("")
async def list_channels(request: Request) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings
    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    channels = await db.list_channels()
    counts = await db.get_channel_item_counts()
    return {
        "channels": [
            serialize_channel(ch, unlocked_map=unlocked_map, item_counts=counts)
            for ch in channels
        ]
    }


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_channel(
    payload: CreateChannelRequest,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings
    ws_manager: ConnectionManager = request.app.state.ws_manager

    clean_name = payload.name.strip()
    if not clean_name:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Channel name is required.")

    existing = await db.get_channel_by_name(clean_name)
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A channel named '{clean_name}' already exists.",
        )

    raw_pin = (payload.pin or "").strip() if payload.pin is not None else ""
    pin_hash = hash_pin(raw_pin) if raw_pin else None

    channel = await db.create_channel(name=clean_name, pin_hash=pin_hash)

    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    if pin_hash:
        unlocked_map[channel["id"]] = pin_version_prefix(pin_hash)
        write_unlock_cookie(response, request, settings, unlocked_map)

    await ws_manager.broadcast_global({"type": "channels_updated"})
    return serialize_channel(channel, unlocked_map=unlocked_map, item_counts={channel["id"]: 0})


@router.post("/{channel_id}/unlock")
async def unlock_channel(
    channel_id: str,
    payload: UnlockChannelRequest,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings
    limiter: LoginRateLimiter = request.app.state.rate_limiter
    ip = get_client_ip(request)

    channel = await db.get_channel(channel_id)
    if channel is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")

    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    counts = await db.get_channel_item_counts()

    if not channel.get("pin_hash"):
        return {
            "ok": True,
            "channel": serialize_channel(channel, unlocked_map=unlocked_map, item_counts=counts),
        }

    allowed, retry_after = limiter.check(ip)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed attempts. Try again in {retry_after}s.",
            headers={"Retry-After": str(retry_after)},
        )

    if not verify_pin(payload.pin, channel["pin_hash"]):
        remaining = limiter.record_failure(ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid PIN" if remaining > 0 else "Invalid PIN. Rate limit reached.",
        )

    limiter.clear(ip)
    unlocked_map[channel_id] = pin_version_prefix(channel["pin_hash"])
    write_unlock_cookie(response, request, settings, unlocked_map)

    return {
        "ok": True,
        "channel": serialize_channel(channel, unlocked_map=unlocked_map, item_counts=counts),
    }


@router.post("/{channel_id}/lock")
async def lock_channel(
    channel_id: str,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings

    channel = await db.get_channel(channel_id)
    if channel is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")

    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    if channel_id in unlocked_map:
        unlocked_map.pop(channel_id, None)
        write_unlock_cookie(response, request, settings, unlocked_map)

    counts = await db.get_channel_item_counts()
    return {
        "ok": True,
        "channel": serialize_channel(channel, unlocked_map=unlocked_map, item_counts=counts),
    }


@router.patch("/{channel_id}")
async def update_channel(
    channel_id: str,
    payload: UpdateChannelRequest,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings
    ws_manager: ConnectionManager = request.app.state.ws_manager

    # Must already be unlocked if the channel currently has a password
    channel = await require_channel_access(channel_id, request)
    updates: dict[str, Any] = {}
    password_changed = False

    if "name" in payload.model_fields_set and payload.name is not None:
        clean_name = payload.name.strip()
        if not clean_name:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Channel name cannot be empty.")
        existing = await db.get_channel_by_name(clean_name)
        if existing is not None and existing["id"] != channel_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A channel named '{clean_name}' already exists.",
            )
        updates["name"] = clean_name

    if "pin" in payload.model_fields_set:
        raw_pin = (payload.pin or "").strip() if payload.pin is not None else ""
        if channel["is_default"] and raw_pin:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="The default Public channel cannot be password-protected.",
            )
        if raw_pin:
            updates["pin_hash"] = hash_pin(raw_pin)
            password_changed = True
        else:
            updates["pin_hash"] = None
            password_changed = bool(channel.get("pin_hash"))

    updated = await db.update_channel(channel_id, updates=updates)
    if updated is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")

    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    if "pin_hash" in updates:
        if updated.get("pin_hash"):
            # Keep the editor unlocked with the new hash prefix; old cookies on other browsers become invalid
            unlocked_map[channel_id] = pin_version_prefix(updated["pin_hash"])
        else:
            unlocked_map.pop(channel_id, None)
        write_unlock_cookie(response, request, settings, unlocked_map)

    if password_changed and updated.get("pin_hash"):
        # Kick existing WebSocket connections so stale clients must re-authenticate with the new password
        await ws_manager.disconnect_channel(
            channel_id, code=4401, reason="Channel password updated"
        )

    await ws_manager.broadcast_global({"type": "channels_updated"})
    counts = await db.get_channel_item_counts()
    return serialize_channel(updated, unlocked_map=unlocked_map, item_counts=counts)


@router.delete("/{channel_id}")
async def delete_channel(
    channel_id: str,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    db: Database = request.app.state.db
    settings: Settings = request.app.state.settings
    storage: StorageManager = request.app.state.storage
    ws_manager: ConnectionManager = request.app.state.ws_manager

    channel = await require_channel_access(channel_id, request)
    if channel["is_default"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The default Public channel cannot be deleted.",
        )

    result = await db.delete_channel(channel_id)
    if result is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")
    _, file_paths = result

    # Delete all associated uploaded files from disk
    for rel_path in file_paths:
        await asyncio.to_thread(storage.delete_file, rel_path)

    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    if channel_id in unlocked_map:
        unlocked_map.pop(channel_id, None)
        write_unlock_cookie(response, request, settings, unlocked_map)

    await ws_manager.disconnect_channel(channel_id, code=4404, reason="Channel deleted")
    stats = await storage.get_stats()
    await ws_manager.broadcast_global({"type": "channels_updated"})
    await ws_manager.broadcast_global({"type": "storage_updated", "storage": stats})
    return {
        "ok": True,
        "id": channel_id,
        "deleted_files": len(file_paths),
        "storage": stats,
    }
