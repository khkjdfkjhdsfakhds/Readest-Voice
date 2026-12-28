#!/bin/bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SOURCE_APP="$ROOT/target/release/bundle/macos/Readest Voice.app"
DEST_APP="/Applications/Readest Voice.app"
BUNDLE_ID=com.readest.voice.local
CERT_NAME='Readest Voice Local Signing'
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
PBS=/System/Library/CoreServices/pbs

fail() { printf '%s\n' "$*" >&2; exit 1; }

identity_hashes() {
  awk -v name="\"$CERT_NAME\"" '
    $2 ~ /^[0-9A-Fa-f]+$/ && length($2) == 40 {
      rest = $0
      sub(/^[^\"]*/, "", rest)
      closing = index(substr(rest, 2), "\"")
      if (closing && substr(rest, 1, closing + 1) == name) print toupper($2)
    }' | sort -u
}

find_identities() {
  local output
  output=$(security find-identity -p codesigning "$KEYCHAIN") || return 1
  if [[ -n "${1-}" ]]; then
    printf '%s\n' "$output" | awk -v hash="$1" 'toupper($2) == hash { print hash }' | sort -u
    return
  fi
  printf '%s\n' "$output" | identity_hashes
}

designated_requirement() { codesign -dr - "$1" 2>&1 | sed '/^Executable=/d'; }

choose_identity() {
  local identities=$1 installed_hash=$2
  if [[ -n "$installed_hash" ]]; then
    printf '%s\n' "$identities" | grep -Fx -- "$installed_hash"
  elif [[ -n "$identities" && "$identities" != *$'\n'* ]]; then
    printf '%s\n' "$identities"
  else
    return 1
  fi
}

leaf_hash() (
  local app=$1
  cert_dir=$(mktemp -d "${TMPDIR:-/tmp}/readest-voice-cert.XXXXXX") || exit 1
  trap 'rm -rf -- "$cert_dir"' EXIT
  codesign -d --extract-certificates="$cert_dir/cert" "$app" >/dev/null 2>&1 || exit 1
  openssl x509 -inform DER -in "$cert_dir/cert0" -noout -fingerprint -sha1 2>/dev/null |
    sed -E 's/.*=//;s/://g' | tr '[:lower:]' '[:upper:]' | grep -Ex '[0-9A-F]{40}'
)

bundle_id() { plutil -extract CFBundleIdentifier raw "$1/Contents/Info.plist"; }

validate_bundle() {
  local app=$1 plist="$1/Contents/Info.plist" executable
  [[ -d "$app" && ! -L "$app" && -f "$plist" ]] || fail "Invalid app bundle: $app"
  [[ $(bundle_id "$app") == "$BUNDLE_ID" ]] || fail "Unexpected bundle ID: $app"
  executable=$(plutil -extract CFBundleExecutable raw "$plist")
  [[ -n "$executable" && "$executable" != */* && -x "$app/Contents/MacOS/$executable" ]] || fail "Missing app executable: $app"
}

verify_signature() {
  local app=$1 expected=$2 requirement
  codesign --verify --deep --strict --verbose=2 "$app" || return 1
  requirement=$(designated_requirement "$app") || return 1
  [[ "$requirement" == 'designated => '* ]] || return 1
  [[ $(leaf_hash "$app") == "$expected" ]] || return 1
  printf '%s\n' "$requirement"
}

swap_bundles() {
  "$stage/swap" "$1" "$2"
}

cleanup() {
  local result=$?
  trap - EXIT
  set +e
  if [[ "$result" != 0 && "$installed" == yes ]]; then
    if [[ "$had_previous" == yes ]]; then
      if ! swap_bundles "$stage/Readest Voice.app" "$DEST_APP"; then
        printf 'Automatic rollback failed. The previous bundle is at %s\n' "$stage/Readest Voice.app" >&2
        stage=''
      fi
    else
      mv "$DEST_APP" "$stage/Readest Voice.app"
    fi
    [[ ! -d "$DEST_APP" ]] || "$LSREGISTER" -f "$DEST_APP"
    "$PBS" -update
  fi
  [[ -z "$sign_tmp" ]] || rm -rf -- "$sign_tmp"
  [[ -z "$stage" ]] || rm -rf -- "$stage"
  exit "$result"
}

create_identity() {
  sign_tmp=$(mktemp -d "${TMPDIR:-/tmp}/readest-voice-sign.XXXXXX")
  cat > "$sign_tmp/openssl.cnf" <<'CONFIG'
[req]
distinguished_name = dn
prompt = no
x509_extensions = codesign
[dn]
CN = Readest Voice Local Signing
[codesign]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
CONFIG
  openssl req -new -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
    -config "$sign_tmp/openssl.cnf" -keyout "$sign_tmp/signing.key" -out "$sign_tmp/signing.pem"
  set +x
  local P12_PASSWORD
  P12_PASSWORD=$(openssl rand -hex 24)
  export P12_PASSWORD
  if ! openssl pkcs12 -export -legacy -inkey "$sign_tmp/signing.key" -in "$sign_tmp/signing.pem" \
    -name "$CERT_NAME" -passout env:P12_PASSWORD -out "$sign_tmp/signing.p12" 2>"$sign_tmp/legacy.log"; then
    openssl pkcs12 -export -inkey "$sign_tmp/signing.key" -in "$sign_tmp/signing.pem" \
      -name "$CERT_NAME" -passout env:P12_PASSWORD -out "$sign_tmp/signing.p12"
  fi
  security import "$sign_tmp/signing.p12" -k "$KEYCHAIN" -P "$P12_PASSWORD" -T /usr/bin/codesign
  unset P12_PASSWORD
  created_hash=$(openssl x509 -in "$sign_tmp/signing.pem" -noout -fingerprint -sha1 | sed 's/.*=//;s/://g' | tr '[:lower:]' '[:upper:]')
}

main() {
  local build=yes allow_new_identity=no argument
  for argument in "$@"; do
    case "$argument" in
      --no-build) build=no ;;
      --allow-new-identity) allow_new_identity=yes ;;
      --help) printf 'Usage: %s [--no-build] [--allow-new-identity]\n' "$0"; return ;;
      *) fail 'Unknown argument. Use --help.' ;;
    esac
  done
  [[ $(uname -s) == Darwin ]] || fail 'Installation requires macOS.'
  [[ -x "$LSREGISTER" ]] || fail 'LaunchServices registration tool is unavailable.'
  if [[ ! -x "$PBS" ]]; then PBS=/System/Library/Frameworks/AppKit.framework/Versions/C/Resources/pbs; fi
  [[ -x "$PBS" ]] || fail 'macOS Services registration tool is unavailable.'
  sign_tmp='' stage='' installed=no had_previous=no created_hash=''
  local identities hash installed_hash='' installed_bundle_id='' installed_requirement='' staged_requirement
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  if [[ -e "$DEST_APP" || -L "$DEST_APP" ]]; then
    validate_bundle "$DEST_APP"
    had_previous=yes
    [[ "$allow_new_identity" == no ]] || fail '--allow-new-identity is only for a first install.'
    installed_bundle_id=$(bundle_id "$DEST_APP")
    installed_requirement=$(designated_requirement "$DEST_APP") || fail 'Cannot read the installed designated requirement. Upgrade stopped.'
    installed_hash=$(leaf_hash "$DEST_APP") || fail 'The installed app has no readable leaf signing certificate. Upgrade stopped.'
    [[ -n "$installed_hash" && "$installed_requirement" == 'designated => '* ]] || fail 'The installed signature is incomplete. Upgrade stopped.'
  fi
  if [[ "$had_previous" == no && "$build" == no ]]; then validate_bundle "$SOURCE_APP"; fi
  [[ -f "$KEYCHAIN" ]] || fail 'Login keychain is unavailable.'
  identities=$(find_identities "$installed_hash") || fail 'Could not query the login keychain. Check that it is unlocked.'
  if [[ "$had_previous" == yes ]]; then
    hash=$(choose_identity "$identities" "$installed_hash") || fail "The installed app's signing identity ($installed_hash) is missing from the login keychain. Upgrade stopped."
  elif [[ -z "$identities" ]]; then
    [[ "$allow_new_identity" == yes ]] || fail 'No signing identity found. Use --allow-new-identity to create one for a first install.'
    local certificates
    certificates=$(security find-certificate -a "$KEYCHAIN") || fail 'Could not inspect login keychain certificates.'
    if printf '%s\n' "$certificates" | grep -Fq -- "\"$CERT_NAME\""; then
      fail 'The signing certificate exists but no usable private key was found. Check the login keychain.'
    fi
    create_identity
    identities=$(find_identities) || fail 'Could not find the imported signing identity.'
    [[ "$identities" == "$created_hash" && -n "$created_hash" ]] || fail 'Imported signing identity did not match the new certificate.'
    hash=$created_hash
  else
    hash=$(choose_identity "$identities" '') || fail 'Multiple Readest Voice signing identities in the login keychain.'
  fi
  if [[ "$build" == yes ]]; then (cd "$ROOT" && pnpm --filter @readest/readest-app build:macos-voice); fi
  validate_bundle "$SOURCE_APP"
  stage=$(mktemp -d '/Applications/.readest-voice-install.XXXXXX')
  local staged="$stage/Readest Voice.app" backup=''
  ditto "$SOURCE_APP" "$staged"
  codesign --force --deep --sign "$hash" --keychain "$KEYCHAIN" --timestamp=none \
    --preserve-metadata=entitlements,flags,runtime "$staged"
  validate_bundle "$staged"
  staged_requirement=$(verify_signature "$staged" "$hash") || fail 'Staged bundle failed certificate-bound signature validation.'
  if [[ "$had_previous" == yes ]]; then
    [[ $(bundle_id "$staged") == "$installed_bundle_id" && "$staged_requirement" == "$installed_requirement" ]] ||
      fail 'Staged bundle does not match the installed bundle ID and designated requirement. Upgrade stopped.'
    cat > "$stage/swap.swift" <<'SWIFT'
import Darwin
let paths = CommandLine.arguments
if paths.count != 3 || renameatx_np(AT_FDCWD, paths[1], AT_FDCWD, paths[2], UInt32(RENAME_SWAP)) != 0 {
    perror("Readest Voice application swap")
    exit(1)
}
SWIFT
    /usr/bin/swiftc "$stage/swap.swift" -o "$stage/swap"
    backup=$(mktemp -d '/Applications/.readest-voice-backup.XXXXXX')
    ditto "$DEST_APP" "$backup/Readest Voice.app"
  fi
  /usr/bin/swift - <<'SWIFT'
import AppKit
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.readest.voice.local")
for app in apps { app.terminate() }
let deadline = Date().addingTimeInterval(10)
while apps.contains(where: { !$0.isTerminated }) {
    guard Date() < deadline else { fputs("Readest Voice did not quit.\n", stderr); exit(1) }
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
SWIFT
  if [[ "$had_previous" == yes ]]; then swap_bundles "$staged" "$DEST_APP"; else mv "$staged" "$DEST_APP"; fi
  installed=yes
  verify_signature "$DEST_APP" "$hash" || fail 'Installed bundle failed signature verification.'
  "$LSREGISTER" -f "$DEST_APP" || fail 'LaunchServices registration failed.'
  "$PBS" -update || fail 'macOS Services registration failed.'
  printf 'Installed %s\n' "$DEST_APP"
  if [[ -n "$backup" ]]; then printf 'Previous app preserved at %s\n' "$backup/Readest Voice.app"; fi
  return 0
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
