from __future__ import annotations

import hashlib
import os
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import Settings
from app.main import create_app


def make_settings(
    tmp_path: Path,
    *,
    default_private_pin: str = "1234",
    max_storage_gb: float = 16.0,
    retention_days: int = 7,
    rate_limit_max_attempts: int = 10,
) -> Settings:
    data_dir = tmp_path / "data"
    uploads_dir = data_dir / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>Drop SPA</body></html>", encoding="utf-8")
    (dist_dir / "assets").mkdir(exist_ok=True)
    (dist_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    return Settings(
        default_private_pin=default_private_pin,
        secret_key="test-secret-key-" + "a" * 48,
        data_dir=data_dir,
        db_path=data_dir / "drop.db",
        uploads_dir=uploads_dir,
        frontend_dist_dir=dist_dir,
        max_storage_gb=max_storage_gb,
        retention_days=retention_days,
        eviction_high_watermark=0.80,
        eviction_low_watermark=0.70,
        eviction_interval_seconds=900,
        max_upload_mb=0,
        host="127.0.0.1",
        port=8000,
        cookie_secure="auto",
        trust_proxy_headers=True,
        rate_limit_max_attempts=rate_limit_max_attempts,
        rate_limit_window_seconds=60,
    )


def unlock(client: TestClient, channel_id: str, pin: str = "1234") -> None:
    r = client.post(f"/api/channels/{channel_id}/unlock", json={"pin": pin})
    assert r.status_code == 200, r.text


def test_default_channels_open_public_and_spa(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path, default_private_pin="5678"))
    with TestClient(app) as client:
        # No global PIN gate on SPA, health, items, clipboard, or storage
        assert client.get("/api/health").json()["status"] == "ok"
        assert "Drop SPA" in client.get("/").text
        assert "Drop SPA" in client.get("/c/public").text
        assert client.get("/api/does-not-exist").status_code == 404
        assert client.get("/api/auth/status").status_code == 404

        channels = client.get("/api/channels").json()["channels"]
        assert len(channels) == 2
        by_id = {c["id"]: c for c in channels}

        pub = by_id["public"]
        priv = by_id["private"]
        assert pub["name"] == "Public"
        assert pub["is_default"] is True
        assert pub["is_private"] is False
        assert pub["is_unlocked"] is True
        assert pub["item_count"] == 0
        assert "pin_hash" not in pub

        assert priv["name"] == "Private"
        assert priv["is_default"] is False
        assert priv["is_private"] is True
        assert priv["is_unlocked"] is False
        assert priv["item_count"] is None  # hidden while locked
        assert "pin_hash" not in priv

        # Public works immediately with zero cookie
        assert client.get("/api/items").status_code == 200
        assert client.get("/api/clipboard").status_code == 200
        assert client.get("/api/storage").status_code == 200

        # Default Public channel cannot be password-protected or deleted
        assert client.patch("/api/channels/public", json={"pin": "9999"}).status_code == 400
        assert client.delete("/api/channels/public").status_code == 400


def test_legacy_db_migration_preserves_items_and_clipboard(tmp_path: Path) -> None:
    settings = make_settings(tmp_path, default_private_pin="4321")
    # Build a legacy single-user DB without channels table or items.channel_id
    conn = sqlite3.connect(settings.db_path)
    conn.executescript(
        """
        CREATE TABLE items (
            id TEXT PRIMARY KEY,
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
        CREATE TABLE clipboard (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            content TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO items (id, kind, content, size_bytes, is_pinned, created_at, updated_at)
        VALUES ('legacy-1', 'text', 'migrated drop note', 18, 1, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00');
        INSERT INTO clipboard (id, content, updated_at, version)
        VALUES (1, 'legacy clipboard text', '2026-01-01T00:00:00+00:00', 7);
        """
    )
    conn.commit()
    conn.close()

    # First boot migrates legacy data into Public and seeds Private
    with TestClient(create_app(settings)) as client:
        items_res = client.get("/api/items?channel_id=public").json()
        assert items_res["total"] == 1
        assert items_res["items"][0]["id"] == "legacy-1"
        assert items_res["items"][0]["content"] == "migrated drop note"
        assert items_res["items"][0]["channel_id"] == "public"
        assert items_res["items"][0]["is_pinned"] is True

        clip = client.get("/api/clipboard?channel_id=public").json()
        assert clip["content"] == "legacy clipboard text"
        assert clip["version"] == 7

        # User clears Public clipboard; restarting must NOT re-import legacy clipboard text
        client.put("/api/clipboard", json={"channel_id": "public", "content": ""})

    with TestClient(create_app(settings)) as client2:
        assert client2.get("/api/clipboard?channel_id=public").json()["content"] == ""
        assert client2.get("/api/items?channel_id=public").json()["total"] == 1
        unlock(client2, "private", "4321")
        assert client2.get("/api/items?channel_id=private").json()["total"] == 0


