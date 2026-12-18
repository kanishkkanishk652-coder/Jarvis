#!/usr/bin/env python3
"""
J.A.R.V.I.S. Desktop Hands — Local Companion Bridge

Lets the J.A.R.V.I.S. web or installed desktop app see your screen and perform
strictly allowlisted mouse and keyboard actions on your computer.

Security & safety defaults:
- Binds strictly to 127.0.0.1 (never exposed to your Wi-Fi or the internet).
- Generates a fresh random pairing token on every launch by default (never saved to disk unless you pass --persist-token, which writes it only to your private user config folder with owner-only permissions).
- Enforces an exact Origin allowlist and loopback Host validation (no wildcard CORS).
- Allows only GUI mouse/keyboard primitives (no shell commands or file access).
- Does not print typed text contents to the terminal log, and never writes the pairing token to the background log file.
- Physical kill switch: press Esc anywhere while a task is active (Windows),
  slam your mouse into the top-left corner (0, 0) at any time to abort
  immediately, click Stop in the app, or press Ctrl+C here.
"""

from __future__ import annotations

import argparse
import base64
import hmac
import importlib.util
import io
import json
import math
import os
import queue
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

BRIDGE_VERSION = "1.4"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 47821


def _get_config_dir() -> str:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(
            os.path.expanduser("~"), "AppData", "Local"
        )
        return os.path.join(base, "JarvisDesktopHands")
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config"
    )
    return os.path.join(base, "jarvis-desktop-hands")


def _get_token_path() -> str:
    return os.path.join(_get_config_dir(), "pairing_token")


def _get_log_path() -> str:
    return os.path.join(_get_config_dir(), "bridge.log")


def _harden_permissions(target_path: str, is_dir: bool) -> None:
    try:
        if sys.platform == "win32":
            user = (os.environ.get("USERNAME") or "").strip()
            if not user:
                return
            grant = f"{user}:(OI)(CI)F" if is_dir else f"{user}:(R,W)"
            subprocess.run(
                ["icacls", target_path, "/inheritance:r", "/grant:r", grant],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                creationflags=0x08000000,
            )
        else:
            os.chmod(target_path, 0o700 if is_dir else 0o600)
    except Exception:
        pass


def _read_saved_token() -> str | None:
    path = _get_token_path()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            tok = fh.read().strip()
        return tok if len(tok) >= 16 else None
    except OSError:
        return None


def _write_saved_token(token: str) -> str:
    cfg_dir = _get_config_dir()
    os.makedirs(cfg_dir, exist_ok=True)
    _harden_permissions(cfg_dir, is_dir=True)
    path = _get_token_path()
    tmp_path = f"{path}.tmp.{os.getpid()}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(tmp_path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(token.strip() + "\n")
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    os.replace(tmp_path, path)
    _harden_permissions(path, is_dir=False)
    return path


def _load_or_create_persistent_token(rotate: bool = False) -> tuple[str, bool]:
    if not rotate:
        existing = _read_saved_token()
        if existing:
            return existing, False
    new_token = secrets.token_urlsafe(32)
    _write_saved_token(new_token)
    return new_token, True


def _delete_saved_token() -> bool:
    path = _get_token_path()
    try:
        os.unlink(path)
        return True
    except FileNotFoundError:
        return False
    except OSError:
        return False


def _stop_running_bridge(port: int) -> bool:
    if not (1024 <= int(port) <= 65535):
        return False
    token = _read_saved_token()
    if not token:
        return False
    req = urllib.request.Request(
        f"http://127.0.0.1:{int(port)}/api/shutdown",
        data=b"",
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Host": f"127.0.0.1:{int(port)}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=1.0) as resp:
            if resp.status != 200:
                return False
    except (urllib.error.URLError, OSError):
        return False
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", int(port)), timeout=0.15):
                time.sleep(0.1)
        except OSError:
            return True
    return True


def _configure_headless_stdio(quiet: bool) -> bool:
    """Redirect stdout/stderr to a private log file when running under pythonw.exe
    or with --quiet. Returns True when an interactive terminal stream is attached."""
    needs_redirect = quiet or sys.stdout is None or sys.stderr is None
    if not needs_redirect:
        return True
    try:
        cfg_dir = _get_config_dir()
        os.makedirs(cfg_dir, exist_ok=True)
        _harden_permissions(cfg_dir, is_dir=True)
        log_path = _get_log_path()
        mode = "a"
        try:
            if os.path.exists(log_path) and os.path.getsize(log_path) > 256 * 1024:
                mode = "w"
        except OSError:
            pass
        stream = open(log_path, mode, encoding="utf-8", errors="replace", buffering=1)
        sys.stdout = stream
        sys.stderr = stream
    except OSError:
        devnull = open(os.devnull, "w", encoding="utf-8")
        sys.stdout = devnull
        sys.stderr = devnull
    return False


def _handle_utility_flags_early(argv: list[str]) -> None:
    if not any(
        flag in argv for flag in ("--init-token", "--delete-token", "--stop-running")
    ):
        return
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--init-token", action="store_true")
    parser.add_argument("--rotate-token", action="store_true")
    parser.add_argument("--delete-token", action="store_true")
    parser.add_argument("--stop-running", action="store_true")
    known, _ = parser.parse_known_args(argv)
    if known.stop_running:
        _stop_running_bridge(known.port)
    if known.delete_token:
        _delete_saved_token()
    if known.init_token:
        tok, _ = _load_or_create_persistent_token(rotate=known.rotate_token)
        if sys.stdout is not None:
            print(tok)
    sys.exit(0)


if __name__ == "__main__":
    _handle_utility_flags_early(sys.argv[1:])


