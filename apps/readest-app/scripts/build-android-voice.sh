#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd)"
GEN_ANDROID="$APP_DIR/src-tauri/gen/android"
OUT_DIR="$REPO_ROOT/target/android-voice"

REINIT=0
ABI_TARGETS=("aarch64")
RUN_INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --reinit) REINIT=1 ;;
    --install) RUN_INSTALL=1 ;;
    --x86_64) ABI_TARGETS=("x86_64") ;;
    --universal) ABI_TARGETS=("aarch64" "armv7" "x86_64") ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ -z "${JAVA_HOME:-}" ]]; then
  for candidate in \
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
    "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home"; do
    if [[ -x "$candidate/bin/java" ]]; then
      export JAVA_HOME="$candidate"
      break
    fi
  done
fi
if [[ -z "${JAVA_HOME:-}" || ! -x "$JAVA_HOME/bin/java" ]]; then
  echo "Error: Java 17 JDK not found. Set JAVA_HOME or install openjdk@17." >&2
  exit 1
fi

export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-$ANDROID_HOME}"
if [[ ! -d "$ANDROID_HOME" ]]; then
  echo "Error: ANDROID_HOME directory missing: $ANDROID_HOME" >&2
  exit 1
fi

if [[ -z "${NDK_HOME:-}" ]]; then
  if [[ -d "$ANDROID_HOME/ndk/28.2.13676358" ]]; then
    export NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
  else
    NDK_LATEST="$(ls -1d "$ANDROID_HOME/ndk"/* 2>/dev/null | sort -V | tail -n 1 || true)"
    export NDK_HOME="$NDK_LATEST"
  fi
fi
if [[ -z "${NDK_HOME:-}" || ! -d "$NDK_HOME" ]]; then
  echo "Error: Android NDK not found under $ANDROID_HOME/ndk" >&2
  exit 1
fi
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$NDK_HOME}"

BUILD_TOOLS_DIR="$(ls -1d "$ANDROID_HOME/build-tools"/* 2>/dev/null | sort -V | tail -n 1 || true)"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:${BUILD_TOOLS_DIR:+$BUILD_TOOLS_DIR:}$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"

ensure_rust_target() {
  local target_triple="$1"
  if ! rustup target list --installed | grep -qx "$target_triple"; then
    echo "Installing Rust Android target: $target_triple"
    rustup target add "$target_triple"
  fi
}

for abi in "${ABI_TARGETS[@]}"; do
  case "$abi" in
    aarch64) ensure_rust_target "aarch64-linux-android" ;;
    armv7) ensure_rust_target "armv7-linux-androideabi" ;;
    x86_64) ensure_rust_target "x86_64-linux-android" ;;
    i686) ensure_rust_target "i686-linux-android" ;;
  esac
done

KEYSTORE_DIR="$HOME/.local/share/readest-voice"
KEYSTORE_PATH="$KEYSTORE_DIR/readest-voice-android.jks"
KEYSTORE_PROPS="$KEYSTORE_DIR/android-keystore.properties"
if [[ ! -f "$KEYSTORE_PATH" || ! -f "$KEYSTORE_PROPS" ]]; then
  mkdir -p "$KEYSTORE_DIR"
  chmod 700 "$KEYSTORE_DIR"
  if [[ ! -f "$KEYSTORE_PATH" ]]; then
    KEY_PASS="$(openssl rand -hex 16)"
    "$JAVA_HOME/bin/keytool" -genkeypair -v \
      -keystore "$KEYSTORE_PATH" \
      -alias "readest-voice" \
      -keyalg RSA \
      -keysize 2048 \
      -validity 10000 \
      -storepass "$KEY_PASS" \
      -keypass "$KEY_PASS" \
      -dname "CN=Readest Voice Local, OU=Personal, O=Readest Voice, L=Local, ST=Local, C=CN"
    chmod 600 "$KEYSTORE_PATH"
    umask 077
    cat > "$KEYSTORE_PROPS" <<EOF
keyAlias=readest-voice
password=$KEY_PASS
storeFile=$KEYSTORE_PATH
EOF
    chmod 600 "$KEYSTORE_PROPS"
  else
    echo "Error: $KEYSTORE_PATH exists but $KEYSTORE_PROPS is missing." >&2
    exit 1
  fi
fi

cd "$APP_DIR"

BACKUP_DIR=""
RESTORE_TRACKED=0
MANIFEST_FILE="$GEN_ANDROID/app/src/main/AndroidManifest.xml"
MANIFEST_BACKUP=""
MANIFEST_RESTORE=0

restore_tracked_files() {
  if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
    while IFS= read -r relpath; do
      [[ -n "$relpath" ]] || continue
      local bak_file="$BACKUP_DIR/$relpath"
      if [[ -f "$bak_file" ]]; then
        mkdir -p "$REPO_ROOT/$(dirname "$relpath")"
        cp -p "$bak_file" "$REPO_ROOT/$relpath"
      fi
    done < <(cd "$BACKUP_DIR" && find . -type f | sed 's|^\./||')
  fi
}

cleanup_all() {
  if [[ "$RESTORE_TRACKED" -eq 1 ]]; then
    restore_tracked_files
    RESTORE_TRACKED=0
  fi
  if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
    rm -rf "$BACKUP_DIR"
    BACKUP_DIR=""
  fi
  if [[ "$MANIFEST_RESTORE" -eq 1 && -n "$MANIFEST_BACKUP" && -f "$MANIFEST_BACKUP" ]]; then
    cp -p "$MANIFEST_BACKUP" "$MANIFEST_FILE"
    MANIFEST_RESTORE=0
  fi
  if [[ -n "$MANIFEST_BACKUP" && -f "$MANIFEST_BACKUP" ]]; then
    rm -f "$MANIFEST_BACKUP"
    MANIFEST_BACKUP=""
  fi
}

