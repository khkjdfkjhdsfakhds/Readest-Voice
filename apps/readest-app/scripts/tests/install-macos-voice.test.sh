#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/../install-macos-voice.sh"
first=0123456789ABCDEF0123456789ABCDEF01234567
second=ABCDEF0123456789ABCDEF0123456789ABCDEF01
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/rv-install-test.XXXXXX")
trap 'rm -rf -- "$test_dir"' EXIT

check() { [[ "$1" == "$2" ]] || fail "Expected $2, got $1"; }
identity_hashes > "$test_dir/parsed" <<FIXTURE
  1) $first "$CERT_NAME" (CSSMERR_TP_NOT_TRUSTED)
  2) $first "$CERT_NAME"
  3) $second "Someone Else" ("$CERT_NAME")
  4) $second "$CERT_NAME extra"
  5) Z123456789ABCDEF0123456789ABCDEF01234567 "$CERT_NAME"
  6) 01234 "$CERT_NAME"
FIXTURE
check "$(cat "$test_dir/parsed")" "$first"
check "$(choose_identity "$first" '')" "$first"
check "$(choose_identity "$(printf '%s\n%s' "$first" "$second")" "$second")" "$second"
if choose_identity "$(printf '%s\n%s' "$first" "$second")" ''; then fail 'Ambiguous identities accepted'; fi
check "$(printf 'designated => identifier "com.readest.voice.local" and certificate leaf = H"%s"\n' "$first" | requirement_hash)" "$first"
check "$(printf 'designated => cdhash H"%s"\n' "$first" | requirement_hash)" ''

mkdir -p "$test_dir/fixture.app/Contents/MacOS"
printf '#!/bin/bash\n' > "$test_dir/fixture.app/Contents/MacOS/fixture"
chmod +x "$test_dir/fixture.app/Contents/MacOS/fixture"
cat > "$test_dir/fixture.app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.other</string><key>CFBundleExecutable</key><string>fixture</string></dict></plist>
PLIST
if (validate_bundle "$test_dir/fixture.app") 2>/dev/null; then fail 'Wrong bundle ID accepted'; fi
codesign() {
  if [[ "$1" == --verify ]]; then return 0; fi
  printf 'designated => cdhash H"%s"\n' "$first"
}
if verify_signature fake.app "$first"; then fail 'Ad-hoc designated requirement accepted'; fi
# A missing source after --no-build must not invoke pnpm or touch the keychain.
(
  SOURCE_APP="$test_dir/absent.app"
  pnpm() { touch "$test_dir/pnpm-called"; }
  main --no-build
) >/dev/null 2>&1 && fail 'Missing source bundle accepted'
[[ ! -e "$test_dir/pnpm-called" ]] || fail '--no-build invoked pnpm'
# Exercise the EXIT transaction with a failed installation and a simulated swap.
(
  stage="$test_dir/stage"
  DEST_APP="$test_dir/dest"
  mkdir -p "$stage/Readest Voice.app" "$DEST_APP"
  printf 'original' > "$stage/Readest Voice.app/version"
  printf 'new' > "$DEST_APP/version"
  sign_tmp='' installed=yes had_previous=yes LSREGISTER=/usr/bin/true PBS=/usr/bin/true
  swap_bundles() { mv "$2" "$stage/failed"; mv "$1" "$2"; }
  trap cleanup EXIT
  exit 1
) && fail 'Rollback unexpectedly reported success'
check "$(cat "$test_dir/dest/version")" original
printf 'PASS install script identity, bundle, no-build, signature and rollback checks\n'