def test_create_public_and_private_channels_and_enforcement(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path, default_private_pin="1234"))
    with TestClient(app) as client:
        # Create a public channel
        r_pub = client.post("/api/channels", json={"name": "Shared Links"})
        assert r_pub.status_code == 201, r_pub.text
        pub_ch = r_pub.json()
        assert pub_ch["is_private"] is False
        assert pub_ch["is_unlocked"] is True

        # Case-insensitive duplicate name rejected
        assert client.post("/api/channels", json={"name": "shared links"}).status_code == 409

        # Create a private channel (creator cookie auto-unlocks it)
        r_priv = client.post("/api/channels", json={"name": "Vault", "pin": "vault-secret"})
        assert r_priv.status_code == 201, r_priv.text
        vault = r_priv.json()
        assert vault["is_private"] is True
        assert vault["is_unlocked"] is True
        set_cookie = r_priv.headers.get("set-cookie", "").lower()
        assert "drop_channels=" in set_cookie
        assert "httponly" in set_cookie
        assert "samesite=lax" in set_cookie
        assert f"max-age={365 * 24 * 60 * 60}" in set_cookie

        # Seed a text item and a file inside Vault while unlocked
        v_item = client.post(
            "/api/items",
            json={"channel_id": vault["id"], "content": "top secret note"},
        )
        assert v_item.status_code == 201
        v_item_id = v_item.json()["id"]

        v_up = client.post(
            f"/api/uploads?channel_id={vault['id']}",
            files={"file": ("secret.txt", b"secret-file-bytes", "text/plain")},
        )
        assert v_up.status_code == 201
        v_file_id = v_up.json()["item"]["id"]

        # Fresh unauthenticated client must be rejected on EVERY private endpoint
        locked_client = TestClient(app)
        channels = {c["id"]: c for c in locked_client.get("/api/channels").json()["channels"]}
        assert channels[vault["id"]]["is_unlocked"] is False
        assert channels[vault["id"]]["item_count"] is None

        assert locked_client.get(f"/api/items?channel_id={vault['id']}").status_code == 401
        assert locked_client.get(f"/api/items/{v_item_id}").status_code == 401
        assert (
            locked_client.post(
                "/api/items",
                json={"channel_id": vault["id"], "content": "hack"},
            ).status_code
            == 401
        )
        assert locked_client.patch(f"/api/items/{v_item_id}", json={"is_pinned": True}).status_code == 401
        assert locked_client.delete(f"/api/items/{v_item_id}").status_code == 401
        assert locked_client.get(f"/api/clipboard?channel_id={vault['id']}").status_code == 401
        assert (
            locked_client.put(
                "/api/clipboard",
                json={"channel_id": vault["id"], "content": "x"},
            ).status_code
            == 401
        )
        assert (
            locked_client.post(
                f"/api/uploads?channel_id={vault['id']}",
                files={"file": ("bad.txt", b"nope", "text/plain")},
            ).status_code
            == 401
        )
        assert locked_client.get(f"/api/files/{v_file_id}/download").status_code == 401
        assert locked_client.get(f"/api/files/{v_file_id}/content").status_code == 401
        assert locked_client.patch(f"/api/channels/{vault['id']}", json={"name": "Nope"}).status_code == 401
        assert locked_client.delete(f"/api/channels/{vault['id']}").status_code == 401

        # Locked WebSocket refused
        with pytest.raises(Exception):
            with locked_client.websocket_connect(f"/ws/{vault['id']}") as ws_bad:
                ws_bad.receive_json()

        # Unlocking grants full access and exposes real item_count
        unlock(locked_client, vault["id"], "vault-secret")
        channels_after = {c["id"]: c for c in locked_client.get("/api/channels").json()["channels"]}
        assert channels_after[vault["id"]]["is_unlocked"] is True
        assert channels_after[vault["id"]]["item_count"] == 2
        assert locked_client.get(f"/api/items?channel_id={vault['id']}").json()["total"] == 2
        assert locked_client.get(f"/api/files/{v_file_id}/download").content == b"secret-file-bytes"

        # Lock Now removes access immediately on this browser
        lock_resp = locked_client.post(f"/api/channels/{vault['id']}/lock")
        assert lock_resp.status_code == 200
        assert locked_client.get(f"/api/items?channel_id={vault['id']}").status_code == 401


