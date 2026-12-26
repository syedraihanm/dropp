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

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm not found. Install Node.js 20+ or load nvm." >&2
  exit 1
fi

# 1. Python environment & backend dependencies
VENV_DIR="$ROOT_DIR/.venv"
if command -v uv >/dev/null 2>&1; then
  echo "==> Setting up Python venv with uv..."
  [ -d "$VENV_DIR" ] || uv venv "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" -r "$ROOT_DIR/backend/requirements.txt"
else
  echo "==> Setting up Python venv with python3 -m venv..."
  [ -d "$VENV_DIR" ] || python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install -r "$ROOT_DIR/backend/requirements.txt"
fi

# 2. Frontend install & production build
echo "==> Building frontend into frontend/dist..."
cd "$ROOT_DIR/frontend"
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi
npm run build

echo ""
echo "Build complete!"
echo "Start production server on a single port with:"
echo "  cd \"$ROOT_DIR/backend\" && \"$VENV_DIR/bin/uvicorn\" app.main:app --host 0.0.0.0 --port \${PORT:-8000}"
