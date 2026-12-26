#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# Load nvm if node/npm are not on PATH
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    # shellcheck source=/dev/null
    source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  fi
fi

# Ensure .env exists for local dev defaults
if [ ! -f "$ROOT_DIR/.env" ] && [ -f "$ROOT_DIR/.env.example" ]; then
  cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
  echo "Created .env from .env.example (default APP_PIN=123456)"
fi

# Ensure Python venv exists
VENV_DIR="$ROOT_DIR/.venv"
if [ ! -d "$VENV_DIR" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv "$VENV_DIR"
    uv pip install --python "$VENV_DIR/bin/python" -r "$ROOT_DIR/backend/requirements.txt"
  else
    python3 -m venv "$VENV_DIR"
    "$VENV_DIR/bin/pip" install --upgrade pip
    "$VENV_DIR/bin/pip" install -r "$ROOT_DIR/backend/requirements.txt"
  fi
fi

# Ensure frontend dependencies exist
if [ ! -d "$ROOT_DIR/frontend/node_modules" ]; then
  (cd "$ROOT_DIR/frontend" && npm install)
fi

BACKEND_PORT="${PORT:-8000}"

cleanup() {
  trap - INT TERM EXIT
  if [ -n "${BACK_PID:-}" ]; then kill "$BACK_PID" 2>/dev/null || true; fi
  if [ -n "${FRONT_PID:-}" ]; then kill "$FRONT_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "Starting Drop backend on http://127.0.0.1:${BACKEND_PORT} ..."
(
  cd "$ROOT_DIR/backend"
  exec "$VENV_DIR/bin/uvicorn" app.main:app --host 127.0.0.1 --port "$BACKEND_PORT" --reload
) &
BACK_PID=$!

echo "Starting Vite frontend on http://127.0.0.1:5173 ..."
(
  cd "$ROOT_DIR/frontend"
  exec npm run dev -- --host 127.0.0.1 --port 5173
) &
FRONT_PID=$!

wait "$BACK_PID" "$FRONT_PID"
