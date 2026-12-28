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
if choose_identity "$second" "$first"; then fail 'A different single identity matched an installed certificate'; fi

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
  printf 'Executable=%s/Contents/MacOS/fixture\n' "$3"
  printf '# designated => cdhash H"%s"\n' "$first"
}
if verify_signature fake.app "$first"; then fail 'Ad-hoc designated requirement accepted'; fi

# Run the upgrade preflight against a temporary installed bundle. The build,
# identity creation, and staging paths are tripwires for both failure cases.
plutil -replace CFBundleIdentifier -string "$BUNDLE_ID" "$test_dir/fixture.app/Contents/Info.plist"
cp "$test_dir/fixture.app/Contents/Info.plist" "$test_dir/original.plist"
touch "$test_dir/login.keychain-db"
(
  export TMPDIR="$test_dir"
  codesign() { touch "${2#*=}"0; }
  openssl() { printf 'sha1 Fingerprint=%s\n' "$first"; }
  check "$(leaf_hash "$test_dir/fixture.app")" "$first"
  [[ -z $(find "$test_dir" -maxdepth 1 -type d -name 'readest-voice-cert.*' -print) ]] ||
    fail 'Certificate extraction left a temporary directory behind'
)
for installed_cert in '' "$first"; do
  if (
    DEST_APP="$test_dir/fixture.app"
    SOURCE_APP="$test_dir/absent.app"
    KEYCHAIN="$test_dir/login.keychain-db"
    LSREGISTER=/usr/bin/true PBS=/usr/bin/true
    codesign() {
      printf 'Executable=%s/Contents/MacOS/fixture\n' "$3"
      printf 'designated => identifier "%s" and certificate leaf = H"%s"\n' "$BUNDLE_ID" "$first"
    }
    leaf_hash() { [[ -n "$installed_cert" ]] && printf '%s\n' "$installed_cert"; }
    find_identities() { printf '%s\n' "$second"; }
    create_identity() { touch "$test_dir/identity-created"; }
    pnpm() { touch "$test_dir/upgrade-built"; }
    ditto() { touch "$test_dir/upgrade-staged"; }
    main
  ) > "$test_dir/preflight.log" 2>&1; then
    fail 'Invalid installed signing identity was accepted'
  fi
  if [[ -z "$installed_cert" ]]; then
    grep -Fq 'no readable leaf signing certificate' "$test_dir/preflight.log"
  else
    grep -Fq "signing identity ($first) is missing" "$test_dir/preflight.log"
  fi
  [[ ! -e "$test_dir/identity-created" && ! -e "$test_dir/upgrade-built" && ! -e "$test_dir/upgrade-staged" ]] ||
    fail 'Upgrade preflight performed a side effect'
  cmp "$test_dir/original.plist" "$test_dir/fixture.app/Contents/Info.plist"
done

check "$(designated_requirement first.app)" "$(designated_requirement second.app)"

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
printf 'PASS install script identity, bundle, no-build, signature, upgrade fail-fast and rollback checks\n'
