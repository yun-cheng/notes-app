#!/bin/sh
# Puts XcodeGen 2.46.0, checked against its checksum, in $CACHE/xcodegen (once; later runs reuse it) and on the PATH.
set -eu
if [ ! -x "$CACHE/xcodegen/bin/xcodegen" ]; then
  rm -rf "$CACHE/xcodegen" "$CACHE/xcodegen-tmp"
  curl -fsSL https://github.com/yonaskolb/XcodeGen/releases/download/2.46.0/xcodegen.zip -o "$CACHE/xcodegen.zip"
  echo "4d9e34b62172d645eed6457cac13fc222569974098ef4ee9c3368bedf0196806  $CACHE/xcodegen.zip" | shasum -a 256 -c -
  unzip -qo "$CACHE/xcodegen.zip" -d "$CACHE/xcodegen-tmp"
  mv "$CACHE/xcodegen-tmp/xcodegen" "$CACHE/xcodegen"
  rm -rf "$CACHE/xcodegen.zip" "$CACHE/xcodegen-tmp"
fi
echo "$CACHE/xcodegen/bin" >> "$GITHUB_PATH"
