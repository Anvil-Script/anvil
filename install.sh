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

here=$(cd "$(dirname "$0")" && pwd -P)
bindir="${PREFIX:-$HOME/.local}/bin"
home="${ANVIL_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/anvil}"

fail() { printf 'install: %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 20 or newer is needed (https://nodejs.org)."
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || fail "Node.js 20 or newer is needed; this is $(node --version)."
if command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 || command -v clang >/dev/null 2>&1; then :; else
  fail "a C compiler is needed: install gcc or clang."
fi

version=$(cd "$here" && node -p "require('./package.json').version")
# the full download has Anvil IDE (editor/); the language-only one does not,
# and gets its own folder so neither replaces the other
if [ -f "$here/editor/index.html" ]; then folder="$version"; else folder="$version-lang"; fi

# builds the desktop app; a failure leaves Anvil working, with the IDE in the browser
desktop() { # where-it-is launcher-path
  if [ -f "$1/desktop/build.sh" ]; then
    ANVIL_ROOT="$2" sh "$1/desktop/build.sh" ||
      printf 'install: the Anvil IDE launcher could not be set up; run `anvil edit` to open the IDE in your browser.\n' >&2
  fi
}

if [ -e "$here/.git" ]; then
  # a git checkout (also a worktree or submodule, where .git is a file): link it where it is
  root="$here"
  desktop "$root" "$root"
else
  mkdir -p "$home/versions"
  target="$home/versions/$folder"
  # already in place when an update unpacked it there; compare real paths (pwd -P works everywhere)
  if ! { [ -d "$target" ] && [ "$(cd "$target" && pwd -P)" = "$(cd "$here" && pwd -P)" ]; }; then
    rm -rf "$target"
    cp -R "$here" "$target"
  fi
  # build inside the new version first, then make it current
  desktop "$target" "$home/current"
  ln -sfn "versions/$folder" "$home/current"
  root="$home/current"
fi

mkdir -p "$bindir"
ln -sf "$root/bin/anvil" "$bindir/anvil"
printf 'Installed Anvil %s: %s/anvil -> %s/bin/anvil\n' "$version" "$bindir" "$root"
case ":$PATH:" in
  *":$bindir:"*) ;;
  *) printf 'Add %s to your PATH to use `anvil` from any folder.\n' "$bindir" ;;
esac

if ! "$root/bin/anvil" --version 2>/dev/null | grep -q 'Boehm GC'; then
  printf 'Optional: install the Boehm garbage collector (gc on Arch, libgc-dev on Debian/Ubuntu) so long-running programs free memory.\n'
fi
