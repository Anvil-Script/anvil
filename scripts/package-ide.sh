#!/bin/sh
# Builds the Anvil download with Anvil IDE: the language, the IDE, the
# desktop app's source (install.sh compiles it) and the agents' SDK.
#
# Usage: scripts/package-ide.sh   -> build/anvil-linux-x86_64.tar.gz
# Packs the committed files (git archive) plus node_modules from `npm ci --omit=dev`.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
version=$(node -p "require('$root/package.json').version")
name="anvil-$version"
out="$root/build"
stage="$out/$name"

rm -rf "$stage"
mkdir -p "$out"
git -C "$root" archive --format=tar --prefix="$name/" HEAD | tar -x -C "$out"
# not part of a user's install
rm -rf "$stage/site" "$stage/.github" "$stage/bench" "$stage/tests/ui" "$stage/scripts" "$stage/.gitignore"
if [ -d "$root/node_modules/@anthropic-ai" ]; then
  mkdir -p "$stage/node_modules"
  cp -R "$root/node_modules/." "$stage/node_modules/"
  rm -rf "$stage/node_modules/.package-lock.json"
fi
tar -C "$out" -czf "$out/anvil-linux-x86_64.tar.gz" "$name"
rm -rf "$stage"
printf '%s\n' "$out/anvil-linux-x86_64.tar.gz"
