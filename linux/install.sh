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
  --no-plugins     Skip building and installing sibling ../booster-plugins packages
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
  SB_PRODUCTION=1 bun run build
else
  echo "[3/4] Skipping booster-plugins build and install."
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

# Remove stale plugin artifacts before installing current bundles (or when --no-plugins is active).
rm -f "$DATA_DIR/bundles/plugins"/*.js "$DATA_DIR/bundles/plugins"/*.meta.json

if [ "$SKIP_PLUGINS" -eq 0 ] && [ -n "$PLUGINS_REPO" ] && [ -d "$PLUGINS_REPO/packages" ]; then
  for pkg_out in "$PLUGINS_REPO"/packages/*/out; do
    [ -d "$pkg_out" ] || continue
    for file in "$pkg_out"/*.js "$pkg_out"/*.meta.json; do
      [ -f "$file" ] || continue
      install -m 644 "$file" "$DATA_DIR/bundles/plugins/$(basename "$file")"
    done
  done
fi

desktop_string_escape() {
  local s="$1" out="" i ch
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    if [ "$ch" = '\' ]; then
      out+='\\'
    else
      out+="$ch"
    fi
  done
  printf '%s' "$out"
}

desktop_exec_quote() {
  local s="$1" out="" i ch
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      '%') out+='%%' ;;
      '\') out+='\\\\' ;;
      '"') out+='\\"' ;;
      '$') out+='\\$' ;;
      '`') out+='\\`' ;;
      *)   out+="$ch" ;;
    esac
  done
  printf '"%s"' "$out"
}

CLI_BIN_QUOTED="$(desktop_exec_quote "$BIN_DIR/steambooster-linux")"
EXEC_CMD="$CLI_BIN_QUOTED --launch --restart-steam"
TERMINAL="true"

if command -v python3 >/dev/null 2>&1 && python3 -c "import PyQt5" >/dev/null 2>&1; then
  install -m 755 "$SCRIPT_DIR/desktop/steambooster_tray.py" "$BIN_DIR/steambooster-tray"
  TRAY_BIN_QUOTED="$(desktop_exec_quote "$BIN_DIR/steambooster-tray")"
  EXEC_CMD="$TRAY_BIN_QUOTED --start"
  TERMINAL="false"
fi

ICON_PATH_ESCAPED="$(desktop_string_escape "$ICON_DIR/steambooster.svg")"

SB_EXEC_CMD="$EXEC_CMD" \
SB_CLI_BIN="$CLI_BIN_QUOTED" \
SB_ICON_PATH="$ICON_PATH_ESCAPED" \
SB_TERMINAL="$TERMINAL" \
awk '
function replace_all(str, needle, repl,    idx, res, nlen) {
  res = ""
  nlen = length(needle)
  while ((idx = index(str, needle)) > 0) {
    res = res substr(str, 1, idx - 1) repl
    str = substr(str, idx + nlen)
  }
  return res str
}
{
  line = $0
  line = replace_all(line, "@EXEC_CMD@", ENVIRON["SB_EXEC_CMD"])
  line = replace_all(line, "@CLI_BIN@", ENVIRON["SB_CLI_BIN"])
  line = replace_all(line, "@ICON_PATH@", ENVIRON["SB_ICON_PATH"])
  line = replace_all(line, "@TERMINAL@", ENVIRON["SB_TERMINAL"])
  print line
}
' "$SCRIPT_DIR/desktop/steambooster.desktop.in" > "$APPLICATIONS_DIR/steambooster.desktop"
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