def _enable_windows_dpi_awareness() -> bool:
    """Enable per-monitor DPI awareness on Windows before importing pyautogui
    so pyautogui.size() and click coordinates match mss physical pixels 1:1."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes  # noqa: PLC0415

        windll = getattr(ctypes, "windll", None)
        if windll is None:
            return False
        try:
            # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
                return True
        except Exception:
            pass
        for level in (2, 1):  # 2 = Per-Monitor, 1 = System DPI aware
            try:
                hr = windll.shcore.SetProcessDpiAwareness(level)
                if hr in (0, -2147024891):  # S_OK or E_ACCESSDENIED (already set)
                    return True
            except Exception:
                continue
        try:
            return bool(windll.user32.SetProcessDPIAware())
        except Exception:
            return False
    except Exception:
        return False


IS_DPI_AWARE = _enable_windows_dpi_awareness()
GLOBAL_ESC_ENABLED = False

try:
    import mss
    import pyautogui
    from PIL import Image
except ImportError as exc:
    missing = getattr(exc, "name", str(exc))
    if sys.stderr is not None:
        print(
            f"\n[Jarvis Hands] Missing dependency: {missing}\n"
            "Install the required packages and retry:\n"
            "  pip install pyautogui pillow mss\n",
            file=sys.stderr,
        )
    sys.exit(1)

pyautogui.FAILSAFE = True
pyautogui.PAUSE = 0.015
MAX_BODY_BYTES = 64 * 1024
DEFAULT_CAPTURE_WIDTH = 1280
MIN_CAPTURE_WIDTH = 640
MAX_CAPTURE_WIDTH = 1920
DEFAULT_JPEG_QUALITY = 68
MIN_JPEG_QUALITY = 40
MAX_JPEG_QUALITY = 85
MIN_ACTION_INTERVAL_SEC = 0.04
MAX_BATCH_ACTIONS = 6
ACTIVE_RUN_WINDOW_SEC = 20.0
TYPE_CHUNK_SIZE = 40

ACTION_ALIASES = {
    "click": "click",
    "left_click": "click",
    "leftclick": "click",
    "double_click": "double_click",
    "doubleclick": "double_click",
    "dblclick": "double_click",
    "right_click": "right_click",
    "rightclick": "right_click",
    "move": "move",
    "moveto": "move",
    "move_to": "move",
    "hover": "move",
    "drag": "drag",
    "dragto": "drag",
    "drag_to": "drag",
    "type_text": "type_text",
    "typetext": "type_text",
    "type": "type_text",
    "write": "type_text",
    "press_key": "press_key",
    "presskey": "press_key",
    "press": "press_key",
    "key": "press_key",
    "hotkey": "hotkey",
    "shortcut": "hotkey",
    "scroll": "scroll",
    "wait": "wait",
    "sleep": "wait",
}

_thread_local = threading.local()

DEFAULT_ALLOWED_ORIGINS = {
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://localhost:3000",
    "https://127.0.0.1:3000",
    "https://ais-dev-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app",
    "https://ais-pre-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app",
}

ALLOWED_KEYS = {
    "enter", "return", "tab", "space", "backspace", "delete", "escape", "esc",
    "up", "down", "left", "right", "home", "end", "pageup", "pagedown", "insert",
    "capslock", "shift", "ctrl", "control", "alt", "option", "win", "command", "cmd",
    "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
    "volumemute", "volumeup", "volumedown", "playpause", "nexttrack", "prevtrack",
    *[chr(c) for c in range(ord("a"), ord("z") + 1)],
    *[str(d) for d in range(10)],
    "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`",
}

KEY_ALIASES = {
    "return": "enter",
    "control": "ctrl",
    "cmd": "command",
    "super": "win",
    "meta": "win",
    "windows": "win",
    "lwin": "win",
    "rwin": "win",
    "arrowup": "up",
    "arrowdown": "down",
    "arrowleft": "left",
    "arrowright": "right",
    "del": "delete",
    "pgup": "pageup",
    "pgdn": "pagedown",
    "back": "backspace",
    "bksp": "backspace",
    "spacebar": "space",
    "plus": "+",
    "minus": "-",
    "equal": "=",
    "equals": "=",
    "comma": ",",
    "period": ".",
    "dot": ".",
    "slash": "/",
}

# OS lock / terminate shortcuts are always blocked by the bridge.
BLOCKED_COMBOS = {
    frozenset({"ctrl", "alt", "delete"}),
    frozenset({"ctrl", "alt", "del"}),
    frozenset({"ctrl", "alt", "backspace"}),
    frozenset({"win", "l"}),
    frozenset({"command", "ctrl", "q"}),
    frozenset({"command", "option", "esc"}),
    frozenset({"command", "option", "escape"}),
    frozenset({"alt", "f4"}),
}


class BridgeState:
    def __init__(
        self,
        token: str,
        allowed_origins: set[str],
        port: int = DEFAULT_PORT,
        persistent: bool = False,
    ) -> None:
        self.token = token
        self.allowed_origins = allowed_origins
        self.port = int(port)
        self.persistent = bool(persistent)
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.halted = False
        self.halt_reason = ""
        self.last_action_ts = 0.0
        self.active_until = 0.0
        self.ignore_esc_until = 0.0
        self.recorder = InputRecorder()

    def rotate_token(self) -> str:
        new_token = secrets.token_urlsafe(32)
        with self.lock:
            if self.persistent:
                _write_saved_token(new_token)
            self.token = new_token
        return new_token

    def touch_activity(self, window_sec: float = ACTIVE_RUN_WINDOW_SEC) -> None:
        deadline = time.monotonic() + max(1.0, float(window_sec))
        with self.lock:
            if not self.halted and deadline > self.active_until:
                self.active_until = deadline

    def ignore_self_esc(self, duration_sec: float = 0.28) -> None:
        deadline = time.monotonic() + max(0.05, float(duration_sec))
        with self.lock:
            if deadline > self.ignore_esc_until:
                self.ignore_esc_until = deadline

    def trigger_stop(self, reason: str) -> None:
        self.stop_event.set()
        with self.lock:
            self.halted = True
            self.halt_reason = reason
            self.active_until = 0.0

    def resume(self) -> None:
        self.stop_event.clear()
        with self.lock:
            self.halted = False
            self.halt_reason = ""


def _start_global_esc_watcher(state: BridgeState) -> bool:
    """Watch for the physical Escape key globally on Windows while a task is active."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes  # noqa: PLC0415

        windll = getattr(ctypes, "windll", None)
        if windll is None:
            return False
        get_async_key_state = windll.user32.GetAsyncKeyState
        # Probe once to verify callable
        get_async_key_state(0x1B)
    except Exception:
        return False

    def _watch() -> None:
        was_down = False
        while True:
            try:
                is_down = bool(get_async_key_state(0x1B) & 0x8000)
                if is_down and not was_down:
                    now = time.monotonic()
                    with state.lock:
                        should_stop = (
                            not state.halted
                            and now < state.active_until
                            and now >= state.ignore_esc_until
                        )
                    if should_stop:
                        state.trigger_stop("Stopped with global Escape key.")
                        print("[Jarvis Hands] GLOBAL ESC PRESSED — halted immediately.")
                was_down = is_down
            except Exception:
                pass
            time.sleep(0.035)

    thread = threading.Thread(target=_watch, name="jarvis-esc-watcher", daemon=True)
    thread.start()
    return True


def normalize_origin(raw: str) -> str | None:
    try:
        parsed = urlparse(raw.strip())
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return None
    return f"{parsed.scheme}://{parsed.netloc}".lower()


def normalize_key(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    k = raw.strip().lower()
    k = KEY_ALIASES.get(k, k)
    if k not in ALLOWED_KEYS:
        return None
    if k == "escape":
        return "esc"
    if sys.platform == "darwin" and k == "win":
        return "command"
    if sys.platform != "darwin" and k == "command":
        return "win"
    if sys.platform != "darwin" and k == "option":
        return "alt"
    return k


def norm_to_pixel(val: Any, total: int) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise ValueError("Coordinates must be numeric.")
    clamped = max(0.0, min(1000.0, float(val)))
    return int(round((clamped / 1000.0) * max(1, total - 1)))


def _get_mss():
    sct = getattr(_thread_local, "sct", None)
    if sct is None:
        sct = mss.mss()
        _thread_local.sct = sct
    return sct


def _select_primary_monitor(sct: Any) -> dict[str, Any]:
    monitors = getattr(sct, "monitors", []) or []
    if len(monitors) > 1:
        for mon in monitors[1:]:
            if int(mon.get("left", 0)) == 0 and int(mon.get("top", 0)) == 0:
                return mon
        return monitors[1]
    return monitors[0] if monitors else {"left": 0, "top": 0, "width": 1920, "height": 1080}


def get_primary_monitor_rect(fallback_w: int, fallback_h: int) -> dict[str, int]:
    try:
        sct = _get_mss()
        monitor = _select_primary_monitor(sct)
        return {
            "left": int(monitor.get("left", 0)),
            "top": int(monitor.get("top", 0)),
            "width": int(monitor.get("width", fallback_w)) or int(fallback_w),
            "height": int(monitor.get("height", fallback_h)) or int(fallback_h),
        }
    except Exception:
        return {"left": 0, "top": 0, "width": int(fallback_w), "height": int(fallback_h)}


def map_norm_to_screen(
    nx: Any, ny: Any, logical_w: int, logical_h: int
) -> tuple[int, int]:
    mon = get_primary_monitor_rect(logical_w, logical_h)
    if sys.platform == "win32" and IS_DPI_AWARE and mon["width"] > 0 and mon["height"] > 0:
        px = mon["left"] + norm_to_pixel(nx, mon["width"])
        py = mon["top"] + norm_to_pixel(ny, mon["height"])
    else:
        px = norm_to_pixel(nx, logical_w)
        py = norm_to_pixel(ny, logical_h)
        if mon["width"] > 0 and mon["height"] > 0 and (mon["left"] != 0 or mon["top"] != 0):
            sx = logical_w / float(mon["width"])
            sy = logical_h / float(mon["height"])
            px += int(round(mon["left"] * sx))
            py += int(round(mon["top"] * sy))
    # Only nudge off the exact (0, 0) failsafe corner; preserve clicks along the top/left edges.
    if 0 <= px <= 2 and 0 <= py <= 2:
        px, py = 3, 3
    return px, py


def map_screen_to_norm(
    px: float, py: float, logical_w: int, logical_h: int
) -> tuple[int, int]:
    mon = get_primary_monitor_rect(logical_w, logical_h)
    if sys.platform == "win32" and IS_DPI_AWARE and mon["width"] > 0 and mon["height"] > 0:
        rx = (float(px) - mon["left"]) / float(max(1, mon["width"] - 1))
        ry = (float(py) - mon["top"]) / float(max(1, mon["height"] - 1))
    else:
        ox = 0.0
        oy = 0.0
        if mon["width"] > 0 and mon["height"] > 0 and (mon["left"] != 0 or mon["top"] != 0):
            ox = mon["left"] * (logical_w / float(mon["width"]))
            oy = mon["top"] * (logical_h / float(mon["height"]))
        rx = (float(px) - ox) / float(max(1, logical_w - 1))
        ry = (float(py) - oy) / float(max(1, logical_h - 1))
    nx = int(round(max(0.0, min(1.0, rx)) * 1000.0))
    ny = int(round(max(0.0, min(1.0, ry)) * 1000.0))
    return nx, ny


def _capture_checkpoint_jpeg(
    max_width: int = 480, jpeg_quality: int = 55
) -> dict[str, Any] | None:
    try:
        sct = _get_mss()
        monitor = _select_primary_monitor(sct)
        raw = sct.grab(monitor)
        img = Image.frombytes("RGB", raw.size, raw.rgb)
        orig_w, orig_h = img.size
        if orig_w > max_width:
            ratio = max_width / float(orig_w)
            new_size = (max_width, max(1, int(round(orig_h * ratio))))
            resampling = getattr(Image, "Resampling", Image).LANCZOS
            img = img.resize(new_size, resampling)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=jpeg_quality)
        encoded = base64.b64encode(buf.getvalue()).decode("ascii")
        return {
            "imageBase64": encoded,
            "mimeType": "image/jpeg",
            "width": img.size[0],
            "height": img.size[1],
        }
    except Exception:
        return None


RECORD_MAX_EVENTS = 160
RECORD_MAX_CHECKPOINTS = 8
RECORD_DOUBLE_CLICK_MS = 450.0
RECORD_DOUBLE_CLICK_DIST = 6.0
RECORD_TYPE_MERGE_MS = 1500.0
RECORD_SCROLL_MERGE_MS = 380.0
RECORD_CHECKPOINT_MIN_GAP_MS = 650.0
_MODIFIER_KEYS = {"ctrl", "control", "shift", "alt", "option", "win", "command", "cmd"}
_RECORD_SECRET_RE = re.compile(
    r"(AIza[0-9A-Za-z\-_]{20,}|sk-[A-Za-z0-9_\-]{16,}|ghp_[A-Za-z0-9]{20,}"
    r"|Bearer\s+[A-Za-z0-9._\-]{12,}|\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{3,7}\b)",
    re.IGNORECASE,
)