def test_unlock_rate_limiting(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path, default_private_pin="998877"))
    with TestClient(app) as client:
        for i in range(10):
            r = client.post(
                "/api/channels/private/unlock",
                json={"pin": "wrong"},
                headers={"X-Forwarded-For": "203.0.113.9"},
            )
            assert r.status_code == 401, f"attempt {i+1}: {r.status_code}"

        blocked = client.post(
            "/api/channels/private/unlock",
            json={"pin": "998877"},
            headers={"X-Forwarded-For": "203.0.113.9"},
        )
        assert blocked.status_code == 429
        assert "Retry-After" in blocked.headers

        # Different IP still succeeds
        ok = client.post(
            "/api/channels/private/unlock",
            json={"pin": "998877"},
            headers={"X-Forwarded-For": "198.51.100.4"},
        )
        assert ok.status_code == 200


def test_password_change_invalidates_old_cookies_and_remove_makes_public(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path, default_private_pin="old-pin"))
    with TestClient(app) as browser_a, TestClient(app) as browser_b:
        # Both browsers unlock Private with the initial password
        unlock(browser_a, "private", "old-pin")
        unlock(browser_b, "private", "old-pin")
        assert browser_a.get("/api/items?channel_id=private").status_code == 200
        assert browser_b.get("/api/items?channel_id=private").status_code == 200

        # Browser A changes the password -> stays unlocked itself
        chg = browser_a.patch("/api/channels/private", json={"pin": "new-pin-2026"})
        assert chg.status_code == 200
        assert browser_a.get("/api/items?channel_id=private").status_code == 200

        # Browser B's old cookie is automatically invalidated
        assert browser_b.get("/api/items?channel_id=private").status_code == 401
        with pytest.raises(Exception):
            with browser_b.websocket_connect("/ws/private") as ws_stale:
                ws_stale.receive_json()

        # Browser B unlocks with the new password
        assert browser_b.post("/api/channels/private/unlock", json={"pin": "old-pin"}).status_code == 401
        unlock(browser_b, "private", "new-pin-2026")
        assert browser_b.get("/api/items?channel_id=private").status_code == 200

        # Browser A removes the password -> channel becomes public for everyone (even cookie-less client)
        rm = browser_a.patch("/api/channels/private", json={"pin": None})
        assert rm.status_code == 200
        assert rm.json()["is_private"] is False

        fresh_client = TestClient(app)
        assert fresh_client.get("/api/items?channel_id=private").status_code == 200


def test_delete_channel_removes_files_and_updates_storage(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path))
    with TestClient(app) as client:
        ch = client.post("/api/channels", json={"name": "Temp Files", "pin": "temp123"}).json()
        payload = os.urandom(120_000)
        up = client.post(
            f"/api/uploads?channel_id={ch['id']}",
            files={"file": ("temp.bin", payload, "application/octet-stream")},
        )
        assert up.status_code == 201
        item = up.json()["item"]
        disk_path = app.state.settings.uploads_dir / item["file_path"]
        assert disk_path.is_file()
        assert client.get("/api/storage").json()["used_bytes"] >= len(payload)

        # Locked browser cannot delete the channel
        locked = TestClient(app)
        assert locked.delete(f"/api/channels/{ch['id']}").status_code == 401
        assert disk_path.is_file()

        # Unlocked browser deletes channel -> removes DB items + disk files + reduces storage
        deleted = client.delete(f"/api/channels/{ch['id']}")
        assert deleted.status_code == 200
        assert deleted.json()["deleted_files"] == 1
        assert not disk_path.exists()
        assert deleted.json()["storage"]["used_bytes"] == 0
        assert all(c["id"] != ch["id"] for c in client.get("/api/channels").json()["channels"])


