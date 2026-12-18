#!/bin/sh
# Builds bin/anvil-app (needs gcc, gtk4 and webkitgtk-6.0) and installs a
# desktop entry and icon for the current user.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
gcc -O2 -Wall "$root/desktop/anvil-app.c" -o "$root/bin/anvil-app" $(pkg-config --cflags --libs gtk4 webkitgtk-6.0)
icons="$HOME/.local/share/icons/hicolor"
mkdir -p "$icons/256x256/apps" "$icons/512x512/apps" "$HOME/.local/share/applications"
cp "$root/editor/assets/anvil-256.png" "$icons/256x256/apps/anvil.png"
cp "$root/editor/assets/anvil-512.png" "$icons/512x512/apps/anvil.png"
cat > "$HOME/.local/share/applications/anvil.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Anvil IDE
Comment=Editor for the Anvil programming language
Exec=$root/bin/anvil-app %f
Icon=anvil
Terminal=false
Categories=Development;IDE;
StartupWMClass=dev.anvil.Editor
DESKTOP
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
gtk-update-icon-cache -q "$icons" 2>/dev/null || true
echo "built $root/bin/anvil-app"