def _scrub_recorded_text(text: str) -> tuple[str, bool]:
    if not text:
        return "", False
    if _RECORD_SECRET_RE.search(text):
        return "", True
    return text[:1000], False


def detect_recording_backend() -> str:
    if sys.platform == "win32":
        return "win32-hook"
    try:
        if importlib.util.find_spec("pynput") is not None:
            return "pynput"
    except Exception:
        pass
    return "none"


def _format_event_preview(ev: dict[str, Any]) -> str:
    act = str(ev.get("action") or "")
    if act == "click":
        return f"Click ({ev.get('x', 0)}, {ev.get('y', 0)})"
    if act == "double_click":
        return f"Double-click ({ev.get('x', 0)}, {ev.get('y', 0)})"
    if act == "right_click":
        return f"Right-click ({ev.get('x', 0)}, {ev.get('y', 0)})"
    if act == "type_text":
        length = len(str(ev.get("text") or ""))
        suffix = " + Enter" if ev.get("pressEnter") else ""
        return f"Typed {length} chars{suffix}"
    if act == "press_key":
        return f"Press {ev.get('key', 'key')}"
    if act == "hotkey":
        return f"Shortcut {' + '.join(ev.get('keys') or [])}"
    if act == "scroll":
        dy = int(ev.get("deltaY") or 0)
        dx = int(ev.get("deltaX") or 0)
        parts: list[str] = []
        if dy != 0:
            parts.append("up" if dy > 0 else "down")
        if dx != 0:
            parts.append("right" if dx > 0 else "left")
        return f"Scroll {' & '.join(parts) or '0'}"
    return act or "action"


_WIN32_VK_MAP: dict[int, str] = {
    0x08: "backspace",
    0x09: "tab",
    0x0D: "enter",
    0x10: "shift",
    0xA0: "shift",
    0xA1: "shift",
    0x11: "ctrl",
    0xA2: "ctrl",
    0xA3: "ctrl",
    0x12: "alt",
    0xA4: "alt",
    0xA5: "alt",
    0x14: "capslock",
    0x1B: "esc",
    0x20: "space",
    0x21: "pageup",
    0x22: "pagedown",
    0x23: "end",
    0x24: "home",
    0x25: "left",
    0x26: "up",
    0x27: "right",
    0x28: "down",
    0x2D: "insert",
    0x2E: "delete",
    0x5B: "win",
    0x5C: "win",
    0xBA: ";",
    0xBB: "=",
    0xBC: ",",
    0xBD: "-",
    0xBE: ".",
    0xBF: "/",
    0xC0: "`",
    0xDB: "[",
    0xDC: "\\",
    0xDD: "]",
    0xDE: "'",
    **{0x30 + d: str(d) for d in range(10)},
    **{0x41 + i: chr(ord("a") + i) for i in range(26)},
    **{0x70 + i: f"f{i + 1}" for i in range(12)},
}


