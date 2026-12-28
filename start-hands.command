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

if [ -z "$SCRIPT_PATH" ]; then
  echo "Could not find jarvis_hands_bridge.py next to this file or in scripts/."
  echo "Download jarvis_hands_bridge.py into the same folder as start-hands.command and run again."
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required to run J.A.R.V.I.S. Desktop Hands."
  echo "Install Python 3 from https://www.python.org/downloads/ and try again."
  exit 1
fi

VENV_DIR="$DIR/.jarvis-hands-venv"
if [ ! -x "$VENV_DIR/bin/python" ]; then
  echo "Creating isolated Python environment..."
  python3 -m venv "$VENV_DIR"
fi

echo "Checking required packages (pyautogui, pillow, mss)..."
if ! "$VENV_DIR/bin/python" -c "import pyautogui, PIL, mss" >/dev/null 2>&1; then
  "$VENV_DIR/bin/python" -m pip install --upgrade pip
  "$VENV_DIR/bin/python" -m pip install pyautogui pillow mss
fi

if ! "$VENV_DIR/bin/python" -c "import playwright" >/dev/null 2>&1; then
  echo "Note: Optional Mode 2 browser automation (playwright) is not installed yet."
  echo "To enable it, run:"
  echo "  \"$VENV_DIR/bin/python\" -m pip install playwright && \"$VENV_DIR/bin/python\" -m playwright install chromium"
  echo "Continuing with Mode 1 (Direct System) and Mode 3 (Visual Fallback)..."
  echo ""
fi

echo ""
exec "$VENV_DIR/bin/python" "$SCRIPT_PATH" --persist-token --replace "$@"
