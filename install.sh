#!/bin/sh
# Installs the `anvil` command by linking it into a bin folder on your PATH.
# Usage: ./install.sh            (links into ~/.local/bin)
#        PREFIX=/usr/local ./install.sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
bindir="${PREFIX:-$HOME/.local}/bin"

fail() { printf 'install: %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 20 or newer is needed (https://nodejs.org)."
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || fail "Node.js 20 or newer is needed; this is $(node --version)."

if command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 || command -v clang >/dev/null 2>&1; then :; else
  fail "a C compiler is needed: install gcc or clang."
fi

mkdir -p "$bindir"
ln -sf "$here/bin/anvil" "$bindir/anvil"
printf 'Linked %s/anvil -> %s/bin/anvil\n' "$bindir" "$here"

case ":$PATH:" in
  *":$bindir:"*) ;;
  *) printf 'Add %s to your PATH to use `anvil` from any folder.\n' "$bindir" ;;
esac

"$here/bin/anvil" --version || true
if ! "$here/bin/anvil" --version 2>/dev/null | grep -q 'Boehm GC'; then
  printf 'Optional: install the Boehm garbage collector (gc on Arch, libgc-dev on Debian/Ubuntu) so long-running programs free memory.\n'
fi
