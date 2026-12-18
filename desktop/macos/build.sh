#!/bin/bash
# Builds Anvil IDE for macOS: build/macos/anvil-macos-universal.dmg, and the
# .zip that Anvil IDE's updater installs. Runs on macOS with the Xcode Command
# Line Tools. The app runs on Apple silicon and Intel Macs, macOS 11 or later.
#
# Signing and notarization happen when these are set (see docs/releasing.md):
#   MACOS_SIGN_IDENTITY   e.g. "Developer ID Application: Name (TEAMID)", in the keychain
#   APPLE_API_KEY_PATH, APPLE_API_KEY_ID, APPLE_API_ISSUER   an App Store Connect API key
# Without them the app is signed ad hoc: it runs, but macOS asks before opening it.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
version=$(node -p "require('$root/package.json').version")
out="$root/build/macos"
app="$out/Anvil IDE.app"
resources="$app/Contents/Resources"
downloads="$out/downloads"

NODE_VERSION=22.24.0
NODE_ARM64_SHA256=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
NODE_X64_SHA256=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741

fetch() { # url file sha256
  [ -f "$downloads/$2" ] || curl -fsSL -o "$downloads/$2" "$1"
  local actual
  actual=$(shasum -a 256 "$downloads/$2" | cut -d' ' -f1)
  [ "$actual" = "$3" ] || { echo "build: $2 has the wrong checksum ($actual)" >&2; exit 1; }
}

rm -rf "$app" "$out/tmp" "$out"/*.dmg "$out"/*.zip
mkdir -p "$app/Contents/MacOS" "$resources" "$downloads" "$out/tmp"

# the window, for both kinds of Mac
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos11.0" "$root/desktop/macos/AnvilIDE.swift" -o "$out/tmp/ide-$arch"
done
lipo -create "$out/tmp/ide-arm64" "$out/tmp/ide-x86_64" -output "$app/Contents/MacOS/Anvil IDE"
sed "s/@VERSION@/$version/g" "$root/desktop/macos/Info.plist" > "$app/Contents/Info.plist"

# Node.js, both architectures in one binary
fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-arm64.tar.gz" node-arm64.tar.gz "$NODE_ARM64_SHA256"
fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-x64.tar.gz" node-x64.tar.gz "$NODE_X64_SHA256"
for arch in arm64 x64; do tar -xzf "$downloads/node-$arch.tar.gz" -C "$out/tmp"; done
mkdir -p "$resources/node/bin"
lipo -create "$out/tmp/node-v$NODE_VERSION-darwin-arm64/bin/node" "$out/tmp/node-v$NODE_VERSION-darwin-x64/bin/node" -output "$resources/node/bin/node"
cp "$out/tmp/node-v$NODE_VERSION-darwin-arm64/LICENSE" "$resources/node/LICENSE"

# Anvil: the committed files, its npm packages and a universal garbage collector
mkdir -p "$resources/anvil"
git -C "$root" archive --format=tar HEAD | tar -x -C "$resources/anvil"
rm -rf "$resources/anvil/site" "$resources/anvil/.github" "$resources/anvil/bench" "$resources/anvil/tests/ui" "$resources/anvil/desktop/windows" "$resources/anvil/desktop/anvil-app.c"
if [ -d "$root/node_modules/@anthropic-ai" ]; then cp -R "$root/node_modules" "$resources/anvil/"; fi
CC=clang GC_CFLAGS="-arch arm64 -arch x86_64 -mmacosx-version-min=11.0" GC_OUT="$resources/anvil/vendor/gc" sh "$root/scripts/build-gc.sh"
cp "$root/LICENSE" "$root/NOTICE" "$root/desktop/THIRD-PARTY.md" "$resources/"

# the icon
iconset="$out/tmp/anvil.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
  sips -z $size $size "$root/editor/assets/anvil-512.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z $double $double "$root/editor/assets/anvil-512.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/anvil.icns"

# check the packed copy
"$resources/node/bin/node" "$resources/anvil/bin/anvil" --version
"$resources/node/bin/node" "$resources/anvil/tests/run.js"

# sign: Node.js first, then the app around it
if [ -n "${MACOS_SIGN_IDENTITY:-}" ]; then
  sign=(codesign --force --timestamp --options runtime --sign "$MACOS_SIGN_IDENTITY")
else
  echo "build: MACOS_SIGN_IDENTITY is not set, so the app is signed ad hoc and not notarized"
  sign=(codesign --force --sign -)
fi
"${sign[@]}" --entitlements "$root/desktop/macos/node.entitlements" "$resources/node/bin/node"
"${sign[@]}" "$app"
codesign --verify --strict --verbose=2 "$app"

notarize() {
  xcrun notarytool submit "$1" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
}
if [ -n "${MACOS_SIGN_IDENTITY:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ]; then
  ditto -c -k --keepParent "$app" "$out/tmp/notarize.zip"
  notarize "$out/tmp/notarize.zip"
  xcrun stapler staple "$app"
fi

# the updater's zip, and the disk image for downloads
ditto -c -k --keepParent "$app" "$out/anvil-macos-universal.zip"
dmgroot="$out/tmp/dmg"
mkdir -p "$dmgroot"
cp -R "$app" "$dmgroot/"
ln -s /Applications "$dmgroot/Applications"
hdiutil create -volname "Anvil IDE" -srcfolder "$dmgroot" -ov -format UDZO "$out/anvil-macos-universal.dmg" >/dev/null
if [ -n "${MACOS_SIGN_IDENTITY:-}" ]; then
  codesign --force --timestamp --sign "$MACOS_SIGN_IDENTITY" "$out/anvil-macos-universal.dmg"
  if [ -n "${APPLE_API_KEY_ID:-}" ]; then
    notarize "$out/anvil-macos-universal.dmg"
    xcrun stapler staple "$out/anvil-macos-universal.dmg"
  fi
fi
rm -rf "$out/tmp"
echo "built $out/anvil-macos-universal.dmg"
