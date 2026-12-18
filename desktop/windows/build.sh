#!/bin/bash
# Builds the Windows installer: build/windows/anvil-windows-x86_64-setup.exe.
# Runs on Windows in Git Bash (as on GitHub's Windows runners), with Node.js
# and git on PATH. Downloads Node.js and LLVM-MinGW at pinned versions and
# checks them against pinned SHA-256 sums, builds the garbage collector and
# the launcher with that compiler, and packs everything with Inno Setup.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
version=$(cd "$root" && node -p "require('./package.json').version")
out="$root/build/windows"
stage="$out/stage"
downloads="$out/downloads"

NODE_VERSION=22.24.0
NODE_SHA256=4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366
LLVM_MINGW=20261215
LLVM_MINGW_SHA256=3a8a99a53ba23f48e8f9c41214e3170a97aeb1b0b7d9dd2eb4e2c514669a2797

fetch() { # url file sha256
  [ -f "$downloads/$2" ] || curl -fsSL -o "$downloads/$2" "$1"
  local actual
  actual=$(sha256sum "$downloads/$2" | cut -d' ' -f1)
  [ "$actual" = "$3" ] || { echo "build: $2 has the wrong checksum ($actual)" >&2; exit 1; }
}

# Git Bash has no unzip on some machines; 7-Zip is on GitHub's Windows runners
unpack() { # zip folder
  if command -v unzip >/dev/null 2>&1; then unzip -q "$1" -d "$2"; else 7z x -y -bd "-o$2" "$1" >/dev/null; fi
}

rm -rf "$stage" "$out/tmp"
mkdir -p "$stage" "$downloads" "$out/tmp"

# Node.js: only node.exe and its license
fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-win-x64.zip" node.zip "$NODE_SHA256"
unpack "$downloads/node.zip" "$out/tmp"
mkdir -p "$stage/node"
cp "$out/tmp/node-v$NODE_VERSION-win-x64/node.exe" "$out/tmp/node-v$NODE_VERSION-win-x64/LICENSE" "$stage/node/"

# the C compiler: LLVM-MinGW, keeping only what x86-64 Windows programs need
fetch "https://github.com/mstorsjo/llvm-mingw/releases/download/$LLVM_MINGW/llvm-mingw-$LLVM_MINGW-ucrt-x86_64.zip" llvm-mingw.zip "$LLVM_MINGW_SHA256"
unpack "$downloads/llvm-mingw.zip" "$out/tmp"
mv "$out/tmp/llvm-mingw-$LLVM_MINGW-ucrt-x86_64" "$stage/toolchain"
for target in aarch64 armv7 i686 arm64ec; do
  rm -rf "$stage/toolchain/$target-w64-mingw32"
  rm -f "$stage/toolchain/bin/$target-w64-mingw32-"*
done
rm -rf "$stage/toolchain/python" "$stage/toolchain/share/doc"
rm -f "$stage/toolchain/bin/lldb"* "$stage/toolchain/bin/liblldb"*

# Anvil: the committed files, without what only development needs
git -C "$root" archive --format=tar --prefix=anvil/ HEAD | tar -x -C "$stage"
rm -rf "$stage/anvil/site" "$stage/anvil/.github" "$stage/anvil/bench" "$stage/anvil/tests/ui" "$stage/anvil/desktop/macos" "$stage/anvil/desktop/anvil-app.c"
if [ -d "$root/node_modules/@anthropic-ai" ]; then cp -R "$root/node_modules" "$stage/anvil/"; fi

# the garbage collector, built with the bundled compiler
CC="$stage/toolchain/bin/clang.exe" AR="$stage/toolchain/bin/llvm-ar.exe" GC_OUT="$stage/anvil/vendor/gc" \
  sh "$root/scripts/build-gc.sh"

# the launcher, with the Anvil icon
(cd "$root/desktop/windows" && "$stage/toolchain/bin/llvm-windres.exe" anvil.rc -O coff -o "$out/tmp/anvil-res.o")
"$stage/toolchain/bin/clang.exe" -O2 -municode -mwindows "$root/desktop/windows/launcher.c" "$out/tmp/anvil-res.o" -o "$stage/Anvil IDE.exe"

# the anvil command
mkdir -p "$stage/bin"
printf '@echo off\r\n"%%~dp0..\\node\\node.exe" "%%~dp0..\\anvil\\bin\\anvil" %%*\r\n' > "$stage/bin/anvil.cmd"

# licenses of everything included
cp "$root/LICENSE" "$root/NOTICE" "$stage/"
cp "$root/desktop/THIRD-PARTY.md" "$stage/THIRD-PARTY.md"

# check the packed copy before making the installer
"$stage/node/node.exe" "$stage/anvil/bin/anvil" --version
"$stage/node/node.exe" "$stage/anvil/tests/run.js"

iscc=$(command -v iscc || command -v ISCC || echo "/c/Program Files (x86)/Inno Setup 6/ISCC.exe")
# dashes, and no Git Bash path rewriting: it would turn /D... options into paths
MSYS2_ARG_CONV_EXCL='*' "$iscc" -Q "-DAppVersion=$version" "-DStage=$(cygpath -w "$stage")" "-O$(cygpath -w "$out")" "$(cygpath -w "$root/desktop/windows/anvil.iss")"
rm -rf "$out/tmp"
echo "built $out/anvil-windows-x86_64-setup.exe"
