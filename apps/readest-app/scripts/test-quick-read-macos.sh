#!/bin/bash
set -euo pipefail
sources="$(cd "$(dirname "$0")/../src-tauri/swift/QuickReadMac" && pwd)"
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/rv-swift-tests.XXXXXX")
trap 'rm -rf -- "$test_dir"' EXIT
sdk=$(xcrun --show-sdk-path)
weak_frameworks=()
for framework in SwiftUI NaturalLanguage CoreServices Translation _Translation_SwiftUI; do
  if [[ -d "$sdk/System/Library/Frameworks/$framework.framework" ]]; then
    weak_frameworks+=(-Xlinker -weak_framework -Xlinker "$framework")
  fi
done
# The test glob includes SelectionBubbleLayoutTest.swift; previews are opt-in through its environment.
for test in "$sources"/Tests/*Test.swift; do
  name=$(basename "$test" .swift)
  swiftc -swift-version 5 -parse-as-library -module-cache-path "$test_dir/module-cache" -sdk "$sdk" \
    -target "$(uname -m)-apple-macosx${MACOSX_DEPLOYMENT_TARGET:-13.0}" \
    "$sources"/Sources/*.swift "$test" \
    -framework AppKit -framework ApplicationServices -framework CoreGraphics \
    -framework AVFoundation -framework CoreAudio -framework Carbon "${weak_frameworks[@]}" -o "$test_dir/$name"
  "$test_dir/$name"
done
