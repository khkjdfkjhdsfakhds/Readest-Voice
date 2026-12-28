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
  printf '%s\n' "$output" | identity_hashes
}

requirement_hash() {
  sed -nE 's/.*certificate leaf = H"([0-9a-fA-F]{40})".*/\1/p' | tr '[:lower:]' '[:upper:]'
}

choose_identity() {
  local identities=$1 installed_hash=$2
  if [[ -z "$identities" ]]; then return 1; fi
  if [[ "$identities" != *$'\n'* ]]; then printf '%s\n' "$identities"; return; fi
  [[ -n "$installed_hash" ]] && printf '%s\n' "$identities" | grep -Fx -- "$installed_hash"
}

validate_bundle() {
  local app=$1 plist="$1/Contents/Info.plist" executable
  [[ -d "$app" && ! -L "$app" && -f "$plist" ]] || fail "Invalid app bundle: $app"
  [[ $(plutil -extract CFBundleIdentifier raw "$plist") == "$BUNDLE_ID" ]] || fail "Unexpected bundle ID: $app"
  executable=$(plutil -extract CFBundleExecutable raw "$plist")
  [[ -n "$executable" && "$executable" != */* && -x "$app/Contents/MacOS/$executable" ]] || fail "Missing app executable: $app"
}

verify_signature() {
  local app=$1 expected=$2 requirement
  codesign --verify --deep --strict --verbose=2 "$app" || return 1
  requirement=$(codesign -dr - "$app" 2>&1) || return 1
  [[ $(printf '%s\n' "$requirement" | requirement_hash) == "$expected" ]] || return 1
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
  local build=yes
  case $#:${1-} in
    0:) ;;
    1:--no-build) build=no ;;
    1:--help) printf 'Usage: %s [--no-build|--help]\n' "$0"; return ;;
    *) fail "Unknown argument. Use --help." ;;
  esac
  [[ $(uname -s) == Darwin ]] || fail 'Installation requires macOS.'
  [[ -x "$LSREGISTER" ]] || fail 'LaunchServices registration tool is unavailable.'
  if [[ ! -x "$PBS" ]]; then PBS=/System/Library/Frameworks/AppKit.framework/Versions/C/Resources/pbs; fi
  [[ -x "$PBS" ]] || fail 'macOS Services registration tool is unavailable.'
  sign_tmp='' stage='' installed=no had_previous=no created_hash=''
  local identities hash installed_hash=''
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  if [[ "$build" == yes ]]; then (cd "$ROOT" && pnpm --filter @readest/readest-app build:macos-voice); fi
  validate_bundle "$SOURCE_APP"
  if [[ -e "$DEST_APP" || -L "$DEST_APP" ]]; then
    validate_bundle "$DEST_APP"
    had_previous=yes
    installed_hash=$(codesign -dr - "$DEST_APP" 2>&1 | requirement_hash) || installed_hash=''
  fi
  [[ -f "$KEYCHAIN" ]] || fail 'Login keychain is unavailable.'
  identities=$(find_identities) || fail 'Could not query the login keychain. Check that it is unlocked.'
  if [[ -z "$identities" ]]; then
    local certificates
    certificates=$(security find-certificate -a "$KEYCHAIN") || fail 'Could not inspect login keychain certificates.'
    if printf '%s\n' "$certificates" | grep -Fq -- "\"$CERT_NAME\""; then
      fail 'The signing certificate exists but no usable private key was found. Check the login keychain.'
    fi
    create_identity
    identities=$(find_identities) || fail 'Could not find the imported signing identity.'
    [[ "$identities" == "$created_hash" && -n "$created_hash" ]] || fail 'Imported signing identity did not match the new certificate.'
  fi
  hash=$(choose_identity "$identities" "$installed_hash") || fail 'Multiple matching signing identities. Could not identify the certificate used by the installed app.'
  stage=$(mktemp -d '/Applications/.readest-voice-install.XXXXXX')
  local staged="$stage/Readest Voice.app" backup=''
  ditto "$SOURCE_APP" "$staged"
  codesign --force --deep --sign "$hash" --keychain "$KEYCHAIN" --timestamp=none \
    --preserve-metadata=entitlements,flags,runtime "$staged"
  verify_signature "$staged" "$hash" || fail 'Staged bundle failed certificate-bound signature validation.'
  if [[ "$had_previous" == yes ]]; then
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