def test_items_crud_search_pin_and_share_target_public(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path))
    with TestClient(app) as client:
        r_text = client.post("/api/items", json={"channel_id": "public", "content": "Buy milk and coffee beans"})
        assert r_text.status_code == 201
        text_item = r_text.json()

        r_code = client.post(
            "/api/items",
            json={"channel_id": "public", "content": "def hello(name: str) -> str:\n    return f'hi {name}'\n"},
        )
        assert r_code.status_code == 201
        code_item = r_code.json()
        assert code_item["kind"] == "code"
        assert code_item["language"] == "python"

        r_link = client.post(
            "/api/items",
            json={"channel_id": "public", "content": "http://127.0.0.1:9999/notes", "title": "Local Bookmark"},
        )
        assert r_link.status_code == 201

        assert client.get("/api/items?channel_id=public&kind=text_code").json()["total"] == 2
        assert client.get("/api/items?channel_id=public&q=coffee").json()["total"] == 1
        assert client.get("/api/items?channel_id=public&q=Bookmark").json()["total"] == 1

        pinned = client.patch(f"/api/items/{code_item['id']}", json={"is_pinned": True})
        assert pinned.json()["is_pinned"] is True
        assert client.get("/api/items?channel_id=public&kind=pinned").json()["total"] == 1

        assert client.delete(f"/api/items/{text_item['id']}").status_code == 200
        assert client.get(f"/api/items/{text_item['id']}").status_code == 404

        # Share sheet works without auth and routes straight to Public
        shared = client.post(
            "/api/share-target",
            files=[
                ("title", (None, "Shared note")),
                ("text", (None, "Quick note from Android")),
                ("files", ("shot.png", b"\x89PNG\r\n\x1a\n1234", "image/png")),
            ],
            headers={"Accept": "application/json"},
        )
        assert shared.status_code == 201, shared.text
        assert shared.json()["channel_id"] == "public"
        assert len(shared.json()["items"]) == 2


def test_streaming_upload_sha256_and_range_download(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path))
    payload = os.urandom(350_000)
    expected_sha = hashlib.sha256(payload).hexdigest()

    with TestClient(app) as client:
        up = client.post(
            "/api/uploads?channel_id=public",
            files={"file": ("sample-video.mp4", payload, "video/mp4")},
        )
        assert up.status_code == 201, up.text
        item = up.json()["item"]
        assert item["sha256"] == expected_sha

        dl = client.get(f"/api/files/{item['id']}/download")
        assert dl.status_code == 200
        assert dl.headers.get("accept-ranges") == "bytes"
        assert hashlib.sha256(dl.content).hexdigest() == expected_sha

        mid = client.get(f"/api/files/{item['id']}/download", headers={"Range": "bytes=1024-4095"})
        assert mid.status_code == 206
        assert mid.content == payload[1024:4096]

        head_rng = client.head(f"/api/files/{item['id']}/download", headers={"Range": "bytes=0-99"})
        assert head_rng.status_code == 206
        assert head_rng.headers.get("content-length") == "100"

        bad = client.get(
            f"/api/files/{item['id']}/download",
            headers={"Range": f"bytes={len(payload) + 10}-{len(payload) + 100}"},
        )
        assert bad.status_code == 416

        code_up = client.post(
            "/api/uploads?channel_id=public",
            files={"file": ("script.py", b"print('hello')\n", "text/x-python")},
        )
        preview = client.get(f"/api/files/{code_up.json()['item']['id']}/content")
        assert preview.status_code == 200
        assert preview.json()["language"] == "python"


