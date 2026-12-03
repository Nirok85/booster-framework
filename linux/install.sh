#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FW_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGINS_REPO=""

for candidate in "$FW_DIR/../booster-plugins" "$FW_DIR/../../booster-plugins"; do
  if [ -d "$candidate/packages" ] && [ -f "$candidate/package.json" ]; then
    PLUGINS_REPO="$(cd "$candidate" && pwd)"
    break
  fi
done

PREFIX="${PREFIX:-$HOME/.local}"
BIN_DIR="$PREFIX/bin"
DATA_DIR="${SB_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/steambooster-linux}"
APPLICATIONS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"

SKIP_PLUGINS=0
UNINSTALL=0

for arg in "$@"; do
  case "$arg" in
    --no-plugins) SKIP_PLUGINS=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --prefix=*) PREFIX="${arg#*=}"; BIN_DIR="$PREFIX/bin" ;;
    --help|-h)
      cat <<EOF
Usage: ./install.sh [options]
  --prefix=<dir>   Install binaries under <dir>/bin (default: ~/.local)
  --no-plugins     Skip building sibling ../booster-plugins packages
  --uninstall      Remove installed binaries, desktop entry, and bundle data (preserves encrypted user configs)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$UNINSTALL" -eq 1 ]; then
  rm -f "$BIN_DIR/steambooster-linux" "$BIN_DIR/steambooster-tray"
  rm -f "$APPLICATIONS_DIR/steambooster.desktop"
  rm -f "$ICON_DIR/steambooster.svg"
  rm -rf "$DATA_DIR/bundles" "$DATA_DIR/resources" "$DATA_DIR/strings"
  for steam_dir in \
    "${SB_STEAM_DIR:-}" \
    "$HOME/.local/share/Steam" \
    "$HOME/.steam/steam" \
    "$HOME/.var/app/com.valvesoftware.Steam/.local/share/Steam"; do
    if [ -n "$steam_dir" ] && [ -f "$steam_dir/.cef-enable-remote-debugging" ]; then
      rm -f "$steam_dir/.cef-enable-remote-debugging"
      echo "Removed $steam_dir/.cef-enable-remote-debugging"
    fi
  done
  echo "Uninstalled SteamBooster Linux binaries and desktop entry (user configs kept in $DATA_DIR/configs)."
  exit 0
fi

export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
if ! command -v bun >/dev/null 2>&1; then
  echo "Error: bun (>= 1.3.0) is required on PATH." >&2
  exit 1
fi

echo "[1/4] Building booster-framework..."
cd "$FW_DIR"
bun install --frozen-lockfile
bun run scripts/gen-strings.ts
bun run build:pkg

echo "[2/4] Compiling steambooster-linux binary..."
cd "$SCRIPT_DIR"
mkdir -p out
bun run build:bin

if [ "$SKIP_PLUGINS" -eq 0 ] && [ -n "$PLUGINS_REPO" ]; then
  echo "[3/4] Building booster-plugins from $PLUGINS_REPO..."
  cd "$PLUGINS_REPO"
  bun install --frozen-lockfile
  bun run gen-strings
  bun run build
else
  echo "[3/4] Skipping booster-plugins build."
fi

echo "[4/4] Installing binaries, bundles, and desktop integration..."
mkdir -p "$BIN_DIR" "$DATA_DIR/bundles/plugins" "$DATA_DIR/resources" "$DATA_DIR/strings" "$APPLICATIONS_DIR" "$ICON_DIR"

install -m 755 "$SCRIPT_DIR/out/steambooster-linux" "$BIN_DIR/steambooster-linux"
install -m 644 "$FW_DIR/out/booster-framework.js" "$DATA_DIR/bundles/booster-framework.js"
install -m 644 "$SCRIPT_DIR/resources/tabbed_shell_controller.js.in" "$DATA_DIR/resources/tabbed_shell_controller.js.in"
install -m 644 "$SCRIPT_DIR/resources/tabbed_shell_chrome_hide.css" "$DATA_DIR/resources/tabbed_shell_chrome_hide.css"
install -m 644 "$SCRIPT_DIR/resources/site_bridge.js" "$DATA_DIR/resources/site_bridge.js"
install -m 644 "$SCRIPT_DIR/strings/ru.json" "$DATA_DIR/strings/ru.json"
install -m 644 "$SCRIPT_DIR/desktop/steambooster.svg" "$ICON_DIR/steambooster.svg"

if [ -n "$PLUGINS_REPO" ] && [ -d "$PLUGINS_REPO/packages" ]; then
  for pkg_out in "$PLUGINS_REPO"/packages/*/out; do
    [ -d "$pkg_out" ] || continue
    for file in "$pkg_out"/*.js "$pkg_out"/*.meta.json; do
      [ -f "$file" ] || continue
      install -m 644 "$file" "$DATA_DIR/bundles/plugins/$(basename "$file")"
    done
  done
fi

EXEC_CMD="$BIN_DIR/steambooster-linux --launch --restart-steam"
TERMINAL="true"

if command -v python3 >/dev/null 2>&1 && python3 -c "import PyQt5" >/dev/null 2>&1; then
  install -m 755 "$SCRIPT_DIR/desktop/steambooster_tray.py" "$BIN_DIR/steambooster-tray"
  EXEC_CMD="$BIN_DIR/steambooster-tray --start"
  TERMINAL="false"
fi

sed \
  -e "s|@EXEC_CMD@|$EXEC_CMD|g" \
  -e "s|@CLI_BIN@|$BIN_DIR/steambooster-linux|g" \
  -e "s|@ICON_PATH@|$ICON_DIR/steambooster.svg|g" \
  -e "s|@TERMINAL@|$TERMINAL|g" \
  "$SCRIPT_DIR/desktop/steambooster.desktop.in" > "$APPLICATIONS_DIR/steambooster.desktop"
chmod 644 "$APPLICATIONS_DIR/steambooster.desktop"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPLICATIONS_DIR" >/dev/null 2>&1 || true
fi

echo "Installed successfully!"
echo "  CLI binary : $BIN_DIR/steambooster-linux"
echo "  Data dir   : $DATA_DIR"
if [ "$TERMINAL" = "false" ]; then
  echo "  Tray app   : $BIN_DIR/steambooster-tray"
fi
echo "Run diagnostic check: $BIN_DIR/steambooster-linux --doctor"