trap cleanup_all EXIT

if [[ "$REINIT" -eq 1 || ! -x "$GEN_ANDROID/gradlew" || ! -f "$GEN_ANDROID/app/tauri.build.gradle.kts" ]]; then
  echo "Initializing generated Android Gradle scaffolding (preserving tracked files)..."
  BACKUP_DIR="$(mktemp -d /tmp/readest-voice-android-tracked.XXXXXX)"

  while IFS= read -r relpath; do
    [[ -n "$relpath" ]] || continue
    src_file="$REPO_ROOT/$relpath"
    if [[ -f "$src_file" ]]; then
      mkdir -p "$BACKUP_DIR/$(dirname "$relpath")"
      cp -p "$src_file" "$BACKUP_DIR/$relpath"
    fi
  done < <(git -C "$REPO_ROOT" ls-files apps/readest-app/src-tauri/gen/android apps/readest-app/src-tauri/icons)

  RESTORE_TRACKED=1
  pnpm tauri android init
  pnpm tauri icon "$REPO_ROOT/data/icons/readest-book.png"
  restore_tracked_files
  RESTORE_TRACKED=0
  rm -rf "$BACKUP_DIR"
  BACKUP_DIR=""
fi

STRINGS_XML="$GEN_ANDROID/app/src/main/res/values/strings.xml"
mkdir -p "$(dirname "$STRINGS_XML")"
python3 - "$STRINGS_XML" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

path = Path(sys.argv[1])
if path.exists():
    try:
        tree = ET.parse(path)
        root = tree.getroot()
    except ET.ParseError:
        root = ET.Element("resources")
        tree = ET.ElementTree(root)
else:
    root = ET.Element("resources")
    tree = ET.ElementTree(root)

desired = {
    "app_name": "Readest Voice",
    "main_activity_title": "Readest Voice",
}
existing = {}
for child in root.findall("string"):
    name = child.get("name")
    if name:
        existing[name] = child

for name, text in desired.items():
    if name in existing:
        existing[name].text = text
    else:
        el = ET.SubElement(root, "string", {"name": name})
        el.text = text

ET.indent(tree, space="    ")
tree.write(path, encoding="utf-8", xml_declaration=True)
PY

TARGET_FLAGS=()
for abi in "${ABI_TARGETS[@]}"; do
  TARGET_FLAGS+=("-t" "$abi")
done

export ORG_GRADLE_PROJECT_voiceAppLocal=true
export READEST_VOICE_KEYSTORE_PROPERTIES="$KEYSTORE_PROPS"
export NEXT_PUBLIC_VOICE_APP_LOCAL=true
export NEXT_PUBLIC_DISABLE_UPDATER=true
export READEST_DISABLE_UPDATER=1

MANIFEST_BACKUP="$(mktemp /tmp/readest-voice-manifest.XXXXXX)"
cp -p "$MANIFEST_FILE" "$MANIFEST_BACKUP"
MANIFEST_RESTORE=1

echo "Building Readest Voice Android APK (targets: ${ABI_TARGETS[*]})..."
pnpm exec dotenv \
  -v NEXT_PUBLIC_VOICE_APP_LOCAL=true \
  -v NEXT_PUBLIC_DISABLE_UPDATER=true \
  -v READEST_DISABLE_UPDATER=1 \
  -e .env.tauri -- \
  pnpm tauri android build --apk "${TARGET_FLAGS[@]}" --config src-tauri/tauri.android-voice.conf.json

cp -p "$MANIFEST_BACKUP" "$MANIFEST_FILE"
MANIFEST_RESTORE=0
rm -f "$MANIFEST_BACKUP"
MANIFEST_BACKUP=""

APK_DIR="$GEN_ANDROID/app/build/outputs/apk"
BUILT_APK="$(find "$APK_DIR" -name '*-release.apk' -type f | head -n 1 || true)"
if [[ -z "$BUILT_APK" || ! -f "$BUILT_APK" ]]; then
  echo "Error: Signed release APK not found under $APK_DIR" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
if [[ "${#ABI_TARGETS[@]}" -eq 1 && "${ABI_TARGETS[0]}" == "aarch64" ]]; then
  OUT_APK="$OUT_DIR/Readest-Voice-arm64.apk"
elif [[ "${#ABI_TARGETS[@]}" -eq 1 ]]; then
  OUT_APK="$OUT_DIR/Readest-Voice-${ABI_TARGETS[0]}.apk"
else
  OUT_APK="$OUT_DIR/Readest-Voice-universal.apk"
fi
cp -f "$BUILT_APK" "$OUT_APK"

if command -v apksigner >/dev/null 2>&1; then
  echo "Verifying APK signature..."
  apksigner verify --print-certs "$OUT_APK"
fi

if command -v aapt2 >/dev/null 2>&1; then
  echo "Verifying APK package metadata..."
  BADGING="$(aapt2 dump badging "$OUT_APK")"
  echo "$BADGING" | grep -E "^(package:|application-label:|native-code:)"
  if ! echo "$BADGING" | grep -q "package: name='com.readest.voice.local'"; then
    echo "Error: APK package name mismatch!" >&2
    exit 1
  fi
  if ! echo "$BADGING" | grep -q "application-label:'Readest Voice'"; then
    echo "Error: APK application-label mismatch!" >&2
    exit 1
  fi
fi

echo "Built signed APK: $OUT_APK"
ls -lh "$OUT_APK"
shasum -a 256 "$OUT_APK"

if [[ "$RUN_INSTALL" -eq 1 ]]; then
  adb install -r "$OUT_APK"
fi
