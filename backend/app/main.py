from __future__ import annotations

import asyncio
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .auth import LoginRateLimiter
from .config import Settings, load_settings
from .db import Database
from .routes_channels import router as channels_router
from .routes_items import router as items_router
from .routes_upload import router as upload_router
from .storage import StorageManager, eviction_loop
from .ws import ConnectionManager, router as ws_router

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("drop")


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        cfg.data_dir.mkdir(parents=True, exist_ok=True)
        cfg.uploads_dir.mkdir(parents=True, exist_ok=True)

        db = Database(cfg.db_path, default_private_pin=cfg.default_private_pin)
        await db.connect()

        ws_manager = ConnectionManager()
        storage = StorageManager(cfg, db, ws_manager)
        rate_limiter = LoginRateLimiter(
            max_attempts=cfg.rate_limit_max_attempts,
            window_seconds=cfg.rate_limit_window_seconds,
        )

        app.state.settings = cfg
        app.state.db = db
        app.state.ws_manager = ws_manager
        app.state.storage = storage
        app.state.rate_limiter = rate_limiter
        app.state.bg_tasks = set()
        app.state.started_at = time.monotonic()

        eviction_task = asyncio.create_task(eviction_loop(storage))
        logger.info(
            "Drop ready (data=%s, max=%.2f GiB, retention=%dd, dist=%s)",
            cfg.data_dir,
            cfg.max_storage_gb,
            cfg.retention_days,
            cfg.frontend_dist_dir,
        )
        try:
            yield
        finally:
            eviction_task.cancel()
            try:
                await eviction_task
            except asyncio.CancelledError:
                pass
            for task in list(app.state.bg_tasks):
                task.cancel()
            if app.state.bg_tasks:
                await asyncio.gather(*app.state.bg_tasks, return_exceptions=True)
            await ws_manager.close_all()
            await db.close()
            logger.info("Drop shut down cleanly")

    app = FastAPI(title="Drop", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def add_security_headers(request: Request, call_next):  # type: ignore[no-untyped-def]
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        if request.url.path == "/sw.js":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Service-Worker-Allowed"] = "/"
        elif request.url.path == "/manifest.json":
            response.headers["Cache-Control"] = "no-cache"
        return response

    app.include_router(channels_router)
    app.include_router(items_router)
    app.include_router(upload_router)
    app.include_router(ws_router)

    dist_dir: Path = cfg.frontend_dist_dir
    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str):  # type: ignore[no-untyped-def]
        if full_path.startswith("api/") or full_path == "api" or full_path.startswith("ws/") or full_path == "ws":
            return JSONResponse({"detail": "Not found"}, status_code=404)

        if not dist_dir.is_dir():
            return JSONResponse(
                {"detail": "Frontend build not found. Run ./scripts/build.sh first."},
                status_code=503,
            )

        if full_path:
            base = dist_dir.resolve()
            candidate = (base / full_path).resolve()
            try:
                candidate.relative_to(base)
                if candidate.is_file():
                    return FileResponse(str(candidate))
            except ValueError:
                return JSONResponse({"detail": "Not found"}, status_code=404)

        index_file = dist_dir / "index.html"
        if index_file.is_file():
            return FileResponse(str(index_file), headers={"Cache-Control": "no-cache"})
        return JSONResponse({"detail": "index.html missing"}, status_code=503)

    return app


app = create_app()
