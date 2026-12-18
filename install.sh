#!/bin/sh
# Installs Anvil for the current user.
#
# From a downloaded release: copies it to ~/.local/share/anvil/versions/<version>,
# points ~/.local/share/anvil/current at it, links `anvil` into ~/.local/bin and
# adds Anvil IDE to the app launcher. Updates (`anvil upgrade`, or the IDE) use
# the same layout. From a git checkout: links the checkout where it is.
#
# Options through the environment: PREFIX (default ~/.local) for the bin folder,
# ANVIL_HOME (default ~/.local/share/anvil) for the installed versions.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
bindir="${PREFIX:-$HOME/.local}/bin"
home="${ANVIL_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/anvil}"

fail() { printf 'install: %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 20 or newer is needed (https://nodejs.org)."
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || fail "Node.js 20 or newer is needed; this is $(node --version)."
if command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 || command -v clang >/dev/null 2>&1; then :; else
  fail "a C compiler is needed: install gcc or clang."
fi

version=$(node -p "require('$here/package.json').version")
if [ -d "$here/.git" ]; then
  root="$here"
else
  target="$home/versions/$version"
  if [ "$(realpath "$here")" != "$(realpath -m "$target")" ]; then
    mkdir -p "$home/versions"
    rm -rf "$target"
    cp -R "$here" "$target"
  fi
  ln -sfn "versions/$version" "$home/current"
  root="$home/current"
fi

mkdir -p "$bindir"
ln -sf "$root/bin/anvil" "$bindir/anvil"
printf 'Installed Anvil %s: %s/anvil -> %s/bin/anvil\n' "$version" "$bindir" "$root"
case ":$PATH:" in
  *":$bindir:"*) ;;
  *) printf 'Add %s to your PATH to use `anvil` from any folder.\n' "$bindir" ;;
esac

# Anvil IDE in the app launcher (the language-only download has no IDE)
if [ -f "$root/desktop/build.sh" ]; then
  ANVIL_ROOT="$root" sh "$root/desktop/build.sh"
fi

if ! "$root/bin/anvil" --version 2>/dev/null | grep -q 'Boehm GC'; then
  printf 'Optional: install the Boehm garbage collector (gc on Arch, libgc-dev on Debian/Ubuntu) so long-running programs free memory.\n'
fi
