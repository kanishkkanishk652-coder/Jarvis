#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

SCRIPT_PATH=""
if [ -f "$DIR/scripts/jarvis_hands_bridge.py" ]; then
  SCRIPT_PATH="$DIR/scripts/jarvis_hands_bridge.py"
elif [ -f "$DIR/jarvis_hands_bridge.py" ]; then
  SCRIPT_PATH="$DIR/jarvis_hands_bridge.py"
fi

PLIST="$HOME/Library/LaunchAgents/com.jarvis.desktophands.plist"
DESKTOP_FILE="$HOME/.config/autostart/jarvis-desktop-hands.desktop"
VENV_DIR="$DIR/.jarvis-hands-venv"

if [ "${1:-}" = "--uninstall" ]; then
  if [ -x "$VENV_DIR/bin/python" ] && [ -n "$SCRIPT_PATH" ]; then
    "$VENV_DIR/bin/python" "$SCRIPT_PATH" --stop-running --delete-token >/dev/null 2>&1 || true
  fi
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/jarvis-desktop-hands/pairing_token"
  if [ "$(uname -s)" = "Darwin" ]; then
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    rm -f "$PLIST"
  else
    rm -f "$DESKTOP_FILE"
  fi
  echo "J.A.R.V.I.S. Desktop Hands auto-start removed and saved pairing token deleted."
  exit 0
fi

if [ -z "$SCRIPT_PATH" ]; then
  echo "Could not find jarvis_hands_bridge.py next to this file or in scripts/."
  echo "Put both files in the same folder and run again."
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required. Install it from https://www.python.org/downloads/ and try again."
  exit 1
fi

if [ ! -x "$VENV_DIR/bin/python" ]; then
  echo "[1/4] Creating isolated Python environment..."
  python3 -m venv "$VENV_DIR"
fi

echo "[2/4] Checking required packages (pyautogui, pillow, mss)..."
if ! "$VENV_DIR/bin/python" -c "import pyautogui, PIL, mss" >/dev/null 2>&1; then
  "$VENV_DIR/bin/python" -m pip install --upgrade pip
  "$VENV_DIR/bin/python" -m pip install pyautogui pillow mss
fi

echo "[3/4] Preparing saved pairing token and login startup..."
"$VENV_DIR/bin/python" "$SCRIPT_PATH" --stop-running >/dev/null 2>&1 || true
PAIR_TOKEN="$("$VENV_DIR/bin/python" "$SCRIPT_PATH" --init-token)"

PY_BIN="$VENV_DIR/bin/python"
if [ "$(uname -s)" = "Darwin" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  "$PY_BIN" - "$PLIST" "$PY_BIN" "$SCRIPT_PATH" "$DIR" <<'PY'
import plistlib, sys
plist_path, py_bin, script_path, work_dir = sys.argv[1:5]
data = {
    "Label": "com.jarvis.desktophands",
    "ProgramArguments": [py_bin, script_path, "--persist-token", "--quiet"],
    "WorkingDirectory": work_dir,
    "RunAtLoad": True,
    "KeepAlive": {"SuccessfulExit": False},
}
with open(plist_path, "wb") as fh:
    plistlib.dump(data, fh)
PY
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST"
  if command -v pbcopy >/dev/null 2>&1; then
    printf "%s" "$PAIR_TOKEN" | pbcopy || true
  fi
else
  mkdir -p "$HOME/.config/autostart"
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=J.A.R.V.I.S. Desktop Hands
Exec="$PY_BIN" "$SCRIPT_PATH" --persist-token --quiet
Path=$DIR
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
EOF
  nohup "$PY_BIN" "$SCRIPT_PATH" --persist-token --replace --quiet >/dev/null 2>&1 &
fi

echo "[4/4] Done!"
echo ""
echo "===================================================================="
echo "  J.A.R.V.I.S. Desktop Hands Auto-Start is Ready!"
echo "===================================================================="
echo "  Bridge URL    : http://localhost:47821"
echo "  Pairing Token : $PAIR_TOKEN"
echo "  Network Scope : Local computer only (127.0.0.1)"
if [ "$(uname -s)" = "Darwin" ]; then
  echo "  macOS Tip     : Grant Screen Recording & Accessibility to Python/Terminal."
fi
echo "===================================================================="
echo "Paste this token in J.A.R.V.I.S. -> Connect Computer, optionally check"
echo "'Remember bridge URL on this browser', and click Connect."
echo "(For security, the token stays in browser memory and clears on refresh.)"
echo "To remove later, run: ./install-hands-startup.command --uninstall"