class InputRecorder:
    """Records normalized mouse/keyboard events for Teach Once workflows.
    Never prints recorded typed text to stdout or log files."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active = False
        self._stopped_by_esc = False
        self._started_ms = 0.0
        self._stopped_ms = 0.0
        self._last_event_ms = 0.0
        self._last_click_px: tuple[float, float] | None = None
        self._last_click_ms = 0.0
        self._last_checkpoint_ms = 0.0
        self._capture_checkpoints = True
        self._max_checkpoints = RECORD_MAX_CHECKPOINTS
        self._events: list[dict[str, Any]] = []
        self._event_times: list[float] = []
        self._checkpoints: dict[str, dict[str, Any]] = {}
        self._checkpoint_queue: queue.Queue[tuple[str, int] | None] | None = None
        self._checkpoint_thread: threading.Thread | None = None
        self._hook_thread: threading.Thread | None = None
        self._hook_thread_id: int | None = None
        self._ready_event: threading.Event | None = None
        self._hook_error: str | None = None
        self._pynput_listeners: list[Any] = []
        self._pynput_mods: set[str] = set()
        self._backend = "none"

    def is_recording(self) -> bool:
        with self._lock:
            return self._active

    def _reset_buffers(self, capture_checkpoints: bool, max_checkpoints: int, now_ms: float) -> None:
        self._active = True
        self._stopped_by_esc = False
        self._started_ms = now_ms
        self._stopped_ms = 0.0
        self._last_event_ms = now_ms
        self._last_click_px = None
        self._last_click_ms = 0.0
        self._last_checkpoint_ms = 0.0
        self._capture_checkpoints = bool(capture_checkpoints)
        self._max_checkpoints = max(0, min(RECORD_MAX_CHECKPOINTS, int(max_checkpoints)))
        self._events = []
        self._event_times = []
        self._checkpoints = {}
        self._hook_error = None
        self._pynput_mods = set()

    def _start_checkpoint_worker(self) -> None:
        if not self._capture_checkpoints or self._max_checkpoints <= 0:
            self._checkpoint_queue = None
            self._checkpoint_thread = None
            return
        q: queue.Queue[tuple[str, int] | None] = queue.Queue(maxsize=self._max_checkpoints + 2)
        self._checkpoint_queue = q

        def _worker() -> None:
            while True:
                item = q.get()
                if item is None:
                    break
                cp_id, ev_idx = item
                snap = _capture_checkpoint_jpeg()
                if snap is not None:
                    with self._lock:
                        if len(self._checkpoints) < self._max_checkpoints:
                            self._checkpoints[cp_id] = {
                                "id": cp_id,
                                "eventIndex": ev_idx,
                                **snap,
                            }

        t = threading.Thread(target=_worker, name="jarvis-rec-checkpoints", daemon=True)
        self._checkpoint_thread = t
        t.start()

    def _enqueue_checkpoint(self, cp_id: str, ev_idx: int) -> None:
        q = self._checkpoint_queue
        if q is None:
            return
        try:
            q.put_nowait((cp_id, ev_idx))
        except queue.Full:
            pass

    def _signal_hook_stop(self) -> None:
        tid = self._hook_thread_id
        if sys.platform == "win32" and tid:
            try:
                import ctypes  # noqa: PLC0415

                ctypes.windll.user32.PostThreadMessageW(int(tid), 0x0012, 0, 0)  # WM_QUIT
            except Exception:
                pass
        for listener in list(self._pynput_listeners):
            try:
                listener.stop()
            except Exception:
                pass

    def _run_win32_hook(self) -> None:
        import ctypes  # noqa: PLC0415
        from ctypes import wintypes  # noqa: PLC0415

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        lresult_t = ctypes.c_ssize_t
        wparam_t = ctypes.c_size_t
        lparam_t = ctypes.c_ssize_t
        ulong_ptr_t = ctypes.c_size_t

        class POINT(ctypes.Structure):
            _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

        class MSLLHOOKSTRUCT(ctypes.Structure):
            _fields_ = [
                ("pt", POINT),
                ("mouseData", wintypes.DWORD),
                ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ulong_ptr_t),
            ]

        class KBDLLHOOKSTRUCT(ctypes.Structure):
            _fields_ = [
                ("vkCode", wintypes.DWORD),
                ("scanCode", wintypes.DWORD),
                ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ulong_ptr_t),
            ]

        hook_proc_t = ctypes.WINFUNCTYPE(lresult_t, ctypes.c_int, wparam_t, lparam_t)
        user32.SetWindowsHookExW.argtypes = [ctypes.c_int, hook_proc_t, wintypes.HINSTANCE, wintypes.DWORD]
        user32.SetWindowsHookExW.restype = wintypes.HHOOK
        user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wparam_t, lparam_t]
        user32.CallNextHookEx.restype = lresult_t
        user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
        user32.UnhookWindowsHookEx.restype = wintypes.BOOL

        def _translate_char(vk_code: int, scan_code: int) -> str | None:
            try:
                kb_state = (ctypes.c_ubyte * 256)()
                if user32.GetAsyncKeyState(0x10) & 0x8000:
                    kb_state[0x10] = 0x80
                if user32.GetKeyState(0x14) & 0x0001:
                    kb_state[0x14] = 0x01
                buf = ctypes.create_unicode_buffer(8)
                hkl = user32.GetKeyboardLayout(0)
                rc = user32.ToUnicodeEx(vk_code, scan_code, kb_state, buf, len(buf), 4, hkl)
                if rc == 1 and buf.value:
                    ch = buf.value[0]
                    if 32 <= ord(ch) <= 126:
                        return ch
            except Exception:
                pass
            return None

        def _mouse_cb(n_code: int, w_param: int, l_param: int) -> int:
            if n_code >= 0 and l_param:
                try:
                    info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                    if not (info.flags & 0x01):  # ignore synthetic LLMHF_INJECTED
                        if w_param == 0x0201:  # WM_LBUTTONDOWN
                            self.record_mouse_click("left", info.pt.x, info.pt.y)
                        elif w_param == 0x0204:  # WM_RBUTTONDOWN
                            self.record_mouse_click("right", info.pt.x, info.pt.y)
                        elif w_param == 0x020A:  # WM_MOUSEWHEEL
                            delta = ctypes.c_short((info.mouseData >> 16) & 0xFFFF).value
                            self.record_mouse_scroll(0, int(delta), info.pt.x, info.pt.y)
                        elif w_param == 0x020E:  # WM_MOUSEHWHEEL
                            delta = ctypes.c_short((info.mouseData >> 16) & 0xFFFF).value
                            self.record_mouse_scroll(int(delta), 0, info.pt.x, info.pt.y)
                except Exception:
                    pass
            return int(user32.CallNextHookEx(None, n_code, w_param, l_param))

        def _kbd_cb(n_code: int, w_param: int, l_param: int) -> int:
            if n_code >= 0 and l_param and w_param in (0x0100, 0x0104):  # KEYDOWN / SYSKEYDOWN
                try:
                    info = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                    if not (info.flags & 0x10):  # ignore synthetic LLKHF_INJECTED
                        vk = int(info.vkCode)
                        key_name = _WIN32_VK_MAP.get(vk, "")
                        mods: set[str] = set()
                        if user32.GetAsyncKeyState(0x11) & 0x8000:
                            mods.add("ctrl")
                        if user32.GetAsyncKeyState(0x12) & 0x8000:
                            mods.add("alt")
                        if user32.GetAsyncKeyState(0x10) & 0x8000:
                            mods.add("shift")
                        if (user32.GetAsyncKeyState(0x5B) & 0x8000) or (user32.GetAsyncKeyState(0x5C) & 0x8000):
                            mods.add("win")
                        ch: str | None = None
                        if not (mods - {"shift"}):
                            if key_name == "space":
                                ch = " "
                            elif key_name not in ("enter", "tab", "backspace", "esc", "delete", "") or vk >= 0xBA:
                                ch = _translate_char(vk, int(info.scanCode))
                        self.record_key_event(key_name, ch, mods)
                except Exception:
                    pass
            return int(user32.CallNextHookEx(None, n_code, w_param, l_param))

        mouse_proc = hook_proc_t(_mouse_cb)
        kbd_proc = hook_proc_t(_kbd_cb)
        h_mouse = user32.SetWindowsHookExW(14, mouse_proc, None, 0)  # WH_MOUSE_LL
        h_kbd = user32.SetWindowsHookExW(13, kbd_proc, None, 0)  # WH_KEYBOARD_LL
        self._hook_thread_id = int(kernel32.GetCurrentThreadId())

        if not h_mouse and not h_kbd:
            self._hook_error = "Windows blocked the input recording hook. Try running Desktop Hands normally (not sandboxed)."
            if self._ready_event:
                self._ready_event.set()
            return

        if self._ready_event:
            self._ready_event.set()

        msg = wintypes.MSG()
        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            if h_mouse:
                user32.UnhookWindowsHookEx(h_mouse)
            if h_kbd:
                user32.UnhookWindowsHookEx(h_kbd)
            self._hook_thread_id = None

    def _start_pynput_hooks(self) -> None:
        from pynput import keyboard, mouse  # type: ignore[import-not-found]  # noqa: PLC0415

        def _mod_for_key(k: Any) -> str | None:
            name = getattr(k, "name", None) or ""
            if name in ("ctrl", "ctrl_l", "ctrl_r"):
                return "ctrl"
            if name in ("alt", "alt_l", "alt_r", "alt_gr"):
                return "alt"
            if name in ("shift", "shift_l", "shift_r"):
                return "shift"
            if name in ("cmd", "cmd_l", "cmd_r", "super"):
                return "command" if sys.platform == "darwin" else "win"
            return None

        def _on_click(x: float, y: float, button: Any, pressed: bool) -> None:
            if not pressed:
                return
            bname = getattr(button, "name", "")
            if bname in ("left", "right"):
                self.record_mouse_click(bname, x, y)

        def _on_scroll(x: float, y: float, dx: float, dy: float) -> None:
            self.record_mouse_scroll(int(round(dx * 120)), int(round(dy * 120)), x, y)

        def _on_press(k: Any) -> None:
            mod = _mod_for_key(k)
            if mod:
                self._pynput_mods.add(mod)
                return
            ch = getattr(k, "char", None)
            name = getattr(k, "name", None) or (ch.lower() if isinstance(ch, str) else "")
            mods = set(self._pynput_mods)
            self.record_key_event(name, ch if isinstance(ch, str) else None, mods)

        def _on_release(k: Any) -> None:
            mod = _mod_for_key(k)
            if mod:
                self._pynput_mods.discard(mod)

        ml = mouse.Listener(on_click=_on_click, on_scroll=_on_scroll)
        kl = keyboard.Listener(on_press=_on_press, on_release=_on_release)
        ml.daemon = True
        kl.daemon = True
        ml.start()
        kl.start()
        self._pynput_listeners = [ml, kl]

    def start(self, capture_checkpoints: bool = True, max_checkpoints: int = RECORD_MAX_CHECKPOINTS) -> str:
        if self.is_recording():
            self.stop()
        backend = detect_recording_backend()
        if backend == "none":
            raise NotImplementedError(
                "Global recording on macOS/Linux requires the optional 'pynput' package "
                "(pip install pynput). You can also add or edit workflow steps manually."
            )
        now_ms = time.monotonic() * 1000.0
        with self._lock:
            self._backend = backend
            self._reset_buffers(capture_checkpoints, max_checkpoints, now_ms)
        self._start_checkpoint_worker()

        if backend == "win32-hook":
            ready = threading.Event()
            self._ready_event = ready
            self._hook_thread = threading.Thread(
                target=self._run_win32_hook, name="jarvis-rec-win32", daemon=True
            )
            self._hook_thread.start()
            ready.wait(timeout=1.8)
            if self._hook_error:
                err = self._hook_error
                self.stop()
                raise RuntimeError(err)
        elif backend == "pynput":
            try:
                self._start_pynput_hooks()
            except Exception as exc:
                self.stop()
                raise RuntimeError(f"Could not start input listener ({type(exc).__name__}).") from exc

        print(f"[Jarvis Hands] Recording started (backend: {backend}).")
        return backend

    def _compute_delay_ms(self, now_ms: float) -> int:
        if not self._events:
            return 0
        gap = max(0.0, now_ms - self._last_event_ms)
        return int(min(15000, round(gap)))

    def record_mouse_click(
        self,
        button: str,
        px: float,
        py: float,
        now_ms: float | None = None,
        screen_size: tuple[int, int] | None = None,
    ) -> None:
        ts = (time.monotonic() * 1000.0) if now_ms is None else float(now_ms)
        if screen_size is not None:
            lw, lh = int(screen_size[0]), int(screen_size[1])
        else:
            lw, lh = pyautogui.size()
            lw, lh = int(lw), int(lh)
        nx, ny = map_screen_to_norm(px, py, lw, lh)
        cp_to_queue: tuple[str, int] | None = None
        with self._lock:
            if not self._active or len(self._events) >= RECORD_MAX_EVENTS:
                return
            if (
                button == "left"
                and self._events
                and self._events[-1].get("action") == "click"
                and self._last_click_px is not None
                and (ts - self._last_click_ms) <= RECORD_DOUBLE_CLICK_MS
                and math.hypot(px - self._last_click_px[0], py - self._last_click_px[1]) <= RECORD_DOUBLE_CLICK_DIST
            ):
                self._events[-1]["action"] = "double_click"
                self._last_click_ms = 0.0
                self._last_click_px = None
                self._last_event_ms = ts
                self._event_times[-1] = ts
                return

            action = "right_click" if button == "right" else "click"
            ev: dict[str, Any] = {
                "action": action,
                "x": nx,
                "y": ny,
                "delayMs": self._compute_delay_ms(ts),
            }
            ev_idx = len(self._events)
            if (
                self._capture_checkpoints
                and self._max_checkpoints > 0
                and len(self._checkpoints) < self._max_checkpoints
                and (self._last_checkpoint_ms == 0.0 or (ts - self._last_checkpoint_ms) >= RECORD_CHECKPOINT_MIN_GAP_MS)
            ):
                cp_id = f"cp-{ev_idx}-{int(ts) % 100000}"
                ev["checkpointId"] = cp_id
                self._last_checkpoint_ms = ts
                cp_to_queue = (cp_id, ev_idx)
            self._events.append(ev)
            self._event_times.append(ts)
            self._last_event_ms = ts
            if button == "left":
                self._last_click_px = (float(px), float(py))
                self._last_click_ms = ts
        if cp_to_queue is not None:
            self._enqueue_checkpoint(cp_to_queue[0], cp_to_queue[1])

    def record_mouse_scroll(
        self,
        dx: int,
        dy: int,
        px: float,
        py: float,
        now_ms: float | None = None,
        screen_size: tuple[int, int] | None = None,
    ) -> None:
        if dx == 0 and dy == 0:
            return
        ts = (time.monotonic() * 1000.0) if now_ms is None else float(now_ms)
        if screen_size is not None:
            lw, lh = int(screen_size[0]), int(screen_size[1])
        else:
            lw, lh = pyautogui.size()
            lw, lh = int(lw), int(lh)
        nx, ny = map_screen_to_norm(px, py, lw, lh)
        with self._lock:
            if not self._active:
                return
            if self._events and self._events[-1].get("action") == "scroll":
                prev = self._events[-1]
                prev_dx = int(prev.get("deltaX") or 0)
                prev_dy = int(prev.get("deltaY") or 0)
                same_dir_y = (dy == 0 and prev_dy == 0) or (dy * prev_dy > 0) or (prev_dy == 0 and dy != 0)
                same_dir_x = (dx == 0 and prev_dx == 0) or (dx * prev_dx > 0) or (prev_dx == 0 and dx != 0)
                if (ts - self._last_event_ms) <= RECORD_SCROLL_MERGE_MS and same_dir_y and same_dir_x:
                    prev["deltaX"] = max(-2000, min(2000, prev_dx + int(dx)))
                    prev["deltaY"] = max(-2000, min(2000, prev_dy + int(dy)))
                    self._last_event_ms = ts
                    self._event_times[-1] = ts
                    return
            if len(self._events) >= RECORD_MAX_EVENTS:
                return
            self._events.append(
                {
                    "action": "scroll",
                    "x": nx,
                    "y": ny,
                    "deltaX": max(-2000, min(2000, int(dx))),
                    "deltaY": max(-2000, min(2000, int(dy))),
                    "delayMs": self._compute_delay_ms(ts),
                }
            )
            self._event_times.append(ts)
            self._last_event_ms = ts

    def record_key_event(
        self,
        key_name: str,
        char: str | None = None,
        modifiers: set[str] | None = None,
        now_ms: float | None = None,
    ) -> None:
        ts = (time.monotonic() * 1000.0) if now_ms is None else float(now_ms)
        mods = {str(m).strip().lower() for m in (modifiers or set()) if m}
        non_shift = {m for m in mods if m != "shift"}
        norm_key = normalize_key(key_name) if key_name else None
        raw_lower = (key_name or "").strip().lower()

        if norm_key == "esc" and not mods:
            with self._lock:
                if not self._active:
                    return
                self._active = False
                self._stopped_by_esc = True
                self._stopped_ms = ts
            self._signal_hook_stop()
            print("[Jarvis Hands] Recording stopped via Esc.")
            return

        if raw_lower in _MODIFIER_KEYS and raw_lower not in ("win", "command", "cmd"):
            return

        with self._lock:
            if not self._active:
                return

            if non_shift and norm_key and norm_key not in ("ctrl", "alt", "shift", "win", "command"):
                ordered: list[str] = []
                for m in ("ctrl", "alt", "shift", "win", "command"):
                    if m in mods:
                        nm = normalize_key(m)
                        if nm and nm not in ordered:
                            ordered.append(nm)
                ordered.append(norm_key)
                if len(ordered) <= 4:
                    canon = set(ordered)
                    if (
                        ("win" in canon or "command" in canon)
                        and self._events
                        and self._events[-1].get("action") == "press_key"
                        and self._events[-1].get("key") in ("win", "command")
                        and self._event_times
                        and (ts - self._event_times[-1]) <= 500.0
                    ):
                        self._events.pop()
                        self._event_times.pop()
                        self._last_event_ms = self._event_times[-1] if self._event_times else self._started_ms
                    if any(blocked.issubset(canon) for blocked in BLOCKED_COMBOS):
                        return
                    if len(self._events) < RECORD_MAX_EVENTS:
                        self._events.append(
                            {
                                "action": "hotkey",
                                "keys": ordered,
                                "delayMs": self._compute_delay_ms(ts),
                            }
                        )
                        self._event_times.append(ts)
                        self._last_event_ms = ts
                return

            if norm_key == "backspace":
                if (
                    self._events
                    and self._events[-1].get("action") == "type_text"
                    and not self._events[-1].get("pressEnter")
                    and (ts - self._last_event_ms) <= RECORD_TYPE_MERGE_MS
                ):
                    cur = str(self._events[-1].get("text") or "")
                    if len(cur) > 1:
                        self._events[-1]["text"] = cur[:-1]
                    else:
                        self._events.pop()
                        self._event_times.pop()
                    self._last_event_ms = ts
                    return
                if len(self._events) < RECORD_MAX_EVENTS:
                    self._events.append({"action": "press_key", "key": "backspace", "delayMs": self._compute_delay_ms(ts)})
                    self._event_times.append(ts)
                    self._last_event_ms = ts
                return

            if norm_key == "enter":
                if (
                    self._events
                    and self._events[-1].get("action") == "type_text"
                    and not self._events[-1].get("pressEnter")
                    and (ts - self._last_event_ms) <= 1200.0
                ):
                    self._events[-1]["pressEnter"] = True
                    self._last_event_ms = ts
                    self._event_times[-1] = ts
                    return
                if len(self._events) < RECORD_MAX_EVENTS:
                    self._events.append({"action": "press_key", "key": "enter", "delayMs": self._compute_delay_ms(ts)})
                    self._event_times.append(ts)
                    self._last_event_ms = ts
                return

            if isinstance(char, str) and len(char) == 1 and 32 <= ord(char) <= 126 and not non_shift:
                if (
                    self._events
                    and self._events[-1].get("action") == "type_text"
                    and not self._events[-1].get("pressEnter")
                    and (ts - self._last_event_ms) <= RECORD_TYPE_MERGE_MS
                    and len(str(self._events[-1].get("text") or "")) < 1000
                ):
                    self._events[-1]["text"] = str(self._events[-1].get("text") or "") + char
                    self._last_event_ms = ts
                    self._event_times[-1] = ts
                    return
                if len(self._events) < RECORD_MAX_EVENTS:
                    self._events.append(
                        {
                            "action": "type_text",
                            "text": char,
                            "pressEnter": False,
                            "delayMs": self._compute_delay_ms(ts),
                        }
                    )
                    self._event_times.append(ts)
                    self._last_event_ms = ts
                return

            if norm_key and len(self._events) < RECORD_MAX_EVENTS:
                self._events.append({"action": "press_key", "key": norm_key, "delayMs": self._compute_delay_ms(ts)})
                self._event_times.append(ts)
                self._last_event_ms = ts

    def status(self) -> dict[str, Any]:
        now_ms = time.monotonic() * 1000.0
        with self._lock:
            end_ms = now_ms if self._active else (self._stopped_ms or now_ms)
            elapsed = max(0, int(round(end_ms - self._started_ms))) if self._started_ms > 0 else 0
            recent = [
                {
                    "action": str(ev.get("action") or ""),
                    "preview": _format_event_preview(ev),
                    "delayMs": int(ev.get("delayMs") or 0),
                }
                for ev in self._events[-6:]
            ]
            return {
                "ok": True,
                "recording": self._active,
                "stoppedByEsc": self._stopped_by_esc,
                "eventCount": len(self._events),
                "elapsedMs": elapsed,
                "checkpointCount": len(self._checkpoints),
                "recentEvents": recent,
                "backend": self._backend,
            }

    def stop(self, trim_last_click: bool = False) -> dict[str, Any]:
        now_ms = time.monotonic() * 1000.0
        with self._lock:
            was_active = self._active
            self._active = False
            if self._stopped_ms == 0.0:
                self._stopped_ms = now_ms
            stop_ms = self._stopped_ms

        self._signal_hook_stop()

        ht = self._hook_thread
        if ht is not None and ht.is_alive() and ht is not threading.current_thread():
            ht.join(timeout=1.2)
        self._hook_thread = None
        self._pynput_listeners = []

        q = self._checkpoint_queue
        ct = self._checkpoint_thread
        if q is not None:
            try:
                q.put_nowait(None)
            except queue.Full:
                pass
        if ct is not None and ct.is_alive() and ct is not threading.current_thread():
            ct.join(timeout=1.0)
        self._checkpoint_queue = None
        self._checkpoint_thread = None

        with self._lock:
            events_out = [dict(ev) for ev in self._events]
            times_out = list(self._event_times)
            if (
                trim_last_click
                and not self._stopped_by_esc
                and events_out
                and events_out[-1].get("action") == "click"
                and times_out
                and (stop_ms - times_out[-1]) <= 650.0
            ):
                removed = events_out.pop()
                cp_id = removed.get("checkpointId")
                if isinstance(cp_id, str):
                    self._checkpoints.pop(cp_id, None)

            kept_cp_ids: set[str] = set()
            for idx, ev in enumerate(events_out):
                if ev.get("action") == "type_text" and isinstance(ev.get("text"), str):
                    scrubbed, redacted = _scrub_recorded_text(ev["text"])
                    ev["text"] = scrubbed
                    if redacted:
                        ev["redacted"] = True
                cp_id = ev.get("checkpointId")
                if isinstance(cp_id, str) and cp_id in self._checkpoints:
                    self._checkpoints[cp_id]["eventIndex"] = idx
                    kept_cp_ids.add(cp_id)
                elif "checkpointId" in ev:
                    ev.pop("checkpointId", None)

            checkpoints_out = [
                dict(cp) for cid, cp in self._checkpoints.items() if cid in kept_cp_ids
            ]
            checkpoints_out.sort(key=lambda c: int(c.get("eventIndex") or 0))
            stopped_by_esc = self._stopped_by_esc
            duration_ms = max(0, int(round(stop_ms - self._started_ms))) if self._started_ms > 0 else 0

        sw, sh = pyautogui.size()
        mon = get_primary_monitor_rect(int(sw), int(sh))
        disp_w = int(mon["width"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(sw)
        disp_h = int(mon["height"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(sh)

        if was_active:
            print(
                f"[Jarvis Hands] Recording stopped ({len(events_out)} events, {len(checkpoints_out)} checkpoints)."
            )
        return {
            "ok": True,
            "recording": False,
            "stoppedByEsc": stopped_by_esc,
            "events": events_out,
            "checkpoints": checkpoints_out,
            "screenWidth": disp_w,
            "screenHeight": disp_h,
            "durationMs": duration_ms,
        }


def _check_failsafe_corner() -> None:
    if not getattr(pyautogui, "FAILSAFE", True):
        return
    try:
        pos = pyautogui.position()
        cur_x, cur_y = int(pos[0]), int(pos[1])
    except Exception:
        return
    if 0 <= cur_x <= 2 and 0 <= cur_y <= 2:
        raise pyautogui.FailSafeException(
            "Cursor moved to top-left failsafe corner (0, 0)."
        )


def capture_screen_payload(
    max_width: int = DEFAULT_CAPTURE_WIDTH,
    jpeg_quality: int = DEFAULT_JPEG_QUALITY,
) -> dict[str, Any]:
    target_w = max(MIN_CAPTURE_WIDTH, min(MAX_CAPTURE_WIDTH, int(max_width)))
    target_q = max(MIN_JPEG_QUALITY, min(MAX_JPEG_QUALITY, int(jpeg_quality)))
    logical_w, logical_h = pyautogui.size()
    sct = _get_mss()
    monitor = _select_primary_monitor(sct)
    raw = sct.grab(monitor)
    img = Image.frombytes("RGB", raw.size, raw.rgb)

    orig_w, orig_h = img.size
    if orig_w > target_w:
        ratio = target_w / float(orig_w)
        new_size = (target_w, max(1, int(round(orig_h * ratio))))
        resampling = getattr(Image, "Resampling", Image).LANCZOS
        img = img.resize(new_size, resampling)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=target_q)
    encoded = base64.b64encode(buf.getvalue()).decode("ascii")

    screen_w, screen_h = (
        (int(orig_w), int(orig_h))
        if (sys.platform == "win32" and IS_DPI_AWARE)
        else (int(logical_w), int(logical_h))
    )

    return {
        "ok": True,
        "mimeType": "image/jpeg",
        "imageBase64": encoded,
        "imageWidth": img.size[0],
        "imageHeight": img.size[1],
        "captureWidth": int(orig_w),
        "captureHeight": int(orig_h),
        "screenWidth": screen_w,
        "screenHeight": screen_h,
        "dpiAware": IS_DPI_AWARE,
        "platform": sys.platform,
    }


def sanitize_typed_text(raw: Any) -> tuple[str, int]:
    if not isinstance(raw, str):
        raise ValueError("text must be a string.")
    trimmed = raw[:1000]
    kept: list[str] = []
    skipped = 0
    for ch in trimmed:
        code = ord(ch)
        if ch in ("\n", "\t") or 32 <= code <= 126:
            kept.append(ch)
        else:
            skipped += 1
    return "".join(kept), skipped


def execute_gui_action(payload: dict[str, Any], state: BridgeState) -> dict[str, Any]:
    if state.stop_event.is_set() or state.halted:
        return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
    _check_failsafe_corner()

    raw_action = str(payload.get("action") or "").strip().lower()
    action = ACTION_ALIASES.get(raw_action, raw_action)
    logical_w, logical_h = pyautogui.size()

    if action == "click":
        x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        pyautogui.click(x=x, y=y, button="left")
        return {"ok": True, "summary": f"Clicked ({x}, {y})"}

    if action == "double_click":
        x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        pyautogui.doubleClick(x=x, y=y, button="left")
        return {"ok": True, "summary": f"Double-clicked ({x}, {y})"}

    if action == "right_click":
        x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        pyautogui.rightClick(x=x, y=y)
        return {"ok": True, "summary": f"Right-clicked ({x}, {y})"}

    if action == "move":
        x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        pyautogui.moveTo(x, y, duration=0.04)
        return {"ok": True, "summary": f"Moved cursor to ({x}, {y})"}

    if action == "drag":
        x1, y1 = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        x2, y2 = map_norm_to_screen(payload.get("toX"), payload.get("toY"), logical_w, logical_h)
        pyautogui.moveTo(x1, y1, duration=0.04)
        _check_failsafe_corner()
        pyautogui.dragTo(x2, y2, duration=0.18, button="left")
        return {"ok": True, "summary": f"Dragged ({x1}, {y1}) to ({x2}, {y2})"}

    if action == "type_text":
        if payload.get("x") is not None and payload.get("y") is not None:
            x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
            pyautogui.click(x=x, y=y)
            time.sleep(0.03)

        text, skipped = sanitize_typed_text(payload.get("text"))
        if not text:
            raise ValueError(
                "Only standard keyboard characters can be typed automatically. Copy the text from the panel for non-ASCII scripts."
            )

        lines = text.split("\n")
        for idx, line in enumerate(lines):
            for start in range(0, len(line), TYPE_CHUNK_SIZE):
                if state.stop_event.is_set() or state.halted:
                    return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                _check_failsafe_corner()
                pyautogui.write(line[start : start + TYPE_CHUNK_SIZE], interval=0.002)
            if idx < len(lines) - 1:
                if state.stop_event.is_set() or state.halted:
                    return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                pyautogui.press("enter")

        should_enter = payload.get("pressEnter") is True or payload.get("press_enter") is True
        if should_enter and not state.stop_event.is_set() and not state.halted:
            pyautogui.press("enter")

        note = f" ({skipped} unsupported char skipped)" if skipped else ""
        return {"ok": True, "summary": f"Typed {len(text)} chars{note}", "skippedChars": skipped}

    if action == "press_key":
        raw_key = payload.get("key")
        raw_keys = payload.get("keys")
        if isinstance(raw_keys, list) and len(raw_keys) > 0:
            action = "hotkey"
        elif isinstance(raw_key, str) and "+" in raw_key and len(raw_key.strip()) > 1:
            parts = [p.strip() for p in raw_key.split("+") if p.strip()]
            if len(parts) >= 2:
                payload = {**payload, "keys": parts}
                action = "hotkey"
            else:
                raw_key = parts[0] if parts else ""
        if action == "press_key":
            key = normalize_key(raw_key)
            if not key:
                raise ValueError("Unsupported or missing key name.")
            if key == "esc":
                state.ignore_self_esc()
            pyautogui.press(key)
            return {"ok": True, "summary": f"Pressed {key}"}

    if action == "hotkey":
        raw_keys = payload.get("keys")
        if isinstance(raw_keys, str) and "+" in raw_keys:
            raw_keys = [p.strip() for p in raw_keys.split("+") if p.strip()]
        if not isinstance(raw_keys, list) or not (1 <= len(raw_keys) <= 4):
            raise ValueError("keys must contain 1 to 4 key names.")
        normalized: list[str] = []
        canonical_check: set[str] = set()
        for item in raw_keys:
            nk = normalize_key(item)
            if not nk:
                raise ValueError(f"Unsupported key in shortcut: {item!r}")
            normalized.append(nk)
            canonical_check.add(str(item).strip().lower())
            canonical_check.add(nk)

        for blocked in BLOCKED_COMBOS:
            if blocked.issubset(canonical_check):
                raise PermissionError(
                    f"Shortcut {' + '.join(normalized)} is blocked for safety."
                )

        if "esc" in normalized:
            state.ignore_self_esc()
        if len(normalized) == 1:
            pyautogui.press(normalized[0])
        else:
            pyautogui.hotkey(*normalized)
        return {"ok": True, "summary": f"Pressed {' + '.join(normalized)}"}

    if action == "scroll":
        raw_dx = payload.get("deltaX") if payload.get("deltaX") is not None else payload.get("dx")
        raw_dy = payload.get("deltaY") if payload.get("deltaY") is not None else payload.get("dy")
        if raw_dx is None and raw_dy is None:
            raw_dx = 0
            raw_dy = -500
        dx = 0
        dy = 0
        if raw_dx is not None:
            if isinstance(raw_dx, bool) or not isinstance(raw_dx, (int, float)):
                raise ValueError("dx / deltaX must be numeric.")
            dx = int(max(-2000, min(2000, round(raw_dx))))
        if raw_dy is not None:
            if isinstance(raw_dy, bool) or not isinstance(raw_dy, (int, float)):
                raise ValueError("dy / deltaY must be numeric.")
            dy = int(max(-2000, min(2000, round(raw_dy))))

        def _do_hscroll(amount: int, sx: int | None = None, sy: int | None = None) -> None:
            try:
                if sx is not None and sy is not None:
                    pyautogui.hscroll(amount, x=sx, y=sy)
                else:
                    pyautogui.hscroll(amount)
            except NotImplementedError:
                if sys.platform == "win32":
                    import ctypes  # noqa: PLC0415

                    if sx is not None and sy is not None:
                        pyautogui.moveTo(sx, sy, duration=0.02)
                    ctypes.windll.user32.mouse_event(0x01000, 0, 0, int(amount), 0)

        has_xy = payload.get("x") is not None and payload.get("y") is not None
        if has_xy:
            x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
            if dy != 0:
                pyautogui.scroll(dy, x=x, y=y)
            if dx != 0:
                _do_hscroll(dx, x, y)
        else:
            if dy != 0:
                pyautogui.scroll(dy)
            if dx != 0:
                _do_hscroll(dx)

        parts_desc: list[str] = []
        if dy != 0:
            parts_desc.append(f"{'up' if dy > 0 else 'down'} ({abs(dy)})")
        if dx != 0:
            parts_desc.append(f"{'right' if dx > 0 else 'left'} ({abs(dx)})")
        if not parts_desc:
            parts_desc.append("0")
        return {"ok": True, "summary": f"Scrolled {', '.join(parts_desc)}"}

    if action == "wait":
        raw_ms = payload.get("waitMs") if payload.get("waitMs") is not None else payload.get("ms", 400)
        if isinstance(raw_ms, bool) or not isinstance(raw_ms, (int, float)):
            raw_ms = 400
        wait_sec = max(0.05, min(5.0, float(raw_ms) / 1000.0))
        deadline = time.monotonic() + wait_sec
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            if state.stop_event.wait(timeout=min(0.08, rem)) or state.halted:
                return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
            _check_failsafe_corner()
        return {"ok": True, "summary": f"Waited {int(round(wait_sec * 1000))} ms"}

    raise ValueError(f"Unsupported action: {action!r}")


def make_handler(state: BridgeState) -> type[BaseHTTPRequestHandler]:
    class HandsHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = f"JarvisHandsBridge/{BRIDGE_VERSION}"
        sys_version = ""

        def log_message(self, fmt: str, *args: Any) -> None:
            # Suppress default verbose access logging to keep terminal clean.
            return

        def _is_valid_host(self) -> bool:
            host = (self.headers.get("Host") or "").strip().lower()
            if not host:
                return True
            return host in {
                "localhost",
                "127.0.0.1",
                "[::1]",
                f"localhost:{state.port}",
                f"127.0.0.1:{state.port}",
                f"[::1]:{state.port}",
            }

        def _validated_origin(self, require_present: bool = False) -> tuple[bool, str | None]:
            raw_origin = self.headers.get("Origin")
            if not raw_origin:
                return (not require_present, None)
            norm = normalize_origin(raw_origin)
            if norm and norm in state.allowed_origins:
                return (True, raw_origin)
            return (False, None)

        def _send_json(
            self,
            status: int,
            body: dict[str, Any],
            origin: str | None = None,
        ) -> None:
            encoded = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.end_headers()
            self.wfile.write(encoded)

        def _is_authorized(self) -> bool:
            header = self.headers.get("Authorization", "")
            if not header.startswith("Bearer "):
                return False
            supplied = header[7:].strip()
            with state.lock:
                current = state.token
            return bool(supplied) and hmac.compare_digest(supplied, current)

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length", "0")
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise ValueError("Invalid Content-Length.") from exc
            if length < 0 or length > MAX_BODY_BYTES:
                raise ValueError("Request body exceeds size limit.")
            if length == 0:
                return {}
            data = self.rfile.read(length)
            parsed = json.loads(data.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object.")
            return parsed

        def do_OPTIONS(self) -> None:
            if not self._is_valid_host():
                self.send_response(HTTPStatus.FORBIDDEN)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            ok, origin = self._validated_origin(require_present=True)
            if not ok or not origin:
                self.send_response(HTTPStatus.FORBIDDEN)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Content-Length", "0")
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            if self.headers.get("Access-Control-Request-Private-Network") == "true":
                self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self) -> None:
            if not self._is_valid_host():
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Host not allowed."})
                return
            ok, origin = self._validated_origin(require_present=False)
            if not ok:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed."})
                return

            parsed_url = urlparse(self.path)
            path = parsed_url.path
            if path == "/health":
                if self._is_authorized():
                    w, h = pyautogui.size()
                    mon = get_primary_monitor_rect(int(w), int(h))
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "authorized": True,
                            "supportsBatch": True,
                            "supportsRecording": detect_recording_backend() != "none",
                            "recordingBackend": detect_recording_backend(),
                            "version": BRIDGE_VERSION,
                            "persistentToken": state.persistent,
                            "dpiAware": IS_DPI_AWARE,
                            "globalEsc": GLOBAL_ESC_ENABLED,
                            "halted": state.halted,
                            "haltReason": state.halt_reason,
                            "platform": sys.platform,
                            "screenWidth": int(mon["width"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(w),
                            "screenHeight": int(mon["height"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(h),
                            "monitor": mon,
                        },
                        origin,
                    )
                else:
                    self._send_json(
                        HTTPStatus.OK,
                        {"ok": True, "authorized": False, "pairingRequired": True},
                        origin,
                    )
                return

            if not self._is_authorized():
                self._send_json(
                    HTTPStatus.UNAUTHORIZED,
                    {"error": "Invalid or missing pairing token."},
                    origin,
                )
                return

            if path == "/api/screen":
                try:
                    qs = parse_qs(parsed_url.query)
                    try:
                        req_w = int(qs.get("w", [str(DEFAULT_CAPTURE_WIDTH)])[0])
                    except ValueError:
                        req_w = DEFAULT_CAPTURE_WIDTH
                    try:
                        req_q = int(qs.get("q", [str(DEFAULT_JPEG_QUALITY)])[0])
                    except ValueError:
                        req_q = DEFAULT_JPEG_QUALITY
                    if qs.get("active", ["0"])[0] == "1":
                        state.touch_activity()
                    payload = capture_screen_payload(max_width=req_w, jpeg_quality=req_q)
                    payload["halted"] = state.halted
                    payload["haltReason"] = state.halt_reason
                    self._send_json(HTTPStatus.OK, payload, origin)
                except Exception as exc:
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {
                            "error": (
                                f"Screen capture failed ({type(exc).__name__}). "
                                "On macOS, grant Screen Recording permission in System Settings."
                            )
                        },
                        origin,
                    )
                return

            if path == "/api/record/status":
                self._send_json(HTTPStatus.OK, state.recorder.status(), origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."}, origin)

        def do_POST(self) -> None:
            if not self._is_valid_host():
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Host not allowed."})
                return
            ok, origin = self._validated_origin(require_present=False)
            if not ok:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed."})
                return

            if not self._is_authorized():
                self._send_json(
                    HTTPStatus.UNAUTHORIZED,
                    {"error": "Invalid or missing pairing token."},
                    origin,
                )
                return

            path = urlparse(self.path).path

            if path == "/api/token/rotate":
                try:
                    new_token = state.rotate_token()
                    print("[Jarvis Hands] Pairing token rotated.")
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "token": new_token,
                            "persistentToken": state.persistent,
                        },
                        origin,
                    )
                except OSError:
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {"error": "Could not write the rotated pairing token to disk."},
                        origin,
                    )
                return

            if path == "/api/shutdown":
                peer = self.client_address[0] if self.client_address else ""
                if peer not in ("127.0.0.1", "::1"):
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "Loopback only."}, origin)
                    return
                state.trigger_stop("Shutting down.")
                try:
                    state.recorder.stop()
                except Exception:
                    pass
                print("[Jarvis Hands] Shutdown requested.")
                self._send_json(HTTPStatus.OK, {"ok": True}, origin)
                threading.Timer(0.06, self.server.shutdown).start()
                return

            if path == "/api/record/start":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return
                cap_cp = body.get("captureCheckpoints", True) is not False
                try:
                    max_cp = int(body.get("maxCheckpoints", RECORD_MAX_CHECKPOINTS))
                except (TypeError, ValueError):
                    max_cp = RECORD_MAX_CHECKPOINTS
                try:
                    backend = state.recorder.start(
                        capture_checkpoints=cap_cp,
                        max_checkpoints=max_cp,
                    )
                    self._send_json(
                        HTTPStatus.OK,
                        {"ok": True, "recording": True, "backend": backend},
                        origin,
                    )
                except NotImplementedError as exc:
                    self._send_json(HTTPStatus.NOT_IMPLEMENTED, {"error": str(exc)}, origin)
                except RuntimeError as exc:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)}, origin)
                return

            if path == "/api/record/stop":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return
                trim_last = body.get("trimLastClick") is True
                result = state.recorder.stop(trim_last_click=trim_last)
                self._send_json(HTTPStatus.OK, result, origin)
                return

            if path == "/api/stop":
                state.trigger_stop("Stopped from J.A.R.V.I.S. kill switch.")
                print("[Jarvis Hands] STOP triggered.")
                self._send_json(HTTPStatus.OK, {"ok": True, "halted": True}, origin)
                return

            if path == "/api/resume":
                state.resume()
                print("[Jarvis Hands] Resumed and ready.")
                self._send_json(HTTPStatus.OK, {"ok": True, "halted": False}, origin)
                return

            if path == "/api/action":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return

                with state.lock:
                    if state.halted:
                        self._send_json(
                            HTTPStatus.CONFLICT,
                            {
                                "error": state.halt_reason
                                or "Bridge is halted. Click Resume or Start Task again.",
                                "halted": True,
                            },
                            origin,
                        )
                        return
                    now = time.monotonic()
                    elapsed = now - state.last_action_ts
                    if elapsed < MIN_ACTION_INTERVAL_SEC:
                        time.sleep(MIN_ACTION_INTERVAL_SEC - elapsed)
                    state.last_action_ts = time.monotonic()
                    state.active_until = max(state.active_until, state.last_action_ts + ACTIVE_RUN_WINDOW_SEC)

                try:
                    result = execute_gui_action(body, state)
                    action_name = str(body.get("action") or "action")
                    if result.get("halted"):
                        self._send_json(HTTPStatus.CONFLICT, result, origin)
                        return
                    state.touch_activity()
                    print(f"[Jarvis Hands] {action_name}: {result.get('summary', 'done')}")
                    self._send_json(HTTPStatus.OK, result, origin)
                except pyautogui.FailSafeException:
                    state.trigger_stop("Failsafe triggered (cursor moved to top-left corner).")
                    print("[Jarvis Hands] FAILSAFE TRIGGERED — halted immediately.")
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {
                            "error": "Failsafe triggered because the mouse moved to the top-left corner.",
                            "halted": True,
                            "failsafe": True,
                        },
                        origin,
                    )
                except PermissionError as exc:
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)}, origin)
                except ValueError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                except Exception as exc:
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {
                            "error": (
                                f"Action failed ({type(exc).__name__}). "
                                "On macOS, grant Accessibility permission to Terminal/Python."
                            )
                        },
                        origin,
                    )
                return

            if path == "/api/actions":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return

                raw_actions = body.get("actions")
                if not isinstance(raw_actions, list) or not (1 <= len(raw_actions) <= MAX_BATCH_ACTIONS):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"error": f"actions must be a list of 1 to {MAX_BATCH_ACTIONS} steps."},
                        origin,
                    )
                    return

                with state.lock:
                    if state.halted:
                        self._send_json(
                            HTTPStatus.CONFLICT,
                            {
                                "error": state.halt_reason
                                or "Bridge is halted. Click Resume or Start Task again.",
                                "halted": True,
                                "results": [],
                            },
                            origin,
                        )
                        return

                results: list[dict[str, Any]] = []
                for idx, item in enumerate(raw_actions):
                    if state.stop_event.is_set() or state.halted:
                        stop_msg = state.halt_reason or "Stopped by user."
                        results.append({"ok": False, "halted": True, "error": stop_msg})
                        self._send_json(
                            HTTPStatus.CONFLICT,
                            {"ok": False, "halted": True, "error": stop_msg, "results": results},
                            origin,
                        )
                        return
                    if not isinstance(item, dict):
                        err = f"Action #{idx + 1} must be an object."
                        results.append({"ok": False, "error": err})
                        self._send_json(
                            HTTPStatus.BAD_REQUEST,
                            {"ok": False, "error": err, "results": results},
                            origin,
                        )
                        return
                    with state.lock:
                        now = time.monotonic()
                        elapsed = now - state.last_action_ts
                        if elapsed < MIN_ACTION_INTERVAL_SEC:
                            time.sleep(MIN_ACTION_INTERVAL_SEC - elapsed)
                        state.last_action_ts = time.monotonic()
                        state.active_until = max(state.active_until, state.last_action_ts + ACTIVE_RUN_WINDOW_SEC)
                    try:
                        res = execute_gui_action(item, state)
                        results.append(res)
                        action_name = str(item.get("action") or "action")
                        print(f"[Jarvis Hands] {action_name}: {res.get('summary', 'done')}")
                        if res.get("halted"):
                            self._send_json(
                                HTTPStatus.CONFLICT,
                                {
                                    "ok": False,
                                    "halted": True,
                                    "error": res.get("error") or state.halt_reason or "Stopped by user.",
                                    "results": results,
                                },
                                origin,
                            )
                            return
                        if not res.get("ok"):
                            self._send_json(
                                HTTPStatus.OK,
                                {"ok": False, "error": res.get("error"), "results": results},
                                origin,
                            )
                            return
                    except pyautogui.FailSafeException:
                        state.trigger_stop("Failsafe triggered (cursor moved to top-left corner).")
                        print("[Jarvis Hands] FAILSAFE TRIGGERED — halted immediately.")
                        err = "Failsafe triggered because the mouse moved to the top-left corner."
                        results.append({"ok": False, "error": err, "failsafe": True})
                        self._send_json(
                            HTTPStatus.CONFLICT,
                            {"ok": False, "error": err, "halted": True, "failsafe": True, "results": results},
                            origin,
                        )
                        return
                    except PermissionError as exc:
                        results.append({"ok": False, "error": str(exc)})
                        self._send_json(
                            HTTPStatus.FORBIDDEN,
                            {"ok": False, "error": str(exc), "results": results},
                            origin,
                        )
                        return
                    except ValueError as exc:
                        results.append({"ok": False, "error": str(exc)})
                        self._send_json(
                            HTTPStatus.BAD_REQUEST,
                            {"ok": False, "error": str(exc), "results": results},
                            origin,
                        )
                        return
                    except Exception as exc:
                        err = (
                            f"Action failed ({type(exc).__name__}). "
                            "On macOS, grant Accessibility permission to Terminal/Python."
                        )
                        results.append({"ok": False, "error": err})
                        self._send_json(
                            HTTPStatus.INTERNAL_SERVER_ERROR,
                            {"ok": False, "error": err, "results": results},
                            origin,
                        )
                        return

                state.touch_activity()
                self._send_json(HTTPStatus.OK, {"ok": True, "results": results}, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."}, origin)

    return HandsHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="J.A.R.V.I.S. Desktop Hands local bridge")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Local port (default: 47821)")
    parser.add_argument(
        "--allow-origin",
        action="append",
        default=[],
        help="Additional exact origin to allow (e.g. https://your-app.run.app)",
    )
    parser.add_argument(
        "--persist-token",
        action="store_true",
        help="Reuse a saved pairing token in your private user config folder across restarts.",
    )
    parser.add_argument(
        "--rotate-token",
        action="store_true",
        help="Generate a brand-new saved pairing token (used with --persist-token or --init-token).",
    )
    parser.add_argument(
        "--replace",
        action="store_true",
        help="Stop any existing bridge using the same saved pairing token before starting.",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="Run without printing the pairing token (logs go to bridge.log).",
    )
    args = parser.parse_args()

    is_interactive = _configure_headless_stdio(args.quiet)

    if not (1024 <= args.port <= 65535):
        print("[Jarvis Hands] Port must be between 1024 and 65535.", file=sys.stderr)
        sys.exit(1)

    if args.replace:
        _stop_running_bridge(args.port)

    allowed = set(DEFAULT_ALLOWED_ORIGINS)
    for raw in args.allow_origin:
        norm = normalize_origin(raw)
        if not norm:
            print(f"[Jarvis Hands] Ignoring invalid origin: {raw}", file=sys.stderr)
            continue
        allowed.add(norm)

    persistent = bool(args.persist_token or args.rotate_token)
    if persistent:
        token, _ = _load_or_create_persistent_token(rotate=args.rotate_token)
    else:
        token = secrets.token_urlsafe(32)

    global GLOBAL_ESC_ENABLED  # noqa: PLW0603
    state = BridgeState(
        token=token,
        allowed_origins=allowed,
        port=args.port,
        persistent=persistent,
    )
    GLOBAL_ESC_ENABLED = _start_global_esc_watcher(state)

    try:
        server = ThreadingHTTPServer((DEFAULT_HOST, args.port), make_handler(state))
    except OSError as exc:
        print(
            f"[Jarvis Hands] Could not bind 127.0.0.1:{args.port} ({exc}). "
            "An older Desktop Hands window may still be running — close it and retry.",
            file=sys.stderr,
        )
        sys.exit(1)

    sw, sh = pyautogui.size()
    mon = get_primary_monitor_rect(int(sw), int(sh))
    disp_w = int(mon["width"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(sw)
    disp_h = int(mon["height"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(sh)

    print("=" * 64)
    print(f"  J.A.R.V.I.S. Desktop Hands Bridge v{BRIDGE_VERSION} is running")
    print("=" * 64)
    print(f"  Bridge URL    : http://localhost:{args.port}")
    if is_interactive:
        print(f"  Pairing Token : {token}")
        print(f"  Token Mode    : {'Saved (reused across restarts)' if persistent else 'One-time (resets on restart)'}")
    else:
        print("  Token Mode    : Saved (hidden in background log)")
    print(f"  Screen Size   : {disp_w}x{disp_h} (DPI-aware: {'yes' if IS_DPI_AWARE else 'default'})")
    print("  Network Scope : Local computer only (127.0.0.1)")
    esc_note = "Press Esc anywhere, slam" if GLOBAL_ESC_ENABLED else "Slam"
    print(f"  Emergency Stop: {esc_note} mouse to top-left corner, or press Ctrl+C")
    if sys.platform == "darwin":
        print("  macOS Tip     : Allow Screen Recording & Accessibility for this terminal.")
    print("=" * 64)
    if is_interactive:
        print("Paste the Pairing Token into J.A.R.V.I.S. -> Connect Computer.")
        print()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Jarvis Hands] Shutting down cleanly.")
    finally:
        try:
            state.recorder.stop()
        except Exception:
            pass
        server.server_close()


if __name__ == "__main__":
    main()
