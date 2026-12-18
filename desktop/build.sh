#!/bin/sh
# Builds bin/anvil-app, the native Anvil IDE window (needs a C compiler, and
# gtk4 and webkitgtk-6.0 with their development files), and adds Anvil IDE to
# the app launcher for the current user. When the window can't be built, the
# launcher opens the IDE in the browser instead. ANVIL_ROOT sets the path the
# launcher uses (install.sh points it at ~/.local/share/anvil/current, so
# updates need no new launcher).
set -e
real=$(cd "$(dirname "$0")/.." && pwd -P)
root="${ANVIL_ROOT:-$real}"
exec_line="$root/bin/anvil-desktop %f"

cc=""
for candidate in "${CC:-}" cc gcc clang; do
  if [ -n "$candidate" ] && command -v "$candidate" >/dev/null 2>&1; then cc=$candidate; break; fi
done
if [ -z "$cc" ]; then
  echo "No C compiler found, so Anvil IDE will open in your browser."
elif command -v pkg-config >/dev/null 2>&1 && pkg-config --exists gtk4 webkitgtk-6.0; then
  # shellcheck disable=SC2046
  if "$cc" -O2 -Wall "$real/desktop/anvil-app.c" -o "$real/bin/anvil-app" $(pkg-config --cflags --libs gtk4 webkitgtk-6.0); then
    exec_line="$root/bin/anvil-app %f"
    echo "built $real/bin/anvil-app"
  else
    echo "The Anvil IDE window could not be built, so Anvil IDE will open in your browser."
  fi
else
  echo "GTK 4 or WebKitGTK 6.0 development files were not found, so Anvil IDE will open in your browser."
  echo "For the desktop app, install them (webkitgtk-6.0 on Arch, libwebkitgtk-6.0-dev on Debian/Ubuntu) and run desktop/build.sh."
fi
icons="$HOME/.local/share/icons/hicolor"
mkdir -p "$icons/256x256/apps" "$icons/512x512/apps" "$HOME/.local/share/applications"
cp "$real/editor/assets/anvil-256.png" "$icons/256x256/apps/anvil.png"
cp "$real/editor/assets/anvil-512.png" "$icons/512x512/apps/anvil.png"
cat > "$HOME/.local/share/applications/anvil.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Anvil IDE
Comment=Editor for the Anvil programming language
Exec=$exec_line
Icon=anvil
Terminal=false
Categories=Development;IDE;
StartupWMClass=dev.anvil.Editor
DESKTOP
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
gtk-update-icon-cache -q "$icons" 2>/dev/null || true
