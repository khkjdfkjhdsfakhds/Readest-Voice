#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
target=aarch64-pc-windows-msvc
config=src-tauri/tauri.windows-voice.conf.json
runner=()
check=()

export NEXT_PUBLIC_VOICE_APP_LOCAL=true
export NEXT_PUBLIC_DISABLE_UPDATER=true
export READEST_DISABLE_UPDATER=1
export SENTRY_DSN=''

if [[ "$(uname -s)" == Darwin ]]; then
  export READEST_WINDOWS_LLVM_BIN=/opt/homebrew/opt/llvm/bin
  export PATH="$READEST_WINDOWS_LLVM_BIN:/opt/homebrew/opt/lld/bin:/opt/homebrew/bin:$PATH"
  for tool in clang clang-cl llvm-ar llvm-rc lld-link ld64.lld makensis cargo-xwin; do
    if ! command -v "$tool" >/dev/null; then
      printf 'Missing Windows cross-build tool: %s\n' "$tool" >&2
      exit 1
    fi
  done

  wrappers="$(mktemp -d "${TMPDIR:-/tmp}/readest-windows-voice.XXXXXXXX")"
  trap 'rm -rf -- "$wrappers"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  # ring's ARM64 assembly uses clang's GNU driver, which expects -isystem.
  cat > "$wrappers/clang" <<'CLANG'
#!/usr/bin/env bash
set -euo pipefail
args=()
for arg in "$@"; do
  case "$arg" in
    /imsvc) args+=(-isystem) ;;
    /imsvc*) args+=(-isystem "${arg#/imsvc}") ;;
    *) args+=("$arg") ;;
  esac
done
exec "$READEST_WINDOWS_LLVM_BIN/clang" ${args[@]+"${args[@]}"}
CLANG

  # turso_sdk_kit uses Microsoft's rc.exe argument syntax and absolute paths.
  cat > "$wrappers/rc.exe" <<'RC'
#!/usr/bin/env bash
set -euo pipefail
args=()
inputs=()
while (( $# )); do
  case "$1" in
    /nologo|/NOLOGO) ;;
    /fo|/FO) args+=(-FO "$2"); shift ;;
    /fo*|/FO*) args+=(-FO "${1:3}") ;;
    *) inputs+=("$1") ;;
  esac
  shift
done
exec "$READEST_WINDOWS_LLVM_BIN/llvm-rc" ${args[@]+"${args[@]}"} -- "${inputs[@]}"
RC

  # macOS still links host-side Rust build tools and proc macros. Use Mach-O
  # LLD for those, leaving the Windows linker selection to cargo-xwin.
  cat > "$wrappers/readest-apple-clang-lld" <<'HOST_LINKER'
#!/usr/bin/env bash
exec /usr/bin/clang -fuse-ld=/opt/homebrew/opt/lld/bin/ld64.lld "$@"
HOST_LINKER

  chmod +x "$wrappers/clang" "$wrappers/rc.exe" "$wrappers/readest-apple-clang-lld"
  export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER="${CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER:-readest-apple-clang-lld}"
  export PATH="$wrappers:$PATH"
  runner=(--runner cargo-xwin)
  check=(xwin)
fi

if [[ "${1:-}" == --check && $# == 1 ]]; then
  export TAURI_CONFIG="$(cat "$config")"
  cd src-tauri
  cargo ${check[@]+"${check[@]}"} check --locked --tests --target "$target"
  exit
fi
if (( $# )); then
  printf 'Usage: %s [--check]\n' "$0" >&2
  exit 2
fi

pnpm exec dotenv -e .env.tauri -- tauri build --target "$target" \
  --config "$config" \
  ${runner[@]+"${runner[@]}"} -- --locked
