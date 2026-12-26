from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from .auth import get_unlocked_map_from_cookies, is_channel_unlocked
from .db import utc_now_iso

logger = logging.getLogger("drop.ws")


class ConnectionManager:
    def __init__(self) -> None:
        self._channels: dict[str, set[WebSocket]] = {}
        self._lock = asyncio.Lock()

    async def connect(self, channel_id: str, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self._channels.setdefault(channel_id, set()).add(ws)

    async def disconnect(self, channel_id: str, ws: WebSocket) -> None:
        async with self._lock:
            group = self._channels.get(channel_id)
            if group is not None:
                group.discard(ws)
                if not group:
                    self._channels.pop(channel_id, None)

    async def _send_batch(self, targets: list[WebSocket], payload: str) -> list[WebSocket]:
        if not targets:
            return []

        async def _send(target: WebSocket) -> WebSocket | None:
            try:
                await target.send_text(payload)
                return None
            except Exception:
                return target

        results = await asyncio.gather(*(_send(t) for t in targets), return_exceptions=False)
        return [ws for ws in results if ws is not None]

    async def broadcast(
        self,
        channel_id: str,
        message: dict[str, Any],
        exclude: WebSocket | None = None,
    ) -> None:
        """Broadcast strictly to sockets connected to the given channel_id."""
        payload = json.dumps(message, separators=(",", ":"))
        async with self._lock:
            targets = [ws for ws in self._channels.get(channel_id, set()) if ws is not exclude]
        dead = await self._send_batch(targets, payload)
        if dead:
            async with self._lock:
                group = self._channels.get(channel_id)
                if group is not None:
                    for ws in dead:
                        group.discard(ws)
                    if not group:
                        self._channels.pop(channel_id, None)

    async def broadcast_global(self, message: dict[str, Any]) -> None:
        """Broadcast non-sensitive metadata events (e.g. channels_updated) to all sockets."""
        payload = json.dumps(message, separators=(",", ":"))
        async with self._lock:
            channel_targets = [(cid, list(conns)) for cid, conns in self._channels.items()]
        for cid, targets in channel_targets:
            dead = await self._send_batch(targets, payload)
            if dead:
                async with self._lock:
                    group = self._channels.get(cid)
                    if group is not None:
                        for ws in dead:
                            group.discard(ws)
                        if not group:
                            self._channels.pop(cid, None)

    async def disconnect_channel(
        self,
        channel_id: str,
        *,
        code: int = 4401,
        reason: str = "Channel access changed",
    ) -> None:
        async with self._lock:
            targets = list(self._channels.pop(channel_id, set()))
        for ws in targets:
            try:
                await ws.close(code=code, reason=reason)
            except Exception:
                pass

    async def close_all(self) -> None:
        async with self._lock:
            targets = [ws for group in self._channels.values() for ws in group]
            self._channels.clear()
        for ws in targets:
            try:
                await ws.close(code=1001)
            except Exception:
                pass


router = APIRouter()


@router.websocket("/ws/{channel_id}")
async def websocket_endpoint(ws: WebSocket, channel_id: str) -> None:
    app = ws.app
    settings = app.state.settings
    db = app.state.db
    storage = app.state.storage
    manager: ConnectionManager = app.state.ws_manager

    channel = await db.get_channel(channel_id)
    if channel is None:
        await ws.close(code=4404, reason="Channel not found")
        return

    unlocked_map = get_unlocked_map_from_cookies(ws.cookies, settings)
    if not is_channel_unlocked(channel, unlocked_map):
        await ws.close(code=4401, reason="Channel is locked")
        return

    await manager.connect(channel_id, ws)
    try:
        clipboard = await db.get_channel_clipboard(channel_id)
        storage_stats = await storage.get_stats()
        await ws.send_text(
            json.dumps(
                {
                    "type": "welcome",
                    "channel_id": channel_id,
                    "clipboard": clipboard,
                    "storage": storage_stats,
                    "timestamp": utc_now_iso(),
                },
                separators=(",", ":"),
            )
        )

        while True:
            raw = await ws.receive_text()
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                continue

            if not isinstance(data, dict):
                continue

            msg_type = data.get("type")
            if msg_type == "ping":
                await ws.send_text(
                    json.dumps(
                        {"type": "pong", "timestamp": utc_now_iso()},
                        separators=(",", ":"),
                    )
                )
            elif msg_type == "clipboard_update":
                content = data.get("content")
                if not isinstance(content, str):
                    continue
                if len(content) > 512_000:
                    await ws.send_text(
                        json.dumps(
                            {
                                "type": "error",
                                "message": "Clipboard content exceeds 500 KB limit.",
                            },
                            separators=(",", ":"),
                        )
                    )
                    continue
                sender_id = data.get("clientId")
                updated = await db.set_channel_clipboard(channel_id, content)
                await ws.send_text(
                    json.dumps(
                        {
                            "type": "clipboard_ack",
                            **updated,
                        },
                        separators=(",", ":"),
                    )
                )
                await manager.broadcast(
                    channel_id,
                    {
                        "type": "clipboard_updated",
                        **updated,
                        "senderId": sender_id,
                    },
                    exclude=ws,
                )
    except WebSocketDisconnect:
        pass
    except Exception:
        logger.debug("WebSocket closed with error", exc_info=True)
    finally:
        await manager.disconnect(channel_id, ws)