@pytest.mark.asyncio
async def test_storage_eviction_global_across_channels_preserves_pinned(tmp_path: Path) -> None:
    cap_bytes = 10_000
    settings = make_settings(
        tmp_path,
        max_storage_gb=cap_bytes / (1024**3),
        retention_days=7,
    )
    app = create_app(settings)

    with TestClient(app):
        db = app.state.db
        storage = app.state.storage
        now = datetime.now(timezone.utc)

        async def add_file(item_id: str, channel_id: str, size: int, age_days: int, pinned: bool) -> Path:
            rel = f"{item_id}.bin"
            p = settings.uploads_dir / rel
            p.write_bytes(b"x" * size)
            created_at = (now - timedelta(days=age_days)).isoformat(timespec="microseconds")
            await db.create_item(
                item_id=item_id,
                channel_id=channel_id,
                kind="file",
                title=rel,
                file_path=rel,
                original_filename=rel,
                mime_type="application/octet-stream",
                size_bytes=size,
                is_pinned=pinned,
                created_at=created_at,
            )
            return p

        p_priv_pinned = await add_file("priv-pinned", "private", 2500, age_days=30, pinned=True)
        p_pub_old = await add_file("pub-old", "public", 1000, age_days=10, pinned=False)
        p_priv_oldest = await add_file("priv-oldest", "private", 2500, age_days=3, pinned=False)
        p_pub_mid = await add_file("pub-mid", "public", 2500, age_days=2, pinned=False)
        p_pub_newest = await add_file("pub-newest", "public", 2000, age_days=1, pinned=False)

        res = await storage.run_eviction()
        deleted = set(res["deleted_ids"])

        assert "priv-pinned" not in deleted and p_priv_pinned.exists()
        assert "pub-old" in deleted and not p_pub_old.exists()
        assert "priv-oldest" in deleted and not p_priv_oldest.exists()
        assert "pub-newest" not in deleted and p_pub_newest.exists()
        assert res["storage"]["used_bytes"] < settings.max_storage_bytes * 0.70
        assert p_pub_mid is not None


def test_websocket_channel_isolation_and_clipboard_sync(tmp_path: Path) -> None:
    app = create_app(make_settings(tmp_path, default_private_pin="1234"))
    with TestClient(app) as client:
        # Locked private WebSocket refused
        with pytest.raises(Exception):
            with client.websocket_connect("/ws/private") as ws_bad:
                ws_bad.receive_json()

        unlock(client, "private", "1234")
        with (
            client.websocket_connect("/ws/public") as ws_pub1,
            client.websocket_connect("/ws/public") as ws_pub2,
            client.websocket_connect("/ws/private") as ws_priv,
        ):
            assert ws_pub1.receive_json()["channel_id"] == "public"
            assert ws_pub2.receive_json()["channel_id"] == "public"
            assert ws_priv.receive_json()["channel_id"] == "private"

            # Clipboard edit on Public syncs to ws_pub2 and NOT ws_priv
            ws_pub1.send_json(
                {"type": "clipboard_update", "content": "public scratch", "clientId": "tab-1"}
            )
            ack_pub = ws_pub1.receive_json()
            assert ack_pub["type"] == "clipboard_ack"
            assert ack_pub["content"] == "public scratch"

            pushed_pub = ws_pub2.receive_json()
            assert pushed_pub["type"] == "clipboard_updated"
            assert pushed_pub["content"] == "public scratch"
            assert pushed_pub["channel_id"] == "public"

            # Send a ping on private channel — the next message MUST be pong, NOT the public clipboard update!
            ws_priv.send_json({"type": "ping"})
            assert ws_priv.receive_json()["type"] == "pong"

            # Update private clipboard
            ws_priv.send_json(
                {"type": "clipboard_update", "content": "private scratch", "clientId": "tab-priv"}
            )
            ack_priv = ws_priv.receive_json()
            assert ack_priv["type"] == "clipboard_ack"
            assert ack_priv["content"] == "private scratch"

            # Confirm public socket receives pong, NOT private clipboard update
            ws_pub1.send_json({"type": "ping"})
            assert ws_pub1.receive_json()["type"] == "pong"

        assert client.get("/api/clipboard?channel_id=public").json()["content"] == "public scratch"
        assert client.get("/api/clipboard?channel_id=private").json()["content"] == "private scratch"
