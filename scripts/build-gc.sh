#!/bin/sh
# Builds the Boehm garbage collector as a static library for the macOS and
# Windows downloads, which have no system copy. Writes vendor/gc/include,
# vendor/gc/lib/libgc.a and vendor/gc/LICENSE (from README.QUICK); Anvil links that copy when it
# is present.
#
# Usage: scripts/build-gc.sh
# Environment: CC (default cc), AR (default ar), GC_CFLAGS (for example
# "-arch arm64 -arch x86_64" for a universal macOS library), GC_OUT (default
# vendor/gc).
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
version=8.2.8
sha256=7649020621cb26325e1fb5c8742590d92fb48ce5c259b502faf7d9fb5dabb160
url="https://github.com/ivmai/bdwgc/releases/download/v$version/gc-$version.tar.gz"
cc="${CC:-cc}"
ar="${AR:-ar}"
out="${GC_OUT:-$root/vendor/gc}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/gc.tar.gz" "$url"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$work/gc.tar.gz" | cut -d' ' -f1)
else actual=$(shasum -a 256 "$work/gc.tar.gz" | cut -d' ' -f1); fi
[ "$actual" = "$sha256" ] || { echo "build-gc: gc-$version.tar.gz has the wrong checksum ($actual)" >&2; exit 1; }
tar -xzf "$work/gc.tar.gz" -C "$work"
src="$work/gc-$version"

# extra/gc.c is the whole collector in one file; Anvil programs are single-threaded
$cc -O2 ${GC_CFLAGS:-} -I "$src/include" -DNO_EXECUTE_PERMISSION -c "$src/extra/gc.c" -o "$work/gc.o"
rm -rf "$out"
mkdir -p "$out/lib" "$out/include"
if [ "$(uname)" = Darwin ]; then libtool -static -o "$out/lib/libgc.a" "$work/gc.o"
else $ar rcs "$out/lib/libgc.a" "$work/gc.o"; fi
cp -R "$src/include/." "$out/include/"
# the license is the notice at the top of README.QUICK
cp "$src/README.QUICK" "$out/LICENSE"
echo "built $out/lib/libgc.a (Boehm GC $version)"
