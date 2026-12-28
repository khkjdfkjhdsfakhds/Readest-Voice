#!/bin/bash
set -euo pipefail
sources="$(cd "$(dirname "$0")/../src-tauri/swift/QuickReadMac" && pwd)"
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/rv-swift-tests.XXXXXX")
trap 'rm -rf -- "$test_dir"' EXIT
for test in "$sources"/Tests/*Test.swift; do
  name=$(basename "$test" .swift)
  swiftc -swift-version 5 -parse-as-library "$sources"/Sources/*.swift "$test" \
    -framework AppKit -framework ApplicationServices -framework CoreGraphics \
    -framework CoreAudio -framework Carbon -o "$test_dir/$name"
  "$test_dir/$name"
done
