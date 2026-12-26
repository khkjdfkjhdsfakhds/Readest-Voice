#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${KOODO_TTS_TARGET_DIR:-$HOME/.local/share/koodo-local-tts}"
RESTART_LAUNCHD=0
LAUNCHD_LABEL="com.local.koodo-mlx-tts"

usage() {
  cat <<'EOF'
Usage: deploy.sh [--target <dir>] [--restart]

Syncs the in-repo local MLX TTS hub (server.py + hub/) into the runtime target
directory (default: ~/.local/share/koodo-local-tts) while preserving:
  - hf_cache/
  - voices/
  - .venv/
  - credentials.json
  - server.log / server.err.log

Options:
  --target <dir>   Target runtime directory (or pass as positional arg)
  --restart        Restart macOS LaunchAgent com.local.koodo-mlx-tts after sync
  -h, --help       Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { echo "Error: --target requires a directory argument" >&2; exit 2; }
      TARGET_DIR="$2"
      shift 2
      ;;
    --restart)
      RESTART_LAUNCHD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      TARGET_DIR="$1"
      shift
      ;;
  esac
done

mkdir -p "$TARGET_DIR" "$TARGET_DIR/hub"

# Deploy entrypoint atomically via temp file
TMP_SERVER="$TARGET_DIR/.server.py.tmp.$$"
cp "$SRC_DIR/server.py" "$TMP_SERVER"
chmod 755 "$TMP_SERVER"
mv -f "$TMP_SERVER" "$TARGET_DIR/server.py"

# Deploy example credentials template (never touches real credentials.json)
if [[ -f "$SRC_DIR/credentials.json.example" ]]; then
  cp "$SRC_DIR/credentials.json.example" "$TARGET_DIR/credentials.json.example"
fi

# Cleanly sync hub/ package modules without touching sibling user directories
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='*.pyo' \
    --exclude='.DS_Store' \
    "$SRC_DIR/hub/" "$TARGET_DIR/hub/"
else
  rm -rf "$TARGET_DIR/hub"
  mkdir -p "$TARGET_DIR/hub"
  cp -R "$SRC_DIR/hub/"* "$TARGET_DIR/hub/"
  find "$TARGET_DIR/hub" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
  find "$TARGET_DIR/hub" -name '*.pyc' -delete 2>/dev/null || true
fi

echo "Deployed local-tts-hub to $TARGET_DIR (preserved hf_cache/, voices/, .venv/, credentials.json, logs)"

if [[ "$RESTART_LAUNCHD" -eq 1 ]]; then
  UID_NUM="$(id -u)"
  echo "Restarting LaunchAgent gui/$UID_NUM/$LAUNCHD_LABEL ..."
  launchctl kickstart -k "gui/$UID_NUM/$LAUNCHD_LABEL"
fi
