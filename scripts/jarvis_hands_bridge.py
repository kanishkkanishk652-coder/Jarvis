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
import asyncio
import base64
import hashlib
import hmac
import importlib.util
import io
import ipaddress
import json
import math
import os
import queue
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import sqlite3
import urllib.error
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib.parse import parse_qs, quote_plus, urlparse

try:
    import ctypes  # noqa: PLC0415
except Exception:  # pragma: no cover - non-standard Python builds
    ctypes = None  # type: ignore[assignment]

try:
    from ctypes import wintypes  # noqa: PLC0415
except Exception:  # pragma: no cover - non-Windows platforms
    wintypes = None  # type: ignore[assignment]

BRIDGE_VERSION = "2.3"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 47821
MAX_DIRECT_TYPE_LEN = 4000
MAX_PASTE_TEXT_LEN = 20000
APPROVAL_TTL_SEC = 120.0
MAX_APPROVAL_NONCES = 1024
_ACTION_DIGEST_FIELDS = (
    "mode",
    "action",
    "app",
    "path",
    "url",
    "query",
    "engine",
    "selector",
    "controlName",
    "controlType",
    "autoId",
    "windowTitle",
    "text",
    "key",
    "keys",
    "x",
    "y",
    "toX",
    "toY",
    "pressEnter",
    "deltaX",
    "deltaY",
)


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

_MISSING_GUI_DEP: str | None = None
mss: Any = None
pyautogui: Any = None
Image: Any = None

try:
    import mss as _mss_mod
    import pyautogui as _pyautogui_mod
    from PIL import Image as _pil_image_mod

    mss = _mss_mod
    pyautogui = _pyautogui_mod
    Image = _pil_image_mod
    pyautogui.FAILSAFE = True
    pyautogui.PAUSE = 0.005
except ImportError as exc:
    _MISSING_GUI_DEP = getattr(exc, "name", str(exc))


def _ensure_gui_dependencies() -> None:
    """Abort with a clear install hint only when GUI/bridge runtime execution actually starts."""
    if _MISSING_GUI_DEP is not None or mss is None or pyautogui is None or Image is None:
        missing = _MISSING_GUI_DEP or "pyautogui / pillow / mss"
        if sys.stderr is not None:
            print(
                f"\n[Jarvis Hands] Missing dependency: {missing}\n"
                "Install the required packages and retry:\n"
                "  pip install pyautogui pillow mss\n",
                file=sys.stderr,
            )
        sys.exit(1)

MAX_BODY_BYTES = 128 * 1024
DEFAULT_CAPTURE_WIDTH = 1280
MIN_CAPTURE_WIDTH = 640
MAX_CAPTURE_WIDTH = 1920
DEFAULT_JPEG_QUALITY = 68
MIN_JPEG_QUALITY = 40
MAX_JPEG_QUALITY = 85
MIN_ACTION_INTERVAL_SEC = 0.015
MAX_BATCH_ACTIONS = 6
HYBRID_MAX_BATCH_STEPS = 16
DEFAULT_STEP_TIMEOUT_MS = 8000
MIN_STEP_TIMEOUT_MS = 1000
MAX_STEP_TIMEOUT_MS = 30000
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_MAX_FRAME_BYTES = 256 * 1024
ACTIVE_RUN_WINDOW_SEC = 20.0
TYPE_CHUNK_SIZE = 80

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
    "escape": "esc",
    "control": "ctrl",
    "lctrl": "ctrl",
    "rctrl": "ctrl",
    "lcontrol": "ctrl",
    "rcontrol": "ctrl",
    "lalt": "alt",
    "ralt": "alt",
    "option": "alt",
    "lshift": "shift",
    "rshift": "shift",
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

# OS lock / terminate / run-dialog shortcuts are always blocked by the bridge.
BLOCKED_COMBOS = {
    frozenset({"ctrl", "alt", "delete"}),
    frozenset({"ctrl", "alt", "del"}),
    frozenset({"ctrl", "alt", "backspace"}),
    frozenset({"ctrl", "shift", "esc"}),
    frozenset({"win", "l"}),
    frozenset({"win", "r"}),
    frozenset({"win", "x"}),
    frozenset({"command", "ctrl", "q"}),
    frozenset({"command", "option", "esc"}),
    frozenset({"command", "option", "escape"}),
    frozenset({"command", "alt", "esc"}),
    frozenset({"alt", "f4"}),
}


def _validate_combo_allowed(raw_keys: list[Any]) -> tuple[list[str], set[str]]:
    """Normalize key names and reject blocked OS shortcuts uniformly."""
    if not isinstance(raw_keys, list) or not (1 <= len(raw_keys) <= 4):
        raise ValueError("keys must contain 1 to 4 key names.")
    normalized: list[str] = []
    canonical_check: set[str] = set()
    for item in raw_keys:
        nk = normalize_key(item)
        if not nk:
            raise ValueError(f"Unsupported key in shortcut: {item!r}")
        nk = KEY_ALIASES.get(nk, nk)
        normalized.append(nk)
        canonical_check.add(str(item).strip().lower())
        canonical_check.add(nk)
    for blocked in BLOCKED_COMBOS:
        canon_blocked = {KEY_ALIASES.get(k, k) for k in blocked}
        if canon_blocked.issubset(canonical_check):
            raise PermissionError(
                f"Shortcut {' + '.join(normalized)} is blocked for safety."
            )
    return normalized, canonical_check


def compute_action_digest(
    step: dict[str, Any],
    active_window: str = "",
) -> str:
    """Compute a deterministic SHA-256 digest binding approvals to exact action args."""
    canonical: dict[str, Any] = {}
    for field in _ACTION_DIGEST_FIELDS:
        if field in step and step[field] is not None:
            val = step[field]
            if field == "action" and isinstance(val, str):
                raw_a = val.strip().lower()
                canonical[field] = ACTION_ALIASES.get(raw_a, raw_a)
            elif field == "mode" and isinstance(val, str):
                canonical[field] = val.strip().lower()
            elif isinstance(val, list):
                canonical[field] = [str(x).strip().lower() for x in val]
            elif isinstance(val, bool):
                canonical[field] = val
            elif isinstance(val, (int, float)):
                canonical[field] = float(val) if isinstance(val, float) else int(val)
            else:
                canonical[field] = str(val)
    if active_window:
        canonical["_sensitiveWindow"] = hashlib.sha256(
            active_window.encode("utf-8", errors="replace")
        ).hexdigest()[:16]
    blob = json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    pad = "=" * ((4 - (len(text) % 4)) % 4)
    return base64.urlsafe_b64decode((text + pad).encode("ascii"))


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
        self._ws_clients: list[Any] = []
        self.playwright_worker: Any = None
        # Ephemeral server-side signing secret for single-use action approvals.
        self._approval_secret = secrets.token_bytes(32)
        self._approval_lock = threading.Lock()
        self._consumed_approvals: dict[str, float] = {}
        # Single-active-run & timed-out mutation quarantine guards.
        self._run_lock = threading.Lock()
        self._active_run_id: str | None = None
        self._active_run_cancel: threading.Event | None = None
        self._in_flight_thread: threading.Thread | None = None
        self._in_flight_cancel: threading.Event | None = None
        self._in_flight_timed_out = False
        self._in_flight_action = ""
        self.perception_monitor: Any = None

    def issue_approval_token(
        self,
        action_digest: str,
        ttl_sec: float = APPROVAL_TTL_SEC,
    ) -> tuple[str, int]:
        exp_ts = time.time() + max(5.0, float(ttl_sec))
        payload = {
            "d": action_digest,
            "e": int(round(exp_ts * 1000)),
            "n": secrets.token_urlsafe(12),
        }
        payload_b64 = _b64url_encode(
            json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        )
        sig = hmac.new(
            self._approval_secret,
            payload_b64.encode("ascii"),
            hashlib.sha256,
        ).digest()
        return f"{payload_b64}.{_b64url_encode(sig)}", payload["e"]

    def verify_and_consume_approval_token(
        self,
        raw_token: Any,
        expected_digest: str,
    ) -> tuple[bool, str]:
        if not isinstance(raw_token, str) or "." not in raw_token:
            return False, "Missing valid action approval token."
        parts = raw_token.strip().split(".")
        if len(parts) != 2:
            return False, "Malformed approval token."
        payload_b64, sig_b64 = parts
        expected_sig = _b64url_encode(
            hmac.new(
                self._approval_secret,
                payload_b64.encode("ascii"),
                hashlib.sha256,
            ).digest()
        )
        if not hmac.compare_digest(sig_b64, expected_sig):
            return False, "Approval token signature is invalid."
        try:
            payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        except Exception:
            return False, "Approval token payload could not be decoded."
        if not isinstance(payload, dict):
            return False, "Invalid approval token payload."
        now_ms = time.time() * 1000.0
        exp_ms = payload.get("e")
        nonce = str(payload.get("n") or "")
        digest = str(payload.get("d") or "")
        if not isinstance(exp_ms, (int, float)) or now_ms > float(exp_ms):
            return False, "Approval token has expired."
        if not digest or not hmac.compare_digest(digest, expected_digest):
            return False, "Approval token does not match this action or its arguments."
        if not nonce:
            return False, "Approval token nonce is missing."
        with self._approval_lock:
            # Prune expired nonces to bound memory.
            cutoff = now_ms
            if len(self._consumed_approvals) > MAX_APPROVAL_NONCES:
                self._consumed_approvals = {
                    k: v for k, v in self._consumed_approvals.items() if v > cutoff
                }
            if nonce in self._consumed_approvals:
                return False, "Approval token was already used."
            self._consumed_approvals[nonce] = float(exp_ms)
        return True, ""

    def check_in_flight_quarantine(self) -> tuple[bool, str]:
        with self._run_lock:
            t = self._in_flight_thread
            if t is not None and not t.is_alive():
                self._in_flight_thread = None
                self._in_flight_cancel = None
                self._in_flight_timed_out = False
                self._in_flight_action = ""
                return False, ""
            if self._in_flight_timed_out and t is not None and t.is_alive():
                act = self._in_flight_action or "previous action"
                return (
                    True,
                    f"Blocked until timed-out operation ({act}) finishes exiting.",
                )
            return False, ""

    def set_in_flight(
        self,
        thread: threading.Thread,
        cancel_event: threading.Event,
        action: str,
    ) -> None:
        with self._run_lock:
            self._in_flight_thread = thread
            self._in_flight_cancel = cancel_event
            self._in_flight_timed_out = False
            self._in_flight_action = action

    def mark_in_flight_timed_out(self, thread: threading.Thread) -> None:
        with self._run_lock:
            if self._in_flight_thread is thread and thread.is_alive():
                self._in_flight_timed_out = True
                if self._in_flight_cancel is not None:
                    self._in_flight_cancel.set()

    def clear_in_flight(self, thread: threading.Thread) -> None:
        with self._run_lock:
            if self._in_flight_thread is thread:
                self._in_flight_thread = None
                self._in_flight_cancel = None
                self._in_flight_timed_out = False
                self._in_flight_action = ""

    def begin_run(self, run_id: str) -> tuple[bool, threading.Event, str]:
        with self._run_lock:
            t = self._in_flight_thread
            if t is not None and not t.is_alive():
                self._in_flight_thread = None
                self._in_flight_cancel = None
                self._in_flight_timed_out = False
                self._in_flight_action = ""
            if self._in_flight_timed_out and t is not None and t.is_alive():
                act = self._in_flight_action or "previous action"
                return (
                    False,
                    threading.Event(),
                    f"Cannot start new run while timed-out operation ({act}) is still exiting.",
                )
            if self._active_run_id is not None:
                return (
                    False,
                    threading.Event(),
                    f"Another desktop run ({self._active_run_id}) is already active.",
                )
            cancel_ev = threading.Event()
            self._active_run_id = run_id
            self._active_run_cancel = cancel_ev
            return True, cancel_ev, ""

    def end_run(self, run_id: str) -> None:
        with self._run_lock:
            if self._active_run_id == run_id:
                self._active_run_id = None
                self._active_run_cancel = None

    def cancel_run(self, run_id: str | None, reason: str) -> bool:
        with self._run_lock:
            active_id = self._active_run_id
            active_cancel = self._active_run_cancel
            in_flight_cancel = self._in_flight_cancel
        if run_id and active_id and run_id != active_id:
            return False
        if active_cancel is not None:
            active_cancel.set()
        if in_flight_cancel is not None:
            in_flight_cancel.set()
        self.trigger_stop(reason)
        return True

    def register_ws(self, client: Any) -> None:
        with self.lock:
            self._ws_clients.append(client)

    def verify_and_register_ws(self, supplied: str, client: Any) -> bool:
        """Atomically verify the pairing token and register the WebSocket client.

        Guards both ``self.token`` and ``self._ws_clients`` under ``self.lock``
        so a concurrent ``rotate_token()`` cannot slip between token verification
        and registration (and avoids nested locks / deadlocks).
        """
        with self.lock:
            if not supplied or not hmac.compare_digest(supplied, self.token):
                return False
            self._ws_clients.append(client)
            return True

    def unregister_ws(self, client: Any) -> None:
        with self.lock:
            if client in self._ws_clients:
                self._ws_clients.remove(client)

    def broadcast_ws(self, payload: dict[str, Any]) -> None:
        with self.lock:
            clients = list(self._ws_clients)
        for client in clients:
            try:
                client.send_json(payload)
            except Exception:
                pass

    def rotate_token(self) -> str:
        new_token = secrets.token_urlsafe(32)
        stale_clients: list[Any] = []
        with self.lock:
            if self.persistent:
                _write_saved_token(new_token)
            self.token = new_token
            stale_clients = list(self._ws_clients)
            self._ws_clients.clear()
        for client in stale_clients:
            try:
                client.send_json({"type": "auth_error", "error": "Pairing token rotated."})
            except Exception:
                pass
            try:
                client.close()
            except Exception:
                pass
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
        with self._run_lock:
            if self._active_run_cancel is not None:
                self._active_run_cancel.set()
            if self._in_flight_cancel is not None:
                self._in_flight_cancel.set()
        with self.lock:
            self.halted = True
            self.halt_reason = reason
            self.active_until = 0.0
        self.broadcast_ws({"type": "halted", "reason": reason})

    def resume(self) -> None:
        blocked, msg = self.check_in_flight_quarantine()
        if blocked:
            raise RuntimeError(msg)
        self.stop_event.clear()
        with self.lock:
            self.halted = False
            self.halt_reason = ""
        self.broadcast_ws({"type": "resumed"})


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
        active_title = _get_active_window_title()
        if _is_sensitive_window_title(active_title):
            return None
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
        self._raw_event_queue: queue.Queue[tuple[Any, ...] | None] | None = None
        self._raw_event_thread: threading.Thread | None = None
        self._cached_screen_size: tuple[int, int] = (1920, 1080)
        self._sensitive_events_redacted = 0
        self._sensitive_checkpoints_blocked = 0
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
        self._sensitive_events_redacted = 0
        self._sensitive_checkpoints_blocked = 0
        self._hook_error = None
        self._pynput_mods = set()

    def _refresh_screen_size(self) -> tuple[int, int]:
        try:
            lw, lh = pyautogui.size()
            self._cached_screen_size = (max(1, int(lw)), max(1, int(lh)))
        except Exception:
            pass
        return self._cached_screen_size

    def _start_raw_event_worker(self) -> None:
        """Process raw mouse/keyboard hook events completely off the OS hook thread."""
        self._refresh_screen_size()
        q: queue.Queue[tuple[Any, ...] | None] = queue.Queue(maxsize=2048)
        self._raw_event_queue = q

        def _worker() -> None:
            last_size_refresh = time.monotonic()
            while True:
                item = q.get()
                if item is None:
                    break
                now_mono = time.monotonic()
                if (now_mono - last_size_refresh) >= 2.0:
                    self._refresh_screen_size()
                    last_size_refresh = now_mono
                try:
                    kind = item[0]
                    if kind == "click":
                        _, button, px, py, ts = item
                        self.record_mouse_click(
                            button,
                            px,
                            py,
                            now_ms=ts,
                            screen_size=self._cached_screen_size,
                        )
                    elif kind == "scroll":
                        _, dx, dy, px, py, ts = item
                        self.record_mouse_scroll(
                            dx,
                            dy,
                            px,
                            py,
                            now_ms=ts,
                            screen_size=self._cached_screen_size,
                        )
                    elif kind == "key":
                        _, key_name, ch, mods, ts = item
                        self.record_key_event(key_name, ch, mods, now_ms=ts)
                except Exception:
                    pass

        t = threading.Thread(target=_worker, name="jarvis-rec-raw-events", daemon=True)
        self._raw_event_thread = t
        t.start()

    def _enqueue_raw_event(self, event: tuple[Any, ...]) -> None:
        q = self._raw_event_queue
        if q is None:
            return
        try:
            q.put_nowait(event)
        except queue.Full:
            pass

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
                if _is_sensitive_window_title(_get_active_window_title()):
                    with self._lock:
                        self._sensitive_checkpoints_blocked += 1
                    continue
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
                    if ord(ch) >= 32 and ch.isprintable():
                        return ch
            except Exception:
                pass
            return None

        def _mouse_cb(n_code: int, w_param: int, l_param: int) -> int:
            # Strict low-level hook discipline: enqueue raw data only, zero blocking/GUI/MSS calls.
            if n_code >= 0 and l_param:
                try:
                    info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                    if not (info.flags & 0x01):  # ignore synthetic LLMHF_INJECTED
                        ts = time.monotonic() * 1000.0
                        if w_param == 0x0201:  # WM_LBUTTONDOWN
                            self._enqueue_raw_event(("click", "left", int(info.pt.x), int(info.pt.y), ts))
                        elif w_param == 0x0204:  # WM_RBUTTONDOWN
                            self._enqueue_raw_event(("click", "right", int(info.pt.x), int(info.pt.y), ts))
                        elif w_param == 0x020A:  # WM_MOUSEWHEEL
                            delta = ctypes.c_short((info.mouseData >> 16) & 0xFFFF).value
                            self._enqueue_raw_event(("scroll", 0, int(delta), int(info.pt.x), int(info.pt.y), ts))
                        elif w_param == 0x020E:  # WM_MOUSEHWHEEL
                            delta = ctypes.c_short((info.mouseData >> 16) & 0xFFFF).value
                            self._enqueue_raw_event(("scroll", int(delta), 0, int(info.pt.x), int(info.pt.y), ts))
                except Exception:
                    pass
            return int(user32.CallNextHookEx(None, n_code, w_param, l_param))

        def _kbd_cb(n_code: int, w_param: int, l_param: int) -> int:
            if n_code >= 0 and l_param and w_param in (0x0100, 0x0104):  # KEYDOWN / SYSKEYDOWN
                try:
                    info = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                    if not (info.flags & 0x10):  # ignore synthetic LLKHF_INJECTED
                        ts = time.monotonic() * 1000.0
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
                        self._enqueue_raw_event(("key", key_name, ch, mods, ts))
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
        self._start_raw_event_worker()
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

        # Sensitive-window protection: never record typed text or shortcuts inside password/banking/login windows.
        active_title = _get_active_window_title()
        if _is_sensitive_window_title(active_title):
            with self._lock:
                if self._active:
                    self._sensitive_events_redacted += 1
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

            if isinstance(char, str) and len(char) == 1 and ord(char) >= 32 and char.isprintable() and not non_shift:
                if (
                    self._events
                    and self._events[-1].get("action") == "type_text"
                    and not self._events[-1].get("pressEnter")
                    and (ts - self._last_event_ms) <= RECORD_TYPE_MERGE_MS
                    and len(str(self._events[-1].get("text") or "")) < MAX_DIRECT_TYPE_LEN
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
                "sensitiveEventsRedacted": self._sensitive_events_redacted,
                "sensitiveCheckpointsBlocked": self._sensitive_checkpoints_blocked,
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

        rq = self._raw_event_queue
        rt = self._raw_event_thread
        if rq is not None:
            try:
                rq.put_nowait(None)
            except queue.Full:
                pass
        if rt is not None and rt.is_alive() and rt is not threading.current_thread():
            rt.join(timeout=1.0)
        self._raw_event_queue = None
        self._raw_event_thread = None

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
    state: BridgeState | None = None,
    approval_token: str | None = None,
) -> dict[str, Any]:
    active_title = _get_active_window_title()
    if _is_sensitive_window_title(active_title):
        screen_step = {"mode": "screen", "action": "capture_screen"}
        digest = compute_action_digest(screen_step, active_window=active_title)
        approved_ok = False
        if state is not None and approval_token:
            approved_ok, _ = state.verify_and_consume_approval_token(approval_token, digest)
        if not approved_ok:
            res: dict[str, Any] = {
                "ok": False,
                "requiresConfirmation": True,
                "sensitiveWindow": True,
                "safetyReason": "A sensitive window (password, login, banking, or vault) is currently active.",
                "error": "Screen capture paused because a sensitive window is active.",
            }
            if state is not None:
                tok, exp_ms = state.issue_approval_token(digest)
                res["approvalToken"] = tok
                res["approvalExpiresAt"] = exp_ms
            return res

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
        resample_enum = getattr(Image, "Resampling", Image)
        resampling = getattr(resample_enum, "BILINEAR", getattr(resample_enum, "LANCZOS", 1))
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


def sanitize_typed_text(
    raw: Any,
    *,
    allow_unicode: bool = False,
    max_len: int = MAX_DIRECT_TYPE_LEN,
) -> tuple[str, int]:
    """Validate typed text without silently truncating content or dropping Unicode."""
    if not isinstance(raw, str):
        raise ValueError("text must be a string.")
    if len(raw) > max_len:
        raise ValueError(
            f"Text length ({len(raw)}) exceeds limit ({max_len}). Refusing to truncate silently."
        )
    kept: list[str] = []
    skipped = 0
    for ch in raw:
        code = ord(ch)
        if ch in ("\n", "\t") or 32 <= code <= 126:
            kept.append(ch)
        elif allow_unicode and code >= 32 and ch != "\x7f" and not (0xD800 <= code <= 0xDFFF):
            kept.append(ch)
        else:
            skipped += 1
    if not allow_unicode and skipped > 0:
        raise ValueError(
            f"Text contains {skipped} non-ASCII/Unicode character(s). Use paste_block or Windows Unicode input so characters are not dropped."
        )
    return "".join(kept), skipped


def _win32_send_unicode_text(
    text: str,
    state: BridgeState,
    cancel_event: threading.Event | None = None,
) -> int:
    """Type full Unicode (including Devanagari/CJK/emoji surrogate pairs) via Win32 SendInput."""
    if sys.platform != "win32" or ctypes is None or wintypes is None:
        raise RuntimeError("Win32 SendInput Unicode typing is available on Windows only.")
    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    INPUT_KEYBOARD = 1
    KEYEVENTF_UNICODE = 0x0004
    KEYEVENTF_KEYUP = 0x0002
    VK_RETURN = 0x0D
    VK_TAB = 0x09

    ulong_ptr_t = ctypes.c_size_t

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", wintypes.WORD),
            ("wScan", wintypes.WORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ulong_ptr_t),
        ]

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", wintypes.LONG),
            ("dy", wintypes.LONG),
            ("mouseData", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ulong_ptr_t),
        ]

    class HARDWAREINPUT(ctypes.Structure):
        _fields_ = [
            ("uMsg", wintypes.DWORD),
            ("wParamL", wintypes.WORD),
            ("wParamH", wintypes.WORD),
        ]

    class _INPUT_UNION(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]

    class INPUT(ctypes.Structure):
        _anonymous_ = ("u",)
        _fields_ = [("type", wintypes.DWORD), ("u", _INPUT_UNION)]

    sent_units = 0
    batch: list[INPUT] = []

    def _flush() -> None:
        nonlocal sent_units
        if not batch:
            return
        arr = (INPUT * len(batch))(*batch)
        user32.SendInput(len(batch), arr, ctypes.sizeof(INPUT))
        sent_units += len(batch) // 2
        batch.clear()

    def _add_vk(vk: int) -> None:
        batch.append(INPUT(type=INPUT_KEYBOARD, ki=KEYBDINPUT(vk, 0, 0, 0, 0)))
        batch.append(INPUT(type=INPUT_KEYBOARD, ki=KEYBDINPUT(vk, 0, KEYEVENTF_KEYUP, 0, 0)))

    def _add_unit(code_unit: int) -> None:
        batch.append(INPUT(type=INPUT_KEYBOARD, ki=KEYBDINPUT(0, code_unit, KEYEVENTF_UNICODE, 0, 0)))
        batch.append(INPUT(type=INPUT_KEYBOARD, ki=KEYBDINPUT(0, code_unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, 0)))

    encoded = text.encode("utf-16le", errors="strict")
    i = 0
    n = len(encoded)
    while i < n:
        if state.stop_event.is_set() or state.halted or (cancel_event is not None and cancel_event.is_set()):
            _flush()
            return sent_units
        unit = int.from_bytes(encoded[i : i + 2], "little")
        i += 2
        if unit == 0x000D:  # CR -> ignore when paired with LF
            continue
        if unit == 0x000A:
            _add_vk(VK_RETURN)
        elif unit == 0x0009:
            _add_vk(VK_TAB)
        else:
            _add_unit(unit)
        if len(batch) >= 64:
            _check_failsafe_corner()
            _flush()
            time.sleep(0.002)
    _flush()
    return sent_units


def _is_cancelled(state: BridgeState, cancel_event: threading.Event | None = None) -> bool:
    return bool(
        state.stop_event.is_set()
        or state.halted
        or (cancel_event is not None and cancel_event.is_set())
    )


def execute_gui_action(
    payload: dict[str, Any],
    state: BridgeState,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    if _is_cancelled(state, cancel_event):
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
        pyautogui.moveTo(x, y, duration=0.0)
        return {"ok": True, "summary": f"Moved cursor to ({x}, {y})"}

    if action == "drag":
        x1, y1 = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
        x2, y2 = map_norm_to_screen(payload.get("toX"), payload.get("toY"), logical_w, logical_h)
        pyautogui.moveTo(x1, y1, duration=0.0)
        _check_failsafe_corner()
        pyautogui.dragTo(x2, y2, duration=0.12, button="left")
        return {"ok": True, "summary": f"Dragged ({x1}, {y1}) to ({x2}, {y2})"}

    if action == "type_text":
        if payload.get("x") is not None and payload.get("y") is not None:
            x, y = map_norm_to_screen(payload.get("x"), payload.get("y"), logical_w, logical_h)
            pyautogui.click(x=x, y=y)
            time.sleep(0.015)

        raw_text = payload.get("text")
        if not isinstance(raw_text, str):
            raise ValueError("text must be a string.")
        if not raw_text:
            raise ValueError("text cannot be empty.")
        has_non_ascii = any(ord(ch) > 126 or (ord(ch) < 32 and ch not in ("\n", "\t")) for ch in raw_text)
        if has_non_ascii:
            validated, _ = sanitize_typed_text(raw_text, allow_unicode=True, max_len=MAX_PASTE_TEXT_LEN)
            if sys.platform == "win32":
                _win32_send_unicode_text(validated, state, cancel_event)
                should_enter = payload.get("pressEnter") is True or payload.get("press_enter") is True
                if should_enter and not _is_cancelled(state, cancel_event):
                    pyautogui.press("enter")
                return {
                    "ok": True,
                    "summary": f"Typed {len(validated)} Unicode chars via SendInput",
                    "verification": {"chars": len(validated), "method": "win32-unicode"},
                }
            # Cross-platform non-Windows fallback: preserve clipboard and paste Unicode without loss.
            prev_ok, prev_clip = _read_clipboard()
            if _copy_to_clipboard(validated):
                try:
                    _check_failsafe_corner()
                    paste_mod = "command" if sys.platform == "darwin" else "ctrl"
                    pyautogui.hotkey(paste_mod, "v")
                    time.sleep(0.08)
                finally:
                    restored = _restore_clipboard(prev_ok, prev_clip)
                should_enter = payload.get("pressEnter") is True or payload.get("press_enter") is True
                if should_enter and not _is_cancelled(state, cancel_event):
                    pyautogui.press("enter")
                return {
                    "ok": True,
                    "summary": f"Typed {len(validated)} Unicode chars via clipboard paste",
                    "verification": {"chars": len(validated), "method": "clipboard-unicode", "clipboardRestored": restored},
                }
            raise ValueError(
                "Unicode text could not be typed without losing characters (clipboard unavailable)."
            )

        text, _ = sanitize_typed_text(raw_text, allow_unicode=False, max_len=MAX_DIRECT_TYPE_LEN)
        lines = text.split("\n")
        for idx, line in enumerate(lines):
            for start in range(0, len(line), TYPE_CHUNK_SIZE):
                if _is_cancelled(state, cancel_event):
                    return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                _check_failsafe_corner()
                pyautogui.write(line[start : start + TYPE_CHUNK_SIZE], interval=0.0)
            if idx < len(lines) - 1:
                if _is_cancelled(state, cancel_event):
                    return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                pyautogui.press("enter")

        should_enter = payload.get("pressEnter") is True or payload.get("press_enter") is True
        if should_enter and not _is_cancelled(state, cancel_event):
            pyautogui.press("enter")

        return {"ok": True, "summary": f"Typed {len(text)} chars", "skippedChars": 0}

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
            normalized, _ = _validate_combo_allowed([raw_key])
            key = normalized[0]
            if key == "esc":
                state.ignore_self_esc()
            pyautogui.press(key)
            return {"ok": True, "summary": f"Pressed {key}"}

    if action == "hotkey":
        raw_keys = payload.get("keys")
        if isinstance(raw_keys, str) and "+" in raw_keys:
            raw_keys = [p.strip() for p in raw_keys.split("+") if p.strip()]
        normalized, _ = _validate_combo_allowed(raw_keys if isinstance(raw_keys, list) else [])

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
                        pyautogui.moveTo(sx, sy, duration=0.0)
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
        wait_sec = max(0.0, min(5.0, float(raw_ms) / 1000.0))
        if wait_sec <= 0.0:
            if state.stop_event.is_set() or state.halted:
                return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
            _check_failsafe_corner()
            return {"ok": True, "summary": "Waited 0 ms"}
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


# ==============================================================================
# v2.0 Hybrid Local Computer Engine: Mode 1 (System) + Mode 2 (Playwright/UIA)
# + Mode 3 (MSS/PyAutoGUI Vision Fallback) + RFC 6455 WebSocket Live Streaming
# ==============================================================================

_SENSITIVE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"\b(delete|remove|erase|wipe|format|unlink|trash|rmdir|recycle\s*bin|del\s+)\b",
            re.IGNORECASE,
        ),
        "Deletes or removes files or data",
    ),
    (
        re.compile(
            r"\b(install|installer|uninstall|winget|choco|pip\s+install|npm\s+install|brew\s+install|apt\s+install|setup\.exe|\.msi\b|\.dmg\b|\.pkg\b)\b",
            re.IGNORECASE,
        ),
        "Installs or uninstalls software",
    ),
    (
        re.compile(
            r"\b(buy|purchase|checkout|place\s+order|pay\b|payment|credit\s*card|debit\s*card|cvv|billing|subscribe|transfer|upi|wire)\b",
            re.IGNORECASE,
        ),
        "Makes a purchase or payment",
    ),
    (
        re.compile(
            r"\b(submit|send\s+email|send\s+message|publish|post\b|confirm\s+submission|file\s+tax|authorize|apply\s+now|register)\b",
            re.IGNORECASE,
        ),
        "Submits an important form or message",
    ),
    (
        re.compile(
            r"\b(password|passcode|otp|one[-\s]*time|2fa|two[-\s]*factor|verification\s+code|pin\b|secret\s+key|api\s+key)\b",
            re.IGNORECASE,
        ),
        "Enters sensitive credentials or verification codes",
    ),
)

_SAFE_APPS_WIN: dict[str, tuple[str, ...]] = {
    "chrome": ("chrome.exe",),
    "google chrome": ("chrome.exe",),
    "edge": ("msedge.exe",),
    "microsoft edge": ("msedge.exe",),
    "firefox": ("firefox.exe",),
    "brave": ("brave.exe",),
    "notepad": ("notepad.exe",),
    "calculator": ("calc.exe",),
    "calc": ("calc.exe",),
    "explorer": ("explorer.exe",),
    "file explorer": ("explorer.exe",),
    "files": ("explorer.exe",),
    "paint": ("mspaint.exe",),
    "settings": ("ms-settings:",),
    "system settings": ("ms-settings:",),
    "vscode": ("code",),
    "vs code": ("code",),
    "code": ("code",),
    "spotify": ("spotify:",),
    "word": ("winword.exe",),
    "excel": ("excel.exe",),
    "powerpoint": ("powerpnt.exe",),
    "outlook": ("outlook.exe",),
    "task manager": ("taskmgr.exe",),
    "taskmgr": ("taskmgr.exe",),
    "clock": ("ms-clock:",),
    "photos": ("ms-photos:",),
    "vlc": ("vlc.exe",),
    "discord": ("discord:",),
    "telegram": ("tg:",),
    "whatsapp": ("whatsapp:",),
    "snipping tool": ("snippingtool.exe",),
}

_SAFE_APPS_MAC: dict[str, str] = {
    "chrome": "Google Chrome",
    "google chrome": "Google Chrome",
    "safari": "Safari",
    "firefox": "Firefox",
    "brave": "Brave Browser",
    "edge": "Microsoft Edge",
    "notes": "Notes",
    "calculator": "Calculator",
    "calc": "Calculator",
    "finder": "Finder",
    "files": "Finder",
    "settings": "System Settings",
    "system settings": "System Settings",
    "vscode": "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "code": "Visual Studio Code",
    "spotify": "Spotify",
    "vlc": "VLC",
    "discord": "Discord",
    "telegram": "Telegram",
    "whatsapp": "WhatsApp",
}

_SAFE_APPS_LINUX: dict[str, tuple[str, ...]] = {
    "chrome": ("google-chrome", "chromium", "chromium-browser"),
    "google chrome": ("google-chrome", "chromium", "chromium-browser"),
    "firefox": ("firefox",),
    "brave": ("brave-browser",),
    "files": ("nautilus", "dolphin", "thunar"),
    "calculator": ("gnome-calculator", "kcalc"),
    "calc": ("gnome-calculator", "kcalc"),
    "notepad": ("gedit", "kate", "mousepad"),
    "vscode": ("code",),
    "vs code": ("code",),
    "code": ("code",),
    "vlc": ("vlc",),
    "spotify": ("spotify",),
}

_SAFE_HOME_SUBDIRS = ("Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos")
_FORBIDDEN_PATH_PARTS = {
    ".ssh",
    ".aws",
    ".gnupg",
    ".env",
    ".git",
    "jarvisdesktophands",
    "jarvis-desktop-hands",
    "id_rsa",
    "id_ed25519",
    "credentials",
}


_HYBRID_CAPS_LOCK = threading.Lock()
_HYBRID_CAPS_CACHE: tuple[float, dict[str, bool]] | None = None
_HYBRID_CAPS_TTL_SEC = 30.0


def detect_hybrid_capabilities(force_refresh: bool = False) -> dict[str, bool]:
    global _HYBRID_CAPS_CACHE
    now = time.monotonic()
    with _HYBRID_CAPS_LOCK:
        if not force_refresh and _HYBRID_CAPS_CACHE is not None:
            ts, cached = _HYBRID_CAPS_CACHE
            if now - ts < _HYBRID_CAPS_TTL_SEC:
                return dict(cached)
    has_playwright = False
    has_pywinauto = False
    try:
        has_playwright = importlib.util.find_spec("playwright") is not None
    except Exception:
        has_playwright = False
    if sys.platform == "win32":
        try:
            has_pywinauto = importlib.util.find_spec("pywinauto") is not None
        except Exception:
            has_pywinauto = False
    result = {
        "system": True,
        "browser": has_playwright,
        "uia": has_pywinauto,
        "vision": True,
        "websocket": True,
    }
    with _HYBRID_CAPS_LOCK:
        _HYBRID_CAPS_CACHE = (now, dict(result))
    return result


def _build_health_payload(state: BridgeState) -> dict[str, Any]:
    w, h = pyautogui.size()
    mon = get_primary_monitor_rect(int(w), int(h))
    modes = detect_hybrid_capabilities()
    return {
        "ok": True,
        "authorized": True,
        "supportsBatch": True,
        "supportsHybrid": True,
        "supportsParallelGroups": True,
        "supportsSkills": True,
        "supportsMacros": True,
        "supportsVerification": True,
        "supportsLocalRecovery": True,
        "supportsQueueCancel": True,
        "supportsActionApprovals": True,
        "supportsSensitiveWindowGuard": True,
        "supportsUnicodeInput": sys.platform == "win32",
        "supportsClipboardRestore": True,
        "supportsSingleActiveRun": True,
        "supportsSqliteTelemetry": True,
        "websocket": True,
        "modes": modes,
        "activeWindow": _get_active_window_title(),
        "supportsRecording": detect_recording_backend() != "none",
        "recordingBackend": detect_recording_backend(),
        "version": BRIDGE_VERSION,
        "persistentToken": state.persistent,
        "tokenMode": "persistent" if state.persistent else "ephemeral",
        "dpiAware": IS_DPI_AWARE,
        "globalEsc": GLOBAL_ESC_ENABLED,
        "halted": state.halted,
        "haltReason": state.halt_reason,
        "platform": sys.platform,
        "screenWidth": int(mon["width"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(w),
        "screenHeight": int(mon["height"]) if (sys.platform == "win32" and IS_DPI_AWARE) else int(h),
        "monitor": mon,
    }


def check_step_safety(step: dict[str, Any]) -> tuple[bool, str]:
    """Return (requires_confirmation, human_readable_reason) for risky desktop actions."""
    if step.get("requiresConfirmation") is True:
        reason = str(step.get("safetyReason") or "").strip()
        return True, reason or "Flagged as a sensitive step requiring your approval."

    fields: list[str] = []
    for k in (
        "action",
        "targetLabel",
        "label",
        "reason",
        "app",
        "path",
        "url",
        "selector",
        "controlName",
        "windowTitle",
        "text",
        "query",
    ):
        val = step.get(k)
        if isinstance(val, str) and val.strip():
            fields.append(val.strip()[:240])
    combined = " | ".join(fields)
    if not combined:
        return False, ""

    # Deleting files/folders or running unknown executables is always sensitive.
    action = str(step.get("action") or "").strip().lower()
    if action in ("delete_file", "delete_folder", "install_software", "run_installer"):
        return True, "Deletes files or installs software."
    if action == "open_application":
        app_raw = str(step.get("app") or "").strip().lower()
        if any(ext in app_raw for ext in (".exe", ".msi", ".bat", ".cmd", ".ps1", ".sh", ".dmg", ".pkg")):
            return True, "Launches an executable or installer file."

    for pattern, reason in _SENSITIVE_PATTERNS:
        if pattern.search(combined):
            return True, reason

    return False, ""


def _resolve_safe_user_path(raw_path: Any) -> str:
    """Resolve a path strictly inside the user's home directory safe folders."""
    home = os.path.realpath(os.path.expanduser("~"))
    if not isinstance(raw_path, str) or not raw_path.strip():
        return os.path.join(home, "Desktop")

    text = raw_path.strip()
    if "\x00" in text:
        raise ValueError("Invalid path.")

    # Normalize common folder shorthand (e.g. "Documents/Reports" or "~/Desktop")
    lower = text.replace("\\", "/").lower()
    if lower in ("~", "home"):
        return home
    if text.startswith("~/") or text.startswith("~\\"):
        candidate = os.path.join(home, text[2:])
    elif os.path.isabs(text):
        candidate = text
    else:
        first_seg = text.replace("\\", "/").split("/", 1)[0].strip().lower()
        matched_sub = next((d for d in _SAFE_HOME_SUBDIRS if d.lower() == first_seg), None)
        if matched_sub is not None:
            rest = text.replace("\\", "/").split("/", 1)
            candidate = os.path.join(home, matched_sub, rest[1]) if len(rest) > 1 else os.path.join(home, matched_sub)
        else:
            candidate = os.path.join(home, text)

    real = os.path.realpath(candidate)
    if real != home and not real.startswith(home + os.sep):
        raise PermissionError("Path access is restricted to your user folders (Desktop, Documents, Downloads, etc.).")

    rel = os.path.relpath(real, home)
    if rel != ".":
        parts = [p.lower() for p in rel.replace("\\", "/").split("/") if p]
        for part in parts:
            if part in _FORBIDDEN_PATH_PARTS or part.startswith(".env"):
                raise PermissionError(f"Access to sensitive folder or file '{part}' is blocked.")
        if parts[0] not in {d.lower() for d in _SAFE_HOME_SUBDIRS}:
            raise PermissionError(
                "Only folders inside Desktop, Documents, Downloads, Pictures, Music, or Videos can be accessed."
            )
    return real


def _validate_browser_url(raw_url: Any) -> str:
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError("URL is required.")
    url = raw_url.strip()
    if len(url) > 2048:
        raise ValueError("URL is too long.")
    parsed = urlparse(url)
    if parsed.scheme.lower() not in ("http", "https"):
        raise PermissionError("Only http:// and https:// web URLs are allowed.")
    if not parsed.hostname:
        raise ValueError("Invalid web URL.")
    if parsed.username or parsed.password:
        raise PermissionError("URLs containing embedded credentials are blocked.")
    host = parsed.hostname.strip().lower()
    if host in ("metadata.google.internal", "metadata", "instance-data"):
        raise PermissionError("Access to cloud metadata endpoints is blocked.")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
            raise PermissionError("Access to link-local or special network addresses is blocked.")
    except ValueError:
        pass
    return url


def _list_windows_native() -> list[dict[str, Any]]:
    windows: list[dict[str, Any]] = []
    if sys.platform == "win32":
        import ctypes  # noqa: PLC0415
        from ctypes import wintypes  # noqa: PLC0415

        user32 = ctypes.windll.user32
        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _enum_cb(hwnd: Any, _lparam: Any) -> bool:
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            title = buf.value.strip()
            if not title:
                return True
            rect = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            windows.append(
                {
                    "hwnd": int(hwnd),
                    "title": title,
                    "rect": {
                        "left": int(rect.left),
                        "top": int(rect.top),
                        "width": max(0, int(rect.right - rect.left)),
                        "height": max(0, int(rect.bottom - rect.top)),
                    },
                }
            )
            return True

        user32.EnumWindows(WNDENUMPROC(_enum_cb), 0)
        return windows

    if sys.platform == "darwin":
        script = (
            'tell application "System Events" to get {name, title of every window} '
            'of (every process whose visible is true)'
        )
        try:
            out = subprocess.check_output(
                ["osascript", "-e", script],
                stderr=subprocess.DEVNULL,
                timeout=3.0,
                text=True,
            )
            for item in out.strip().split(","):
                clean = item.strip()
                if clean and clean != "missing value":
                    windows.append({"title": clean})
        except Exception:
            pass
        return windows

    wmctrl = shutil.which("wmctrl")
    if wmctrl:
        try:
            out = subprocess.check_output(
                [wmctrl, "-l"], stderr=subprocess.DEVNULL, timeout=3.0, text=True
            )
            for line in out.splitlines():
                parts = line.split(None, 3)
                if len(parts) == 4:
                    windows.append({"hwnd": parts[0], "title": parts[3].strip()})
        except Exception:
            pass
    return windows


def _focus_window_native(win: dict[str, Any]) -> bool:
    if sys.platform == "win32" and isinstance(win.get("hwnd"), int):
        import ctypes  # noqa: PLC0415

        user32 = ctypes.windll.user32
        hwnd = win["hwnd"]
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        return bool(user32.SetForegroundWindow(hwnd))
    wmctrl = shutil.which("wmctrl")
    if wmctrl and isinstance(win.get("hwnd"), str):
        try:
            subprocess.run([wmctrl, "-i", "-a", win["hwnd"]], timeout=2.0, check=False)
            return True
        except Exception:
            return False
    return False


def execute_system_action(
    step: dict[str, Any],
    state: BridgeState,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """Mode 1 — Direct OS commands with strict allowlists and zero screenshots."""
    action = str(step.get("action") or "").strip().lower()

    if action == "open_application":
        raw_app = str(step.get("app") or step.get("targetLabel") or "").strip().lower()
        if not raw_app:
            return {
                "ok": False,
                "error": "No application name specified.",
                "fallbackRecommended": True,
            }
        # Normalize common prefix like "open chrome"
        clean_app = re.sub(r"^(open|launch|start)\s+", "", raw_app).strip()
        if sys.platform == "win32":
            targets = _SAFE_APPS_WIN.get(clean_app)
            if not targets:
                return {
                    "ok": False,
                    "error": f"App '{clean_app}' is not in the direct launcher allowlist.",
                    "fallbackRecommended": True,
                }
            target = targets[0]
            if ":" in target:
                os.startfile(target)  # type: ignore[attr-defined]  # noqa: S606
            else:
                exe = shutil.which(target) or target
                if exe.lower().endswith(".exe") or shutil.which(target):
                    subprocess.Popen([exe], shell=False)
                else:
                    os.startfile(target)  # type: ignore[attr-defined]  # noqa: S606
            return {
                "ok": True,
                "summary": f"Opened {clean_app}",
                "verification": {"app": clean_app, "method": "direct-os"},
            }
        if sys.platform == "darwin":
            mac_name = _SAFE_APPS_MAC.get(clean_app)
            if not mac_name:
                return {
                    "ok": False,
                    "error": f"App '{clean_app}' is not in the direct launcher allowlist.",
                    "fallbackRecommended": True,
                }
            subprocess.Popen(["open", "-a", mac_name], shell=False)
            return {
                "ok": True,
                "summary": f"Opened {mac_name}",
                "verification": {"app": mac_name, "method": "direct-os"},
            }
        linux_bins = _SAFE_APPS_LINUX.get(clean_app)
        if not linux_bins:
            return {
                "ok": False,
                "error": f"App '{clean_app}' is not in the direct launcher allowlist.",
                "fallbackRecommended": True,
            }
        found = next((shutil.which(b) for b in linux_bins if shutil.which(b)), None)
        if not found:
            return {
                "ok": False,
                "error": f"App '{clean_app}' is not installed on PATH.",
                "fallbackRecommended": True,
            }
        subprocess.Popen([found], shell=False)
        return {
            "ok": True,
            "summary": f"Opened {clean_app}",
            "verification": {"app": clean_app, "binary": os.path.basename(found)},
        }

    if action == "list_files":
        folder = _resolve_safe_user_path(step.get("path"))
        if not os.path.isdir(folder):
            return {
                "ok": False,
                "error": f"Folder does not exist: {os.path.basename(folder) or folder}",
                "fallbackRecommended": False,
            }
        entries: list[dict[str, Any]] = []
        with os.scandir(folder) as it:
            for entry in it:
                if entry.name.startswith("."):
                    continue
                is_dir = entry.is_dir(follow_symlinks=False)
                entries.append(
                    {
                        "name": entry.name,
                        "type": "folder" if is_dir else "file",
                    }
                )
        entries.sort(key=lambda e: (0 if e["type"] == "folder" else 1, e["name"].lower()))
        shown = entries[:60]
        preview_names = ", ".join(e["name"] for e in shown[:6])
        more = f" (+{len(entries) - 6} more)" if len(entries) > 6 else ""
        return {
            "ok": True,
            "summary": f"Listed {len(entries)} items in {os.path.basename(folder) or 'Home'}: {preview_names}{more}",
            "verification": {
                "folder": os.path.basename(folder) or "Home",
                "count": len(entries),
                "entries": shown,
            },
        }

    if action == "create_folder":
        folder = _resolve_safe_user_path(step.get("path"))
        os.makedirs(folder, exist_ok=True)
        return {
            "ok": True,
            "summary": f"Created folder '{os.path.basename(folder)}'",
            "verification": {"created": True, "folder": os.path.basename(folder)},
        }

    if action == "find_window":
        query = str(step.get("windowTitle") or step.get("query") or step.get("targetLabel") or "").strip().lower()
        if not query:
            wins = _list_windows_native()[:15]
            return {
                "ok": True,
                "summary": f"Found {len(wins)} open windows",
                "verification": {"windows": [w["title"] for w in wins]},
            }
        wins = _list_windows_native()
        matches = [w for w in wins if query in str(w.get("title") or "").lower()]
        if not matches:
            return {
                "ok": False,
                "error": f"No open window matching '{query}'.",
                "fallbackRecommended": True,
            }
        best = matches[0]
        focused = False
        if step.get("focus") is True:
            focused = _focus_window_native(best)
        return {
            "ok": True,
            "summary": (
                f"Focused window '{best['title']}'"
                if focused
                else f"Found window '{best['title']}'"
            ),
            "verification": {
                "windowTitle": best["title"],
                "focused": focused,
                "matchCount": len(matches),
                **({"rect": best["rect"]} if "rect" in best else {}),
            },
        }

    if action == "open_url":
        url = _validate_browser_url(step.get("url"))
        opened = webbrowser.open(url, new=2)
        if not opened:
            return {
                "ok": False,
                "error": "Could not open URL in default browser.",
                "fallbackRecommended": True,
            }
        return {
            "ok": True,
            "summary": f"Opened URL in default browser: {url}",
            "verification": {"url": url, "method": "default-browser"},
        }

    if action == "open_url_or_search":
        target = _resolve_url_or_search(step)
        opened = webbrowser.open(target, new=2)
        if not opened:
            return {
                "ok": False,
                "error": "Could not open URL or search in default browser.",
                "fallbackRecommended": True,
            }
        return {
            "ok": True,
            "summary": f"Opened {target}",
            "verification": {"url": target, "method": "open_url_or_search"},
        }

    if action in ("write_text", "paste_block"):
        delay_ms = _clamp_delay_ms(step.get("delayBeforeMs"))
        if delay_ms > 0:
            if not _sleep_with_failsafe(delay_ms, state, cancel_event):
                return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
        raw_text = step.get("text")
        if not isinstance(raw_text, str) or not raw_text:
            raise ValueError("Text content is required for write_text / paste_block.")
        if len(raw_text) > MAX_PASTE_TEXT_LEN:
            raise ValueError(
                f"Text length ({len(raw_text)}) exceeds limit ({MAX_PASTE_TEXT_LEN}). Refusing to truncate silently."
            )
        text = raw_text
        should_enter = step.get("pressEnter") is True or step.get("press_enter") is True
        has_unicode = any(ord(ch) > 126 or (ord(ch) < 32 and ch not in ("\n", "\t")) for ch in text)
        use_paste = action == "paste_block" or has_unicode or "\n" in text or len(text) > 120
        if use_paste:
            prev_ok, prev_clip = _read_clipboard()
            if _copy_to_clipboard(text):
                try:
                    _check_failsafe_corner()
                    paste_mod = "command" if sys.platform == "darwin" else "ctrl"
                    pyautogui.hotkey(paste_mod, "v")
                    time.sleep(0.08)
                finally:
                    restored = _restore_clipboard(prev_ok, prev_clip)
                if should_enter and not _is_cancelled(state, cancel_event):
                    time.sleep(0.03)
                    pyautogui.press("enter")
                return {
                    "ok": True,
                    "summary": f"Pasted {len(text)} chars via clipboard macro",
                    "verification": {
                        "chars": len(text),
                        "method": "clipboard-paste",
                        "pressedEnter": should_enter,
                        "clipboardRestored": restored,
                    },
                }
        return execute_gui_action({**step, "action": "type_text", "text": text}, state, cancel_event)

    if action in ("type_text", "press_key", "hotkey", "wait"):
        delay_ms = _clamp_delay_ms(step.get("delayBeforeMs"))
        if action == "type_text" and delay_ms > 0:
            if not _sleep_with_failsafe(delay_ms, state, cancel_event):
                return {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
        return execute_gui_action(step, state, cancel_event)

    return {
        "ok": False,
        "error": f"Unsupported system action: {action!r}",
        "fallbackRecommended": True,
    }


def _clamp_delay_ms(raw_val: Any) -> int:
    try:
        n = int(round(float(raw_val or 0)))
    except (TypeError, ValueError):
        return 0
    return max(0, min(5000, n))


def _sleep_with_failsafe(
    delay_ms: int,
    state: BridgeState,
    cancel_event: threading.Event | None = None,
) -> bool:
    deadline = time.monotonic() + (delay_ms / 1000.0)
    while time.monotonic() < deadline:
        if _is_cancelled(state, cancel_event):
            return False
        _check_failsafe_corner()
        remaining = deadline - time.monotonic()
        time.sleep(min(0.05, max(0.005, remaining)))
    return True


def _resolve_url_or_search(step: dict[str, Any]) -> str:
    raw_query = str(step.get("query") or "").strip()
    raw_url = str(step.get("url") or "").strip()
    engine = str(step.get("engine") or "").strip().lower()

    if raw_query:
        if engine == "youtube" or (raw_url and "youtube.com" in raw_url.lower()):
            candidate = f"https://www.youtube.com/results?search_query={quote_plus(raw_query)}"
        elif engine == "bing":
            candidate = f"https://www.bing.com/search?q={quote_plus(raw_query)}"
        elif engine == "duckduckgo":
            candidate = f"https://duckduckgo.com/?q={quote_plus(raw_query)}"
        elif engine == "google" or not raw_url:
            candidate = f"https://www.google.com/search?q={quote_plus(raw_query)}"
        else:
            base = _validate_browser_url(raw_url)
            if "google." in base.lower():
                candidate = f"https://www.google.com/search?q={quote_plus(raw_query)}"
            else:
                candidate = f"{base.rstrip('/')}/?q={quote_plus(raw_query)}"
        return _validate_browser_url(candidate)

    if raw_url:
        return _validate_browser_url(raw_url)

    raise ValueError("open_url_or_search requires a valid http(s) url or a search query.")


def _read_clipboard() -> tuple[bool, str | None]:
    """Snapshot current OS clipboard text without logging it."""
    if sys.platform == "win32" and ctypes is not None and wintypes is not None:
        CF_UNICODETEXT = 13
        user32 = ctypes.windll.user32  # type: ignore[attr-defined]
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        try:
            if not user32.OpenClipboard(None):
                return False, None
            try:
                if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
                    return True, None
                handle = user32.GetClipboardData(CF_UNICODETEXT)
                if not handle:
                    return True, None
                kernel32.GlobalLock.restype = ctypes.c_void_p
                ptr = kernel32.GlobalLock(handle)
                if not ptr:
                    return False, None
                try:
                    return True, ctypes.wstring_at(ptr)
                finally:
                    kernel32.GlobalUnlock(handle)
            finally:
                user32.CloseClipboard()
        except Exception:
            pass
    try:
        import pyperclip  # type: ignore  # noqa: PLC0415

        return True, str(pyperclip.paste())
    except Exception:
        pass
    try:
        if sys.platform == "darwin":
            res = subprocess.run(["pbpaste"], capture_output=True, timeout=2, check=True, shell=False)
            return True, res.stdout.decode("utf-8", errors="replace")
        if sys.platform.startswith("linux"):
            for cmd in (["xclip", "-selection", "clipboard", "-o"], ["xsel", "--clipboard", "--output"]):
                try:
                    res = subprocess.run(cmd, capture_output=True, timeout=2, check=True, shell=False)
                    return True, res.stdout.decode("utf-8", errors="replace")
                except FileNotFoundError:
                    continue
    except Exception:
        return False, None
    return False, None


def _clear_clipboard() -> bool:
    if sys.platform == "win32" and ctypes is not None:
        user32 = ctypes.windll.user32  # type: ignore[attr-defined]
        try:
            if user32.OpenClipboard(None):
                try:
                    user32.EmptyClipboard()
                    return True
                finally:
                    user32.CloseClipboard()
        except Exception:
            return False
    return _copy_to_clipboard("")


def _restore_clipboard(had_snapshot: bool, previous_text: str | None) -> bool:
    if not had_snapshot:
        return False
    if previous_text is None:
        return _clear_clipboard()
    return _copy_to_clipboard(previous_text)


def _copy_to_clipboard(text: str) -> bool:
    """Copy text to OS clipboard safely without shell=True."""
    if sys.platform == "win32" and ctypes is not None and wintypes is not None:
        CF_UNICODETEXT = 13
        GMEM_MOVEABLE = 0x0002
        user32 = ctypes.windll.user32  # type: ignore[attr-defined]
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        try:
            if user32.OpenClipboard(None):
                try:
                    user32.EmptyClipboard()
                    data = (text + "\x00").encode("utf-16le")
                    h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
                    if h_mem:
                        kernel32.GlobalLock.restype = ctypes.c_void_p
                        ptr = kernel32.GlobalLock(h_mem)
                        if ptr:
                            ctypes.memmove(ptr, data, len(data))
                            kernel32.GlobalUnlock(h_mem)
                            if user32.SetClipboardData(CF_UNICODETEXT, h_mem):
                                return True
                        kernel32.GlobalFree(h_mem)
                finally:
                    user32.CloseClipboard()
        except Exception:
            pass
    try:
        import pyperclip  # type: ignore  # noqa: PLC0415

        pyperclip.copy(text)
        return True
    except Exception:
        pass

    try:
        if sys.platform == "win32":
            subprocess.run(["clip"], input=text.encode("utf-16le"), check=True, timeout=3, shell=False)
            return True
        if sys.platform == "darwin":
            subprocess.run(["pbcopy"], input=text.encode("utf-8"), check=True, timeout=3, shell=False)
            return True
        for cmd in (["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]):
            try:
                subprocess.run(cmd, input=text.encode("utf-8"), check=True, timeout=3, shell=False)
                return True
            except FileNotFoundError:
                continue
    except Exception:
        return False
    return False


class PlaywrightWorker:
    """Dedicated single-thread Playwright sync worker so browser automation is thread-safe."""

    def __init__(self) -> None:
        self._queue: queue.Queue[tuple[dict[str, Any], float, threading.Event, dict[str, Any]] | None] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._pw: Any = None
        self._browser: Any = None
        self._page: Any = None

    def _ensure_started(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._loop, name="jarvis-playwright", daemon=True)
            self._thread.start()

    def _ensure_page(self) -> Any:
        if self._page is not None:
            try:
                if not self._page.is_closed():
                    return self._page
            except Exception:
                self._page = None
        from playwright.sync_api import sync_playwright  # noqa: PLC0415

        if self._pw is None:
            self._pw = sync_playwright().start()
        if self._browser is None or not self._browser.is_connected():
            self._browser = self._pw.chromium.launch(headless=False)
        ctx = self._browser.contexts[0] if self._browser.contexts else self._browser.new_context()
        self._page = ctx.pages[0] if ctx.pages else ctx.new_page()
        return self._page

    def _close_all(self) -> None:
        for obj, method in ((self._browser, "close"), (self._pw, "stop")):
            if obj is not None:
                try:
                    getattr(obj, method)()
                except Exception:
                    pass
        self._page = None
        self._browser = None
        self._pw = None

    def _dom_verification(self, page: Any) -> dict[str, Any]:
        info: dict[str, Any] = {}
        try:
            info["url"] = str(page.url or "")[:300]
            info["title"] = str(page.title() or "")[:160]
            info["readyState"] = str(page.evaluate("() => document.readyState") or "")
        except Exception:
            pass
        return info

    def _run_one(self, step: dict[str, Any], timeout_ms: int) -> dict[str, Any]:
        action = str(step.get("action") or "").strip().lower()
        if action == "browser_close":
            self._close_all()
            return {"ok": True, "summary": "Closed automation browser.", "verification": {"closed": True}}

        page = self._ensure_page()
        page.set_default_timeout(timeout_ms)

        if action == "browser_open_url":
            url = _validate_browser_url(step.get("url"))
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            ver = self._dom_verification(page)
            return {
                "ok": True,
                "summary": f"Opened {ver.get('title') or url}",
                "verification": ver,
            }

        if action == "open_url_or_search":
            target = _resolve_url_or_search(step)
            page.goto(target, wait_until="domcontentloaded", timeout=timeout_ms)
            ver = self._dom_verification(page)
            return {
                "ok": True,
                "summary": f"Opened {ver.get('title') or target}",
                "verification": ver,
            }

        if action == "browser_search":
            query = str(step.get("query") or step.get("text") or "").strip()
            if not query:
                raise ValueError("Search query is required.")
            engine_url = str(step.get("url") or "").strip()
            if engine_url:
                base = _validate_browser_url(engine_url)
                if "youtube.com" in base.lower():
                    target = f"https://www.youtube.com/results?search_query={quote_plus(query)}"
                elif "google." in base.lower():
                    target = f"https://www.google.com/search?q={quote_plus(query)}"
                else:
                    target = f"{base.rstrip('/')}/?q={quote_plus(query)}"
            else:
                target = f"https://www.google.com/search?q={quote_plus(query)}"
            page.goto(target, wait_until="domcontentloaded", timeout=timeout_ms)
            ver = self._dom_verification(page)
            return {
                "ok": True,
                "summary": f"Searched for '{query}'",
                "verification": ver,
            }

        if action == "browser_click":
            selector = str(step.get("selector") or "").strip()
            label = str(step.get("targetLabel") or step.get("text") or "").strip()
            if selector:
                page.locator(selector).first.click(timeout=timeout_ms)
                desc = selector
            elif label:
                page.get_by_role("button", name=label).or_(page.get_by_role("link", name=label)).or_(page.get_by_text(label)).first.click(timeout=timeout_ms)
                desc = label
            else:
                raise ValueError("Provide a selector or targetLabel for browser_click.")
            ver = self._dom_verification(page)
            return {
                "ok": True,
                "summary": f"Clicked '{desc}'",
                "verification": ver,
            }

        if action == "browser_fill":
            selector = str(step.get("selector") or "").strip()
            label = str(step.get("targetLabel") or "").strip()
            text = str(step.get("text") or "")[:1000]
            if selector:
                loc = page.locator(selector).first
            elif label:
                loc = page.get_by_label(label).or_(page.get_by_placeholder(label)).or_(page.get_by_role("textbox", name=label)).first
            else:
                loc = page.locator("input[type='search'], input[type='text'], textarea").first
            loc.fill(text, timeout=timeout_ms)
            if step.get("pressEnter") is True:
                loc.press("Enter", timeout=timeout_ms)
            ver = self._dom_verification(page)
            return {
                "ok": True,
                "summary": f"Filled '{selector or label or 'input'}'" + (" and pressed Enter" if step.get("pressEnter") else ""),
                "verification": ver,
            }

        if action == "browser_extract":
            selector = str(step.get("selector") or "body").strip()
            text_val = page.locator(selector).first.inner_text(timeout=timeout_ms)
            snippet = re.sub(r"\s+", " ", str(text_val or "")).strip()[:400]
            ver = self._dom_verification(page)
            ver["snippet"] = snippet
            return {
                "ok": True,
                "summary": f"Read page text ({len(snippet)} chars)",
                "verification": ver,
            }

        if action == "browser_press_key":
            nk = normalize_key(step.get("key") or "enter")
            if not nk:
                raise ValueError("Unsupported key.")
            pw_key = {
                "enter": "Enter",
                "esc": "Escape",
                "tab": "Tab",
                "space": "Space",
                "backspace": "Backspace",
                "up": "ArrowUp",
                "down": "ArrowDown",
                "left": "ArrowLeft",
                "right": "ArrowRight",
            }.get(nk, nk)
            page.keyboard.press(pw_key)
            ver = self._dom_verification(page)
            return {"ok": True, "summary": f"Pressed {pw_key} in browser", "verification": ver}

        if action == "browser_scroll":
            dy = int(max(-3000, min(3000, float(step.get("deltaY") or step.get("dy") or 500))))
            dx = int(max(-2000, min(2000, float(step.get("deltaX") or step.get("dx") or 0))))
            page.mouse.wheel(dx, dy)
            ver = self._dom_verification(page)
            return {"ok": True, "summary": f"Scrolled browser ({dx}, {dy})", "verification": ver}

        raise ValueError(f"Unsupported browser action: {action!r}")

    def _loop(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                self._close_all()
                return
            step, timeout_ms, done, box = item
            try:
                res = self._run_one(step, int(timeout_ms))
                box["result"] = res
            except ImportError:
                box["result"] = {
                    "ok": False,
                    "error": "Playwright is not installed. Run: pip install playwright && python -m playwright install chromium",
                    "fallbackRecommended": True,
                }
            except PermissionError as exc:
                box["result"] = {"ok": False, "error": str(exc), "fallbackRecommended": False}
            except ValueError as exc:
                box["result"] = {"ok": False, "error": str(exc), "fallbackRecommended": True}
            except Exception as exc:
                msg = str(exc).splitlines()[0][:180] if str(exc) else type(exc).__name__
                box["result"] = {
                    "ok": False,
                    "error": f"Browser automation step failed ({msg}).",
                    "fallbackRecommended": True,
                }
            finally:
                done.set()

    def execute(self, step: dict[str, Any], timeout_ms: int) -> dict[str, Any]:
        if importlib.util.find_spec("playwright") is None:
            return {
                "ok": False,
                "error": "Playwright not installed — falling back to visual mode.",
                "fallbackRecommended": True,
            }
        self._ensure_started()
        done = threading.Event()
        box: dict[str, Any] = {}
        self._queue.put((step, float(timeout_ms), done, box))
        wait_sec = (float(timeout_ms) / 1000.0) + 2.5
        if not done.wait(timeout=wait_sec):
            return {
                "ok": False,
                "error": f"Browser step timed out after {int(timeout_ms)} ms.",
                "fallbackRecommended": True,
            }
        return box.get("result") or {
            "ok": False,
            "error": "Browser step produced no result.",
            "fallbackRecommended": True,
        }


_UIA_CACHE_LOCK = threading.Lock()
_UIA_WINDOW_TTL_SEC = 5.0
_UIA_CONTROL_TTL_SEC = 3.0
_UIA_MAX_WINDOWS = 32
_UIA_MAX_CONTROLS = 64

_UIA_DESKTOP_REF: Any = None
_UIA_WINDOW_CACHE: dict[str, tuple[float, Any, str]] = {}
_UIA_CONTROL_CACHE: dict[tuple[str, str, str, str], tuple[float, Any]] = {}
_UIA_STATS: dict[str, int] = {
    "windowCacheHits": 0,
    "windowCacheMisses": 0,
    "windowEnumerations": 0,
    "windowInvalidations": 0,
    "controlCacheHits": 0,
    "controlCacheMisses": 0,
    "controlInvalidations": 0,
}


def clear_uia_cache(reset_stats: bool = False) -> None:
    """Clear cached UIA Desktop/window/control references (and optionally telemetry counters)."""
    global _UIA_DESKTOP_REF
    with _UIA_CACHE_LOCK:
        _UIA_DESKTOP_REF = None
        _UIA_WINDOW_CACHE.clear()
        _UIA_CONTROL_CACHE.clear()
        if reset_stats:
            for k in _UIA_STATS:
                _UIA_STATS[k] = 0


def get_uia_cache_stats() -> dict[str, int]:
    with _UIA_CACHE_LOCK:
        return dict(_UIA_STATS)


def invalidate_uia_cache_for_window(win_query_or_title: str) -> int:
    """Targeted invalidation reusing the existing Stage 2 UIA caches."""
    needle = str(win_query_or_title or "").strip().lower()
    if not needle:
        return 0
    removed = 0
    with _UIA_CACHE_LOCK:
        matched_win_keys = [
            k
            for k, (_ts, _obj, title) in _UIA_WINDOW_CACHE.items()
            if needle in k or needle in str(title or "").lower()
        ]
        for k in matched_win_keys:
            if _UIA_WINDOW_CACHE.pop(k, None) is not None:
                removed += 1
                _UIA_STATS["windowInvalidations"] += 1
        ctrl_keys = [
            ck for ck in _UIA_CONTROL_CACHE
            if ck[0] in matched_win_keys or needle in ck[0]
        ]
        for ck in ctrl_keys:
            if _UIA_CONTROL_CACHE.pop(ck, None) is not None:
                removed += 1
                _UIA_STATS["controlInvalidations"] += 1
    return removed


_SYNTHETIC_INPUT_LOCK = threading.Lock()
_SYNTHETIC_INPUT_UNTIL = 0.0


def mark_synthetic_input(duration_ms: float = 450.0) -> None:
    """Suppress Jarvis-emitted input from being classified as human takeover."""
    global _SYNTHETIC_INPUT_UNTIL
    dur_sec = max(0.05, min(5.0, float(duration_ms) / 1000.0))
    until = time.monotonic() + dur_sec
    with _SYNTHETIC_INPUT_LOCK:
        if until > _SYNTHETIC_INPUT_UNTIL:
            _SYNTHETIC_INPUT_UNTIL = until


def is_synthetic_input_active() -> bool:
    with _SYNTHETIC_INPUT_LOCK:
        return time.monotonic() <= _SYNTHETIC_INPUT_UNTIL


_UIA_SENSITIVE_WINDOW_RE = re.compile(
    r"\b(1password|bitwarden|keepass|lastpass|keychain|credential|password\s*manager|bank|paypal|checkout|incognito|inprivate)\b",
    re.IGNORECASE,
)
_UIA_ALLOWED_EVENT_KINDS: frozenset[str] = frozenset(
    {
        "focus_changed",
        "window_opened",
        "window_closed",
        "structure_changed",
        "property_changed",
        "text_changed",
    }
)


class UiaEventMonitor:
    """
    Stage 5 event-driven Windows UIA monitor.
    - Selective handler registration with duplicate prevention.
    - Non-blocking bounded queue (COM callbacks never stall on HTTP/AI).
    - Dedicated COM apartment thread (CoInitialize / CoUninitialize on win32).
    - Automatic targeted invalidation of the existing Stage 2 UIA cache.
    - Safe non-Windows fallback reporting available=False.
    """

    def __init__(self, max_queue_size: int = 256) -> None:
        self._lock = threading.Lock()
        self._max_queue_size = max(16, min(1024, int(max_queue_size)))
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=self._max_queue_size)
        self._registered_handlers: set[str] = set()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._running = False
        self._available = False
        self._backend = "unavailable"
        self._dropped_events = 0
        self._emitted_events = 0
        self._registration_ms = 0.0
        self._last_error = ""
        self._unreg_callbacks: list[Callable[[], None]] = []

    def _safe_title(self, title: Any) -> tuple[str, bool]:
        raw = str(title or "").replace("\x00", "").strip()[:120]
        if raw and _UIA_SENSITIVE_WINDOW_RE.search(raw):
            return "[SENSITIVE_WINDOW]", True
        return raw, False

    def register_handlers(self, kinds: list[str] | set[str] | None = None) -> dict[str, Any]:
        t0 = time.monotonic()
        requested = set(kinds) if kinds is not None else {
            "focus_changed",
            "window_opened",
            "window_closed",
            "structure_changed",
        }
        added: list[str] = []
        with self._lock:
            for k in sorted(requested):
                if k in _UIA_ALLOWED_EVENT_KINDS and k not in self._registered_handlers:
                    self._registered_handlers.add(k)
                    added.append(k)
            self._registration_ms = round((time.monotonic() - t0) * 1000.0, 3)
            return {
                "ok": True,
                "added": added,
                "registered": sorted(self._registered_handlers),
                "registrationMs": self._registration_ms,
            }

    def unregister_all(self) -> int:
        with self._lock:
            callbacks = list(self._unreg_callbacks)
            self._unreg_callbacks.clear()
            count = len(self._registered_handlers)
            self._registered_handlers.clear()
        for cb in callbacks:
            try:
                cb()
            except Exception:
                pass
        return count

    def enqueue_event(
        self,
        event_type: str,
        *,
        window_title: str = "",
        window_id: str = "",
        target: str = "",
        app_context: str = "",
        confidence: float = 0.9,
        synthetic: bool | None = None,
    ) -> bool:
        """Non-blocking enqueue; drops oldest item when queue is full."""
        safe_win, sensitive = self._safe_title(window_title)
        safe_target = "[SENSITIVE_WINDOW]" if sensitive else str(target or "").replace("\x00", "").strip()[:120]
        if event_type in ("window_closed", "uia_element_disappeared", "uia_element_changed") and window_title:
            invalidate_uia_cache_for_window(window_title)
        is_synth = (
            bool(synthetic)
            if synthetic is not None
            else (event_type == "user_input_detected" and is_synthetic_input_active())
        )
        ev = {
            "source": "windows_uia",
            "type": str(event_type),
            "timestamp": int(time.time() * 1000),
            "windowOrTabId": str(window_id or safe_win)[:120] or None,
            "target": safe_target or safe_win or None,
            "appContext": str(app_context or "")[:80] or None,
            "confidence": max(0.0, min(1.0, float(confidence))),
            "synthetic": is_synth,
            "sensitiveWindow": sensitive,
        }
        try:
            self._queue.put_nowait(ev)
        except queue.Full:
            try:
                _ = self._queue.get_nowait()
            except queue.Empty:
                pass
            with self._lock:
                self._dropped_events += 1
            try:
                self._queue.put_nowait(ev)
            except queue.Full:
                return False
        with self._lock:
            self._emitted_events += 1
        return True

    def drain_events(self, limit: int = 50) -> list[dict[str, Any]]:
        cap = max(1, min(256, int(limit)))
        out: list[dict[str, Any]] = []
        while len(out) < cap:
            try:
                out.append(self._queue.get_nowait())
            except queue.Empty:
                break
        return out

    def start(self, kinds: list[str] | set[str] | None = None) -> dict[str, Any]:
        with self._lock:
            if self._running:
                return self.get_stats()
            self._stop_event.clear()
            self._running = True
        self.register_handlers(kinds)
        if sys.platform != "win32":
            with self._lock:
                self._available = False
                self._backend = "unavailable_non_windows"
                self._running = False
            return self.get_stats()
        self._thread = threading.Thread(
            target=self._run_win32_com_loop,
            name="jarvis-uia-events",
            daemon=True,
        )
        self._thread.start()
        return self.get_stats()

    def _run_win32_com_loop(self) -> None:
        com_initialized = False
        try:
            try:
                import comtypes  # type: ignore[import-not-found]
                comtypes.CoInitialize()
                com_initialized = True
            except Exception:
                pass
            if not com_initialized and ctypes is not None:
                try:
                    ole32 = getattr(ctypes, "windll", None)
                    if ole32 is not None:
                        hr = ole32.ole32.CoInitializeEx(None, 0x0)  # COINIT_MULTITHREADED
                        if hr in (0, 1):
                            com_initialized = True
                except Exception:
                    pass
            with self._lock:
                self._available = com_initialized
                self._backend = "win32_com_uia" if com_initialized else "win32_no_com"
            while not self._stop_event.is_set():
                self._stop_event.wait(0.25)
        except Exception as exc:
            with self._lock:
                self._last_error = f"{type(exc).__name__}: {str(exc)[:120]}"
                self._available = False
        finally:
            self.unregister_all()
            if com_initialized:
                try:
                    import comtypes  # type: ignore[import-not-found]
                    comtypes.CoUninitialize()
                except Exception:
                    try:
                        ole32 = getattr(ctypes, "windll", None)
                        if ole32 is not None:
                            ole32.ole32.CoUninitialize()
                    except Exception:
                        pass
            with self._lock:
                self._running = False

    def stop(self) -> None:
        self._stop_event.set()
        self.unregister_all()
        thr = self._thread
        if thr is not None and thr.is_alive():
            thr.join(timeout=1.0)
        with self._lock:
            self._running = False
            self._thread = None

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "available": self._available,
                "running": self._running,
                "backend": self._backend,
                "registeredHandlers": sorted(self._registered_handlers),
                "queueDepth": self._queue.qsize(),
                "maxQueueSize": self._max_queue_size,
                "emittedEvents": self._emitted_events,
                "droppedEvents": self._dropped_events,
                "registrationMs": self._registration_ms,
                "syntheticSuppressionActive": is_synthetic_input_active(),
                "lastError": self._last_error or None,
            }


def _is_uia_window_alive(win: Any, win_query: str) -> tuple[bool, str]:
    try:
        if hasattr(win, "exists") and not win.exists(timeout=0):
            return False, ""
        title = str(win.window_text() or "")
        if win_query and win_query not in title.lower():
            return False, ""
        return True, title[:120]
    except Exception:
        return False, ""


def _is_uia_control_alive(ctrl: Any) -> bool:
    try:
        if hasattr(ctrl, "exists") and not ctrl.exists(timeout=0):
            return False
        if hasattr(ctrl, "is_enabled"):
            _ = bool(ctrl.is_enabled())
        return True
    except Exception:
        return False


def _resolve_uia_window(desktop: Any, win_query: str) -> tuple[Any, str]:
    now = time.monotonic()
    with _UIA_CACHE_LOCK:
        cached = _UIA_WINDOW_CACHE.get(win_query)
    if cached is not None:
        ts, win_obj, _ = cached
        if now - ts < _UIA_WINDOW_TTL_SEC:
            alive, live_title = _is_uia_window_alive(win_obj, win_query)
            if alive:
                with _UIA_CACHE_LOCK:
                    _UIA_STATS["windowCacheHits"] += 1
                    _UIA_WINDOW_CACHE[win_query] = (now, win_obj, live_title)
                return win_obj, live_title
            with _UIA_CACHE_LOCK:
                _UIA_STATS["windowInvalidations"] += 1
                _UIA_WINDOW_CACHE.pop(win_query, None)
                stale_ctrl_keys = [k for k in _UIA_CONTROL_CACHE if k[0] == win_query]
                for k in stale_ctrl_keys:
                    _UIA_CONTROL_CACHE.pop(k, None)

    with _UIA_CACHE_LOCK:
        _UIA_STATS["windowCacheMisses"] += 1
        _UIA_STATS["windowEnumerations"] += 1
    windows = desktop.windows()
    target_win = None
    win_title = ""
    if win_query:
        for w in windows:
            try:
                txt = str(w.window_text() or "")
                if win_query in txt.lower():
                    target_win = w
                    win_title = txt[:120]
                    break
            except Exception:
                continue
    if target_win is not None and win_query:
        with _UIA_CACHE_LOCK:
            if len(_UIA_WINDOW_CACHE) >= _UIA_MAX_WINDOWS:
                oldest_key = min(_UIA_WINDOW_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _UIA_WINDOW_CACHE.pop(oldest_key, None)
            _UIA_WINDOW_CACHE[win_query] = (now, target_win, win_title)
    return target_win, win_title


def _resolve_uia_control(
    target_win: Any,
    win_query: str,
    ctrl_name: str,
    ctrl_type: str | None,
    auto_id: str | None,
    timeout_ms: int,
) -> tuple[Any, bool]:
    key = (win_query, ctrl_name.lower(), (ctrl_type or "").lower(), (auto_id or "").lower())
    now = time.monotonic()
    with _UIA_CACHE_LOCK:
        cached = _UIA_CONTROL_CACHE.get(key)
    if cached is not None:
        ts, ctrl_obj = cached
        if now - ts < _UIA_CONTROL_TTL_SEC and _is_uia_control_alive(ctrl_obj):
            with _UIA_CACHE_LOCK:
                _UIA_STATS["controlCacheHits"] += 1
            return ctrl_obj, True
        with _UIA_CACHE_LOCK:
            _UIA_STATS["controlInvalidations"] += 1
            _UIA_CONTROL_CACHE.pop(key, None)

    with _UIA_CACHE_LOCK:
        _UIA_STATS["controlCacheMisses"] += 1
    spec_kwargs: dict[str, Any] = {}
    if ctrl_name:
        spec_kwargs["title"] = ctrl_name
    if ctrl_type:
        spec_kwargs["control_type"] = ctrl_type
    if auto_id:
        spec_kwargs["auto_id"] = auto_id

    ctrl = target_win.child_window(**spec_kwargs)
    ctrl.wait("exists", timeout=max(1.0, float(timeout_ms) / 1000.0))
    if win_query and (ctrl_name or auto_id):
        with _UIA_CACHE_LOCK:
            if len(_UIA_CONTROL_CACHE) >= _UIA_MAX_CONTROLS:
                oldest_key = min(_UIA_CONTROL_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _UIA_CONTROL_CACHE.pop(oldest_key, None)
            _UIA_CONTROL_CACHE[key] = (now, ctrl)
    return ctrl, False


_ALLOWED_EXECUTION_MODES: frozenset[str] = frozenset({"system", "uia", "browser", "vision"})
_SYSTEM_DIRECT_ACTIONS: frozenset[str] = frozenset(
    {"open_application", "list_files", "create_folder", "find_window"}
)
_BATCH_ALLOWED_ACTIONS: dict[str, frozenset[str]] = {
    "system": _SYSTEM_DIRECT_ACTIONS | frozenset({"open_url", "open_url_or_search", "write_text", "press_key", "hotkey"}),
    "uia": frozenset({"ui_focus", "ui_find", "ui_click", "ui_type", "ui_list_controls"}),
    "browser": frozenset(
        {
            "browser_open_url",
            "browser_click",
            "browser_type",
            "browser_press",
            "browser_wait_for",
            "browser_extract",
            "browser_scroll",
            "browser_close",
        }
    ),
    "vision": frozenset(
        {
            "click",
            "double_click",
            "right_click",
            "drag",
            "type_text",
            "type_and_enter",
            "press_key",
            "hotkey",
            "scroll",
            "wait",
        }
    ),
}


def resolve_execution_route(step: dict[str, Any], caps: dict[str, bool] | None = None) -> tuple[str, str]:
    """Deterministic Stage 4 execution router.

    Preferred order (after learned skill fast path):
      1. system (direct OS calls)
      2. browser (CDP/Playwright for browser tasks when available — never native desktop apps)
      3. uia (Windows UI Automation for native desktop tasks when grounded)
      4. vision (coordinate/visual fallback)
    Returns ``(resolved_mode, resolved_action)``.
    """
    available = caps if caps is not None else detect_hybrid_capabilities()
    raw_mode = str(step.get("mode") or "").strip().lower()
    action = str(step.get("action") or "").strip().lower()

    if raw_mode in ("system", "browser", "uia", "vision"):
        has_uia_grounding = bool(
            str(step.get("automationId") or "").strip()
            or (str(step.get("controlName") or "").strip() and str(step.get("windowTitle") or "").strip())
        )
        if raw_mode == "vision" and has_uia_grounding and available.get("uia"):
            if action == "click":
                return "uia", "ui_click"
            if action in ("type_text", "type_and_enter"):
                return "uia", "ui_type"
        return raw_mode, action

    if action in _SYSTEM_DIRECT_ACTIONS:
        return "system", action
    if action.startswith("browser_"):
        return ("browser", action) if available.get("browser") else ("vision", action)
    if action.startswith("ui_"):
        return ("uia", action) if available.get("uia") else ("vision", action)

    has_uia_grounding = bool(
        str(step.get("automationId") or "").strip()
        or (str(step.get("controlName") or "").strip() and str(step.get("windowTitle") or "").strip())
    )
    if has_uia_grounding and available.get("uia"):
        if action == "click":
            return "uia", "ui_click"
        if action in ("type_text", "type_and_enter"):
            return "uia", "ui_type"
    return "vision", action


def _validate_batch_step(step: Any) -> tuple[bool, str]:
    """Validate compound batch step schema before executing any action."""
    if not isinstance(step, dict):
        return False, "Step must be an object."
    raw_mode = str(step.get("mode") or "").strip().lower()
    action = str(step.get("action") or "").strip().lower()
    if not action:
        return False, "Step action is required."
    if raw_mode and raw_mode not in _ALLOWED_EXECUTION_MODES:
        return False, f"Unsupported execution mode: {raw_mode!r}."
    if raw_mode in _BATCH_ALLOWED_ACTIONS:
        # Allow unknown extensions only if explicitly prefixed properly? Enforce strict allow-list.
        if action not in _BATCH_ALLOWED_ACTIONS[raw_mode]:
            return False, f"Action {action!r} is not allowed for mode {raw_mode!r}."
    preconds = step.get("preconditions")
    if preconds is not None and not isinstance(preconds, dict):
        return False, "preconditions must be an object."
    return True, ""


def _check_step_preconditions(step: dict[str, Any]) -> tuple[bool, str]:
    """Verify optional lightweight preconditions without taking screenshots."""
    preconds = step.get("preconditions")
    if not isinstance(preconds, dict):
        return True, ""
    req_title = str(preconds.get("activeWindowContains") or "").strip()
    if req_title:
        active = _get_active_window_title()
        if req_title.lower() not in active.lower():
            return (
                False,
                f"Precondition failed: active window {active!r} does not contain {req_title!r}.",
            )
    return True, ""


def execute_uia_action(step: dict[str, Any], timeout_ms: int) -> dict[str, Any]:
    """Mode 2 — Native Windows UI Automation via pywinauto with TTL/staleness-validated caching."""
    global _UIA_DESKTOP_REF
    if sys.platform != "win32":
        return {
            "ok": False,
            "error": "Windows UI Automation is only available on Windows.",
            "fallbackRecommended": True,
        }
    if not detect_hybrid_capabilities().get("uia"):
        return {
            "ok": False,
            "error": "pywinauto not installed — falling back to visual mode.",
            "fallbackRecommended": True,
        }
    try:
        from pywinauto import Desktop  # noqa: PLC0415

        action = str(step.get("action") or "").strip().lower()
        win_query = str(step.get("windowTitle") or "").strip().lower()
        ctrl_name = str(step.get("controlName") or step.get("targetLabel") or "").strip()
        ctrl_type = str(step.get("controlType") or "").strip() or None
        auto_id = str(step.get("automationId") or "").strip() or None

        with _UIA_CACHE_LOCK:
            desktop = _UIA_DESKTOP_REF
        if desktop is None:
            desktop = Desktop(backend="uia")
            with _UIA_CACHE_LOCK:
                _UIA_DESKTOP_REF = desktop

        target_win, win_title = _resolve_uia_window(desktop, win_query)
        if target_win is None:
            return {
                "ok": False,
                "error": (
                    f"No window found matching '{win_query}'."
                    if win_query
                    else "No matching UIA window specified."
                ),
                "fallbackRecommended": True,
            }

        if action == "ui_focus":
            target_win.set_focus()
            return {
                "ok": True,
                "summary": f"Focused '{win_title}'",
                "verification": {"windowTitle": win_title, "focused": True, "cachedWindow": bool(win_query)},
            }

        if action == "ui_list_controls":
            descendants = target_win.descendants()[:60]
            names: list[str] = []
            for d in descendants:
                try:
                    txt = str(d.window_text() or "").strip()
                    if txt:
                        names.append(f"{d.element_info.control_type}: {txt[:50]}")
                except Exception:
                    continue
            return {
                "ok": True,
                "summary": f"Found {len(names)} UI controls in '{win_title}'",
                "verification": {"windowTitle": win_title, "controls": names[:25]},
            }

        ctrl, ctrl_cache_hit = _resolve_uia_control(
            target_win, win_query, ctrl_name, ctrl_type, auto_id, timeout_ms
        )

        if action == "ui_find":
            return {
                "ok": True,
                "summary": f"Found control '{ctrl_name or auto_id}' in '{win_title}'",
                "verification": {
                    "windowTitle": win_title,
                    "exists": True,
                    "enabled": bool(ctrl.is_enabled()),
                    "cachedControl": ctrl_cache_hit,
                },
            }

        if action == "ui_click":
            ctrl.click_input()
            still_enabled = None
            try:
                if hasattr(ctrl, "is_enabled"):
                    still_enabled = bool(ctrl.is_enabled())
            except Exception:
                still_enabled = None
            return {
                "ok": True,
                "summary": f"Clicked UI control '{ctrl_name or auto_id}' in '{win_title}'",
                "verification": {
                    "windowTitle": win_title,
                    "clicked": ctrl_name or auto_id,
                    "cachedControl": ctrl_cache_hit,
                    **({"enabledAfter": still_enabled} if still_enabled is not None else {}),
                },
            }

        if action == "ui_type":
            raw_text = step.get("text")
            if not isinstance(raw_text, str):
                raise ValueError("text must be a string.")
            if len(raw_text) > MAX_DIRECT_TYPE_LEN:
                raise ValueError(
                    f"UI text length ({len(raw_text)}) exceeds limit ({MAX_DIRECT_TYPE_LEN}). Refusing to truncate silently."
                )
            text = raw_text
            try:
                ctrl.set_edit_text(text)
            except Exception:
                ctrl.click_input()
                ctrl.type_keys(text, with_spaces=True)
            if step.get("pressEnter") is True:
                ctrl.type_keys("{ENTER}")
            value_verified = None
            try:
                if hasattr(ctrl, "get_value"):
                    value_verified = str(ctrl.get_value()) == text
            except Exception:
                value_verified = None
            return {
                "ok": True,
                "summary": f"Entered text into '{ctrl_name or auto_id}'",
                "verification": {
                    "windowTitle": win_title,
                    "typedChars": len(text),
                    "cachedControl": ctrl_cache_hit,
                    **({"valueVerified": value_verified} if value_verified is not None else {}),
                },
            }

        return {
            "ok": False,
            "error": f"Unsupported UIA action: {action!r}",
            "fallbackRecommended": True,
        }
    except Exception as exc:
        msg = str(exc).splitlines()[0][:160] if str(exc) else type(exc).__name__
        return {
            "ok": False,
            "error": f"Windows UI control lookup failed ({msg}).",
            "fallbackRecommended": True,
        }


def execute_hybrid_step(
    step: dict[str, Any],
    state: BridgeState,
    default_timeout_ms: int = DEFAULT_STEP_TIMEOUT_MS,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """Unified UIA-first dispatcher with action-bound approval gate, sensitive-window guard, and timeout quarantine."""
    started = time.monotonic()
    orig_action = str(step.get("action") or "").strip().lower()
    raw_mode, action = resolve_execution_route(step)
    if raw_mode == "uia" and str(step.get("mode") or "").lower() != "uia":
        step = {**step, "mode": "uia", "action": action}
        if action == "ui_type" and orig_action == "type_and_enter":
            step["pressEnter"] = True

    try:
        timeout_ms = int(step.get("timeoutMs") or default_timeout_ms)
    except (TypeError, ValueError):
        timeout_ms = default_timeout_ms
    timeout_ms = max(MIN_STEP_TIMEOUT_MS, min(MAX_STEP_TIMEOUT_MS, timeout_ms))

    if _is_cancelled(state, cancel_event):
        return {
            "ok": False,
            "halted": True,
            "mode": raw_mode,
            "action": action,
            "error": state.halt_reason or "Stopped by user.",
            "elapsedMs": 0,
        }

    # Refuse new mutations while a prior timed-out worker thread is still executing.
    quarantined, quarantine_msg = state.check_in_flight_quarantine()
    if quarantined and action not in _PARALLEL_SAFE_ACTIONS:
        return {
            "ok": False,
            "busy": True,
            "timedOutInFlight": True,
            "mode": raw_mode,
            "action": action,
            "error": quarantine_msg,
            "fallbackRecommended": False,
            "elapsedMs": int(round((time.monotonic() - started) * 1000)),
        }

    # Enforce lightweight preconditions before executing mutating actions.
    if action not in _PARALLEL_SAFE_ACTIONS:
        pre_ok, pre_err = _check_step_preconditions(step)
        if not pre_ok:
            return {
                "ok": False,
                "mode": raw_mode,
                "action": action,
                "preconditionFailed": True,
                "error": pre_err,
                "fallbackRecommended": True,
                "elapsedMs": int(round((time.monotonic() - started) * 1000)),
            }

    # Enforce safety policy AND sensitive-window guard using bridge-issued, single-use, argument-bound approval tokens.
    needs_approval, safety_reason = check_step_safety(step)
    is_read_only = action in _PARALLEL_SAFE_ACTIONS
    active_title = "" if is_read_only else _get_active_window_title()
    sensitive_win = not is_read_only and _is_sensitive_window_title(active_title)
    if sensitive_win and not needs_approval:
        needs_approval = True
        safety_reason = "A sensitive window (password, login, banking, or vault) is currently active."

    if needs_approval:
        digest = compute_action_digest(step, active_window=active_title if sensitive_win else "")
        approved_ok, token_err = state.verify_and_consume_approval_token(
            step.get("approvalToken"),
            digest,
        )
        if not approved_ok:
            tok, exp_ms = state.issue_approval_token(digest)
            return {
                "ok": False,
                "requiresConfirmation": True,
                "sensitiveWindow": sensitive_win,
                "safetyReason": safety_reason,
                "approvalToken": tok,
                "approvalExpiresAt": exp_ms,
                "mode": raw_mode,
                "action": action,
                "error": f"Paused for safety approval: {safety_reason}" + (f" ({token_err})" if step.get("approvalToken") or step.get("approved") is True else ""),
                "elapsedMs": int(round((time.monotonic() - started) * 1000)),
            }

    state.touch_activity()
    result_box: dict[str, Any] = {}
    step_cancel = threading.Event()
    if cancel_event is not None and cancel_event.is_set():
        step_cancel.set()

    if raw_mode == "browser":
        if state.playwright_worker is None:
            state.playwright_worker = PlaywrightWorker()
        result_box["res"] = state.playwright_worker.execute(step, timeout_ms)
    else:
        done = threading.Event()
        holder: dict[str, threading.Thread] = {}

        def _runner() -> None:
            try:
                if cancel_event is not None and cancel_event.is_set():
                    step_cancel.set()
                if raw_mode == "system":
                    if action in ("press_key", "hotkey"):
                        pre_delay = _clamp_delay_ms(step.get("delayBeforeMs"))
                        if pre_delay > 0 and not _sleep_with_failsafe(pre_delay, state, step_cancel):
                            result_box["res"] = {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                            return
                    result_box["res"] = execute_system_action(step, state, step_cancel)
                elif raw_mode == "uia":
                    result_box["res"] = execute_uia_action(step, timeout_ms)
                else:
                    pre_delay = _clamp_delay_ms(step.get("delayBeforeMs"))
                    if pre_delay > 0 and not _sleep_with_failsafe(pre_delay, state, step_cancel):
                        result_box["res"] = {"ok": False, "halted": True, "error": state.halt_reason or "Stopped by user."}
                        return
                    result_box["res"] = execute_gui_action(step, state, step_cancel)
            except pyautogui.FailSafeException:
                state.trigger_stop("Failsafe triggered (cursor moved to top-left corner).")
                result_box["res"] = {
                    "ok": False,
                    "halted": True,
                    "failsafe": True,
                    "error": "Failsafe triggered because the mouse moved to the top-left corner.",
                }
            except PermissionError as exc:
                result_box["res"] = {"ok": False, "error": str(exc), "fallbackRecommended": False}
            except ValueError as exc:
                result_box["res"] = {"ok": False, "error": str(exc), "fallbackRecommended": True}
            except Exception as exc:
                msg = str(exc).splitlines()[0][:160] if str(exc) else type(exc).__name__
                result_box["res"] = {
                    "ok": False,
                    "error": f"Step failed ({type(exc).__name__}: {msg})",
                    "fallbackRecommended": True,
                }
            finally:
                t_self = holder.get("t")
                if t_self is not None:
                    state.clear_in_flight(t_self)
                done.set()

        t = threading.Thread(target=_runner, name=f"jarvis-step-{action}", daemon=True)
        holder["t"] = t
        if action not in _PARALLEL_SAFE_ACTIONS:
            state.set_in_flight(t, step_cancel, action)
        t.start()
        if not done.wait(timeout=float(timeout_ms) / 1000.0):
            step_cancel.set()
            if action not in _PARALLEL_SAFE_ACTIONS:
                state.mark_in_flight_timed_out(t)
            result_box["res"] = {
                "ok": False,
                "timedOut": True,
                "timedOutInFlight": action not in _PARALLEL_SAFE_ACTIONS and t.is_alive(),
                "error": f"Step timed out after {timeout_ms} ms. Further desktop mutations are paused until it exits safely.",
                "fallbackRecommended": False,
            }

    res = dict(result_box.get("res") or {"ok": False, "error": "No result returned."})
    res["mode"] = raw_mode
    res["action"] = action
    res["elapsedMs"] = int(round((time.monotonic() - started) * 1000))
    return res


_PARALLEL_SAFE_ACTIONS: frozenset[str] = frozenset(
    {"list_files", "find_window", "browser_extract", "ui_find", "ui_list_controls"}
)


def _group_steps_into_waves(steps: list[dict[str, Any]]) -> list[list[tuple[int, dict[str, Any]]]]:
    """Group steps into ordered execution waves while keeping ungrouped steps strictly sequential."""
    waves: list[tuple[int, list[tuple[int, dict[str, Any]]]]] = []
    by_group: dict[int, list[tuple[int, dict[str, Any]]]] = {}
    has_explicit_groups = any(isinstance(s, dict) and isinstance(s.get("group"), (int, float)) for s in steps)

    if not has_explicit_groups:
        return [[(idx, s)] for idx, s in enumerate(steps)]

    for idx, step in enumerate(steps):
        if isinstance(step, dict) and isinstance(step.get("group"), (int, float)) and not isinstance(step.get("group"), bool):
            g_id = int(step["group"])
        else:
            g_id = idx + 1000
        if g_id not in by_group:
            by_group[g_id] = []
            waves.append((g_id, by_group[g_id]))
        by_group[g_id].append((idx, step))

    waves.sort(key=lambda item: item[0])
    return [bucket for _, bucket in waves]


_LOCAL_DB_LOCK = threading.Lock()
_LOCAL_DB_INIT = False


def _get_local_db_path() -> str:
    return os.path.join(_get_config_dir(), "skills_state.db")


def _init_local_db() -> None:
    global _LOCAL_DB_INIT
    if _LOCAL_DB_INIT:
        return
    with _LOCAL_DB_LOCK:
        if _LOCAL_DB_INIT:
            return
        try:
            os.makedirs(_get_config_dir(), exist_ok=True)
            conn = sqlite3.connect(_get_local_db_path(), timeout=2.0)
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute("PRAGMA synchronous=NORMAL")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS run_telemetry (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        run_id TEXT NOT NULL,
                        status TEXT NOT NULL,
                        steps_completed INTEGER NOT NULL,
                        steps_failed INTEGER NOT NULL,
                        recovery_attempts INTEGER NOT NULL,
                        total_ms INTEGER NOT NULL,
                        created_at_ms INTEGER NOT NULL
                    )
                    """
                )
                conn.commit()
            finally:
                conn.close()
        except Exception:
            pass
        _LOCAL_DB_INIT = True


def _record_local_run(
    run_id: str,
    status: str,
    completed: int,
    failed: int,
    recovery_attempts: int,
    total_ms: int,
) -> None:
    """Persist anonymized execution metrics locally in SQLite (never stores typed text)."""
    _init_local_db()
    with _LOCAL_DB_LOCK:
        try:
            conn = sqlite3.connect(_get_local_db_path(), timeout=2.0)
            try:
                conn.execute(
                    "INSERT INTO run_telemetry (run_id, status, steps_completed, steps_failed, recovery_attempts, total_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        str(run_id)[:80],
                        str(status)[:24],
                        int(completed),
                        int(failed),
                        int(recovery_attempts),
                        int(total_ms),
                        int(time.time() * 1000),
                    ),
                )
                conn.execute(
                    "DELETE FROM run_telemetry WHERE id NOT IN (SELECT id FROM run_telemetry ORDER BY id DESC LIMIT 500)"
                )
                conn.commit()
            finally:
                conn.close()
        except Exception:
            pass


_SENSITIVE_WINDOW_RE = re.compile(
    r"(password|login|sign\s*in|otp|2fa|two[-\s]*factor|checkout|payment|billing|bank|credit\s*card|vault|keychain|bitwarden|1password)",
    re.IGNORECASE,
)


def _get_active_window_title() -> str:
    try:
        if sys.platform == "win32" and ctypes is not None and wintypes is not None:
            windll = getattr(ctypes, "windll", None)
            if windll is None:
                return ""
            user32 = windll.user32
            user32.GetForegroundWindow.restype = wintypes.HWND
            user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
            user32.GetWindowTextLengthW.restype = ctypes.c_int
            user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            user32.GetWindowTextW.restype = ctypes.c_int
            hwnd = user32.GetForegroundWindow()
            if not hwnd:
                return ""
            length = int(user32.GetWindowTextLengthW(hwnd))
            if length <= 0:
                return ""
            buf_len = min(length + 1, 256)
            buf = ctypes.create_unicode_buffer(buf_len)
            user32.GetWindowTextW(hwnd, buf, buf_len)
            return str(buf.value or "").strip()[:160]
    except Exception:
        return ""
    return ""


def _is_sensitive_window_title(title: str) -> bool:
    return bool(title and _SENSITIVE_WINDOW_RE.search(title))


def _verify_step_locally(step: dict[str, Any], res: dict[str, Any]) -> tuple[bool, str]:
    """Verify step outcome using local OS/DOM/file metadata instead of screenshots."""
    if not res.get("ok"):
        return False, "action_failed"
    spec = step.get("verification")
    method = str((spec or {}).get("method") if isinstance(spec, dict) else "").strip().lower()
    target = str((spec or {}).get("target") if isinstance(spec, dict) else "").strip()
    ver = res.get("verification") if isinstance(res.get("verification"), dict) else {}

    if method == "window_title":
        title = str(ver.get("windowTitle") or _get_active_window_title() or "").lower()
        if not target:
            return bool(title), "window_title"
        return (target.lower() in title or bool(ver.get("windowTitle"))), "window_title"
    if method == "dom_loaded":
        ready = str(ver.get("readyState") or "").lower()
        url = str(ver.get("url") or "")
        return (ready in ("interactive", "complete") or bool(url)), "dom_loaded"
    if method == "file_exists":
        if isinstance(ver.get("exists"), bool):
            return bool(ver["exists"]), "file_exists"
        if isinstance(ver.get("count"), int) or isinstance(ver.get("created"), bool):
            return True, "file_exists"
        if target:
            try:
                resolved = _resolve_safe_user_path(target)
                return os.path.exists(resolved), "file_exists"
            except Exception:
                return False, "file_exists"
    if method == "process_running":
        if isinstance(ver.get("launched"), bool):
            return bool(ver["launched"]), "process_running"
        return bool(res.get("ok")), "process_running"
    if method == "ui_element":
        return bool(ver.get("controlName") or ver.get("found") or res.get("ok")), "ui_element"
    return True, "result_ok"


def _run_hybrid_batch(
    steps: list[dict[str, Any]],
    state: BridgeState,
    run_id: str,
    default_timeout_ms: int = DEFAULT_STEP_TIMEOUT_MS,
    emit: Callable[[dict[str, Any]], None] | None = None,
    skip_completed_ids: set[str] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    batch_started = time.monotonic()
    completed = 0
    failed = 0
    skipped = 0
    recovery_attempts = 0
    halted = False
    halt_reason = ""
    results: list[dict[str, Any]] = []
    completed_ids: list[str] = []
    skip_set = skip_completed_ids or set()
    waves = _group_steps_into_waves(steps)

    def _emit_step_start(idx: int, step: dict[str, Any]) -> tuple[str, str, str]:
        step_id = str(step.get("id") or f"step-{idx + 1}")
        mode = str(step.get("mode") or "system").strip().lower()
        action = str(step.get("action") or "").strip().lower()
        label = str(step.get("targetLabel") or action)
        if emit:
            emit(
                {
                    "type": "step_started",
                    "runId": run_id,
                    "stepId": step_id,
                    "index": idx,
                    "mode": mode,
                    "action": action,
                    "label": label,
                    "activeWindow": "" if action in _PARALLEL_SAFE_ACTIONS else _get_active_window_title(),
                }
            )
        return step_id, mode, action

    def _emit_step_result(
        idx: int,
        step_id: str,
        mode: str,
        action: str,
        res: dict[str, Any],
        step_retries: int = 0,
    ) -> None:
        if emit:
            emit(
                {
                    "type": "step_result",
                    "runId": run_id,
                    "stepId": step_id,
                    "index": idx,
                    "mode": res.get("mode", mode),
                    "action": action,
                    "ok": bool(res.get("ok")),
                    "summary": res.get("summary") or "",
                    "verification": res.get("verification"),
                    "verified": bool(res.get("verified", res.get("ok"))),
                    "verificationMethod": res.get("verificationMethod") or "result_ok",
                    "recoveryAttempts": step_retries,
                    "diagnostics": res.get("diagnostics"),
                    "elapsedMs": res.get("elapsedMs", 0),
                    "error": res.get("error"),
                    "fallbackRecommended": bool(res.get("fallbackRecommended")),
                    "halted": bool(res.get("halted")),
                }
            )

    for wave in waves:
        if _is_cancelled(state, cancel_event):
            halted = True
            halt_reason = state.halt_reason or "Stopped by user."
            break

        # Filter out already-completed steps and validate step schemas before running wave
        runnable: list[tuple[int, dict[str, Any]]] = []
        for idx, step in wave:
            valid_step, schema_err = _validate_batch_step(step)
            if not valid_step:
                failed += 1
                results.append(
                    {
                        "ok": False,
                        "error": f"Step #{idx + 1}: {schema_err}",
                        "elapsedMs": 0,
                        "mode": str(step.get("mode") or "system") if isinstance(step, dict) else "system",
                        "action": str(step.get("action") or "invalid") if isinstance(step, dict) else "invalid",
                        "fallbackRecommended": False,
                    }
                )
                break
            sid = str(step.get("id") or f"step-{idx + 1}")
            if sid in skip_set:
                skipped += 1
                continue
            runnable.append((idx, step))

        if failed > 0:
            break
        if not runnable:
            continue

        # Run wave concurrently with asyncio ONLY when all steps are independent read-only checks
        can_run_parallel = len(runnable) > 1 and all(
            s.get("parallel") is True
            and str(s.get("action") or "").strip().lower() in _PARALLEL_SAFE_ACTIONS
            and not check_step_safety(s)[0]
            for _, s in runnable
        )

        if can_run_parallel:
            meta: list[tuple[int, str, str, str, dict[str, Any]]] = []
            for idx, step in runnable:
                step_id, mode, action = _emit_step_start(idx, step)
                meta.append((idx, step_id, mode, action, step))

            async def _gather_wave() -> list[dict[str, Any]]:
                tasks = [
                    asyncio.to_thread(execute_hybrid_step, item[4], state, default_timeout_ms, cancel_event)
                    for item in meta
                ]
                return await asyncio.gather(*tasks)

            wave_results = asyncio.run(_gather_wave())
            wave_failed = False
            for (idx, step_id, mode, action, _step), res in zip(meta, wave_results):
                results.append(res)
                _emit_step_result(idx, step_id, mode, action, res)
                if res.get("halted"):
                    halted = True
                    halt_reason = str(res.get("error") or state.halt_reason or "Stopped by user.")
                    wave_failed = True
                elif res.get("ok"):
                    completed += 1
                    completed_ids.append(step_id)
                    print(f"[Jarvis Hands] [parallel:{res.get('mode')}] {action}: {res.get('summary', 'ok')} ({res.get('elapsedMs', 0)}ms)")
                else:
                    failed += 1
                    wave_failed = True
                    print(f"[Jarvis Hands] [parallel:{res.get('mode')}] {action} failed: {res.get('error', 'error')}")
            if wave_failed or halted:
                break
            continue

        # Serialized execution for UI / mouse / keyboard / mutation steps
        stop_batch = False
        for idx, step in runnable:
            if _is_cancelled(state, cancel_event):
                halted = True
                halt_reason = state.halt_reason or "Stopped by user."
                stop_batch = True
                break

            step_id, mode, action = _emit_step_start(idx, step)
            retry_cfg = step.get("retryPolicy") if isinstance(step.get("retryPolicy"), dict) else {}
            max_retries = max(0, min(2, int(retry_cfg.get("maxRetries") or 0)))
            backoff_ms = max(100, min(2500, int(retry_cfg.get("backoffMs") or 350)))
            step_retries = 0

            res = execute_hybrid_step(step, state, default_timeout_ms=default_timeout_ms, cancel_event=cancel_event)
            if res.get("requiresConfirmation"):
                results.append(res)
                if emit:
                    emit(
                        {
                            "type": "batch_paused",
                            "runId": run_id,
                            "stepId": step_id,
                            "index": idx,
                            "mode": res.get("mode", mode),
                            "action": action,
                            "reason": res.get("error") or "Safety confirmation required.",
                            "safetyReason": res.get("safetyReason") or "Sensitive action.",
                            "approvalToken": res.get("approvalToken"),
                            "approvalExpiresAt": res.get("approvalExpiresAt"),
                            "sensitiveWindow": bool(res.get("sensitiveWindow")),
                            "completedIds": completed_ids,
                        }
                    )
                _record_local_run(run_id, "paused", completed, failed, recovery_attempts, int(round((time.monotonic() - batch_started) * 1000)))
                return {
                    "ok": False,
                    "paused": True,
                    "pauseIndex": idx,
                    "safetyReason": res.get("safetyReason"),
                    "approvalToken": res.get("approvalToken"),
                    "approvalExpiresAt": res.get("approvalExpiresAt"),
                    "sensitiveWindow": bool(res.get("sensitiveWindow")),
                    "completed": completed,
                    "completedIds": completed_ids,
                    "skipped": skipped,
                    "failed": failed,
                    "recoveryAttempts": recovery_attempts,
                    "results": results,
                }

            # Controlled safe local retry & recovery (never retry halted, timed-out, or permission-denied steps)
            while (
                not res.get("ok")
                and not res.get("halted")
                and not res.get("busy")
                and not res.get("timedOut")
                and not res.get("requiresConfirmation")
                and res.get("fallbackRecommended", True) is not False
                and step_retries < max_retries
                and not _is_cancelled(state, cancel_event)
            ):
                step_retries += 1
                recovery_attempts += 1
                if emit:
                    emit(
                        {
                            "type": "step_progress",
                            "runId": run_id,
                            "stepId": step_id,
                            "index": idx,
                            "mode": mode,
                            "action": action,
                            "message": f"Recovering locally (attempt {step_retries}/{max_retries})...",
                        }
                    )
                if not _sleep_with_failsafe(backoff_ms, state, cancel_event):
                    break
                res = execute_hybrid_step(step, state, default_timeout_ms=default_timeout_ms, cancel_event=cancel_event)

            # Local outcome verification without screenshots
            if res.get("ok"):
                verified, ver_method = _verify_step_locally(step, res)
                res["verified"] = verified
                res["verificationMethod"] = ver_method
            else:
                res["verified"] = False
                res["verificationMethod"] = "none"
                res["diagnostics"] = {
                    "activeWindow": _get_active_window_title(),
                    "retriesAttempted": step_retries,
                    "error": str(res.get("error") or "")[:200],
                }

            results.append(res)
            _emit_step_result(idx, step_id, mode, action, res, step_retries=step_retries)

            if res.get("halted"):
                halted = True
                halt_reason = str(res.get("error") or state.halt_reason or "Stopped by user.")
                stop_batch = True
                break

            if res.get("ok"):
                completed += 1
                completed_ids.append(step_id)
                print(f"[Jarvis Hands] [{res.get('mode')}] {action}: {res.get('summary', 'ok')} ({res.get('elapsedMs', 0)}ms)")
            else:
                failed += 1
                print(f"[Jarvis Hands] [{res.get('mode')}] {action} failed: {res.get('error', 'error')}")
                stop_batch = True
                break

        if stop_batch:
            break

    total_ms = int(round((time.monotonic() - batch_started) * 1000))
    run_status = "stopped" if halted else ("failed" if failed > 0 else "completed")
    _record_local_run(run_id, run_status, completed, failed, recovery_attempts, total_ms)

    if emit:
        emit(
            {
                "type": "batch_done",
                "runId": run_id,
                "completed": completed,
                "completedIds": completed_ids,
                "skipped": skipped,
                "failed": failed,
                "recoveryAttempts": recovery_attempts,
                "totalMs": total_ms,
                "halted": halted,
                "haltReason": halt_reason,
            }
        )
    return {
        "ok": failed == 0 and not halted,
        "completed": completed,
        "completedIds": completed_ids,
        "skipped": skipped,
        "failed": failed,
        "recoveryAttempts": recovery_attempts,
        "totalMs": total_ms,
        "halted": halted,
        "haltReason": halt_reason,
        "results": results,
    }


def _ws_recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("WebSocket closed.")
        buf.extend(chunk)
    return bytes(buf)


def _ws_encode_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    header = bytearray()
    header.append(0x80 | (opcode & 0x0F))
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + payload


def _ws_read_frame(sock: socket.socket) -> tuple[int, bytes]:
    hdr = _ws_recv_exact(sock, 2)
    opcode = hdr[0] & 0x0F
    masked = (hdr[1] & 0x80) != 0
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", _ws_recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _ws_recv_exact(sock, 8))[0]
    if length > WS_MAX_FRAME_BYTES:
        raise ValueError("WebSocket frame exceeds limit.")
    mask_key = _ws_recv_exact(sock, 4) if masked else None
    data = _ws_recv_exact(sock, length) if length else b""
    if mask_key:
        data = bytes(b ^ mask_key[i % 4] for i, b in enumerate(data))
    return opcode, data


class _BridgeWsSession:
    def __init__(self, conn: socket.socket, state: BridgeState) -> None:
        self.conn = conn
        self.state = state
        self.write_lock = threading.Lock()
        self.authed = False
        self.closed = False

    def send_raw(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        frame = _ws_encode_frame(payload, opcode)
        with self.write_lock:
            self.conn.sendall(frame)

    def send_json(self, obj: dict[str, Any]) -> None:
        encoded = json.dumps(obj).encode("utf-8")
        self.send_raw(0x1, encoded)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.state.unregister_ws(self)
        except Exception:
            pass
        try:
            with self.write_lock:
                self.conn.sendall(_ws_encode_frame(b"", opcode=0x8))
        except Exception:
            pass
        try:
            self.conn.close()
        except Exception:
            pass

    def run(self) -> None:
        self.conn.settimeout(5.0)
        try:
            # First frame MUST authenticate using pairing token (never passed in URL query string).
            opcode, data = _ws_read_frame(self.conn)
            if opcode != 0x1:
                self.send_json({"type": "auth_error", "error": "Expected auth frame."})
                return
            auth_msg = json.loads(data.decode("utf-8"))
            if not isinstance(auth_msg, dict) or auth_msg.get("type") != "auth":
                self.send_json({"type": "auth_error", "error": "Authentication required."})
                return
            supplied = str(auth_msg.get("token") or "").strip()
            if not self.state.verify_and_register_ws(supplied, self):
                self.send_json({"type": "auth_error", "error": "Invalid pairing token."})
                return
            if self.closed:
                return

            self.authed = True
            self.conn.settimeout(None)
            if self.closed:
                return
            self.send_json({"type": "auth_ok", "status": _build_health_payload(self.state)})

            while not self.closed:
                opcode, data = _ws_read_frame(self.conn)
                if opcode == 0x8:  # Close
                    break
                if opcode == 0x9:  # Ping
                    self.send_raw(0xA, data)
                    continue
                if opcode == 0xA:  # Pong
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(data.decode("utf-8"))
                except Exception:
                    self.send_json({"type": "error", "error": "Invalid JSON message."})
                    continue
                if not isinstance(msg, dict):
                    continue
                self._handle_message(msg)
        except Exception:
            pass
        finally:
            self.close()

    def _handle_message(self, msg: dict[str, Any]) -> None:
        mtype = str(msg.get("type") or "").strip().lower()
        if mtype == "ping":
            self.send_json({"type": "pong", "ts": int(time.time() * 1000)})
            return
        if mtype == "get_status":
            self.send_json({"type": "status", "status": _build_health_payload(self.state)})
            return
        if mtype in ("stop", "cancel_run", "cancel"):
            reason = str(msg.get("reason") or "Stopped from J.A.R.V.I.S. kill switch.")
            target_run = str(msg.get("runId") or "").strip() or None
            if mtype == "cancel_run" and target_run:
                self.state.cancel_run(target_run, reason)
            else:
                self.state.trigger_stop(reason)
            self.send_json({"type": "halted", "haltReason": reason, "runId": target_run})
            return
        if mtype == "resume":
            try:
                self.state.resume()
                self.send_json({"type": "status", "status": _build_health_payload(self.state)})
            except RuntimeError as exc:
                self.send_json({"type": "error", "code": "TIMED_OUT_IN_FLIGHT", "error": str(exc)})
            return
        if mtype == "screen":
            try:
                req_w = int(msg.get("maxWidth") or DEFAULT_CAPTURE_WIDTH)
                req_q = int(msg.get("quality") or DEFAULT_JPEG_QUALITY)
                tok = str(msg.get("approvalToken") or "").strip() or None
                payload = capture_screen_payload(
                    max_width=req_w,
                    jpeg_quality=req_q,
                    state=self.state,
                    approval_token=tok,
                )
                self.send_json({"type": "screen", "reqId": msg.get("reqId"), **payload})
            except Exception as exc:
                self.send_json({"type": "error", "reqId": msg.get("reqId"), "error": f"Capture failed ({type(exc).__name__})."})
            return
        if mtype == "run_step":
            run_id = str(msg.get("runId") or f"run-{int(time.time() * 1000)}")
            step = msg.get("step")
            if not isinstance(step, dict):
                self.send_json({"type": "error", "runId": run_id, "error": "step must be an object."})
                return
            timeout_ms = int(msg.get("timeoutMs") or DEFAULT_STEP_TIMEOUT_MS)
            acquired, cancel_ev, busy_err = self.state.begin_run(run_id)
            if not acquired:
                self.send_json({"type": "error", "runId": run_id, "code": "RUN_BUSY", "error": busy_err})
                return

            def _exec_single() -> None:
                try:
                    step_id = str(step.get("id") or "step-1")
                    self.send_json(
                        {
                            "type": "step_started",
                            "runId": run_id,
                            "stepId": step_id,
                            "index": 0,
                            "mode": str(step.get("mode") or "system"),
                            "action": str(step.get("action") or ""),
                            "label": str(step.get("targetLabel") or step.get("action") or ""),
                            "activeWindow": _get_active_window_title(),
                        }
                    )
                    res = execute_hybrid_step(
                        step,
                        self.state,
                        default_timeout_ms=timeout_ms,
                        cancel_event=cancel_ev,
                    )
                    if res.get("requiresConfirmation"):
                        self.send_json(
                            {
                                "type": "batch_paused",
                                "runId": run_id,
                                "stepId": step_id,
                                "index": 0,
                                "mode": res.get("mode", "system"),
                                "action": res.get("action", ""),
                                "reason": res.get("error") or "Safety confirmation required.",
                                "safetyReason": res.get("safetyReason") or "Sensitive action.",
                                "approvalToken": res.get("approvalToken"),
                                "approvalExpiresAt": res.get("approvalExpiresAt"),
                                "sensitiveWindow": bool(res.get("sensitiveWindow")),
                            }
                        )
                        return
                    self.send_json(
                        {
                            "type": "step_result",
                            "runId": run_id,
                            "stepId": step_id,
                            "index": 0,
                            **res,
                        }
                    )
                finally:
                    self.state.end_run(run_id)

            threading.Thread(target=_exec_single, name=f"jarvis-ws-step-{run_id}", daemon=True).start()
            return
        if mtype == "run_batch":
            run_id = str(msg.get("runId") or f"run-{int(time.time() * 1000)}")
            steps = msg.get("steps")
            if not isinstance(steps, list) or not (1 <= len(steps) <= HYBRID_MAX_BATCH_STEPS):
                self.send_json(
                    {
                        "type": "error",
                        "runId": run_id,
                        "error": f"steps must contain 1 to {HYBRID_MAX_BATCH_STEPS} items.",
                    }
                )
                return
            try:
                default_timeout = int(msg.get("defaultTimeoutMs") or DEFAULT_STEP_TIMEOUT_MS)
            except (TypeError, ValueError):
                default_timeout = DEFAULT_STEP_TIMEOUT_MS
            raw_skip = msg.get("skipCompletedIds")
            skip_ids = (
                {str(x) for x in raw_skip if isinstance(x, str)}
                if isinstance(raw_skip, list)
                else set()
            )
            acquired, cancel_ev, busy_err = self.state.begin_run(run_id)
            if not acquired:
                self.send_json({"type": "error", "runId": run_id, "code": "RUN_BUSY", "error": busy_err})
                return

            def _exec_batch() -> None:
                try:
                    _run_hybrid_batch(
                        steps,
                        self.state,
                        run_id,
                        default_timeout,
                        self.send_json,
                        skip_ids,
                        cancel_event=cancel_ev,
                    )
                finally:
                    self.state.end_run(run_id)

            threading.Thread(target=_exec_batch, name=f"jarvis-ws-batch-{run_id}", daemon=True).start()
            return
        self.send_json({"type": "error", "error": f"Unknown message type: {mtype}"})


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

        def _is_loopback_peer(self) -> bool:
            peer = (self.client_address[0] if self.client_address else "").strip()
            return peer in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

        def do_GET(self) -> None:
            if not self._is_loopback_peer() or not self._is_valid_host():
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Host not allowed."})
                return
            ok, origin = self._validated_origin(require_present=False)
            if not ok:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed."})
                return

            parsed_url = urlparse(self.path)
            path = parsed_url.path

            if path == "/ws":
                # Strict Origin validation for browser WS upgrades (reject unknown origins; reject non-loopback peers).
                ws_origin_ok, _ = self._validated_origin(require_present=False)
                if not ws_origin_ok or not self._is_loopback_peer():
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed for WebSocket."})
                    return
                upgrade = (self.headers.get("Upgrade") or "").strip().lower()
                ws_key = (self.headers.get("Sec-WebSocket-Key") or "").strip()
                if upgrade != "websocket" or not ws_key:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Expected WebSocket upgrade."})
                    return
                # Reject token query params so credentials never leak into logs
                if parsed_url.query and "token" in parsed_url.query.lower():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Send pairing token in the first WebSocket auth frame, not in the URL."})
                    return
                accept = base64.b64encode(
                    hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()
                ).decode("ascii")
                response = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n"
                    "\r\n"
                ).encode("ascii")
                self.connection.sendall(response)
                session = _BridgeWsSession(self.connection, state)
                session.run()
                self.close_connection = True
                return

            if path == "/health":
                if self._is_authorized():
                    self._send_json(HTTPStatus.OK, _build_health_payload(state), origin)
                else:
                    modes = detect_hybrid_capabilities()
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "authorized": False,
                            "pairingRequired": True,
                            "persistentToken": state.persistent,
                            "tokenMode": "persistent" if state.persistent else "ephemeral",
                            "websocket": True,
                            "supportsHybrid": True,
                            "modes": modes,
                        },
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
                    approval_tok = (self.headers.get("X-Jarvis-Approval-Token") or "").strip() or None
                    payload = capture_screen_payload(
                        max_width=req_w,
                        jpeg_quality=req_q,
                        state=state,
                        approval_token=approval_tok,
                    )
                    payload["halted"] = state.halted
                    payload["haltReason"] = state.halt_reason
                    http_status = HTTPStatus.CONFLICT if payload.get("requiresConfirmation") else HTTPStatus.OK
                    self._send_json(http_status, payload, origin)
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

            if path == "/api/perception/stats":
                mon = state.perception_monitor
                stats = mon.get_stats() if mon is not None else {"available": False, "running": False, "backend": "not_initialized"}
                self._send_json(
                    HTTPStatus.OK,
                    {"ok": True, "perception": stats, "uiaCache": get_uia_cache_stats()},
                    origin,
                )
                return

            if path == "/api/perception/events":
                qs = parse_qs(parsed_url.query)
                try:
                    lim = int(qs.get("limit", ["50"])[0])
                except ValueError:
                    lim = 50
                mon = state.perception_monitor
                events = mon.drain_events(lim) if mon is not None else []
                self._send_json(HTTPStatus.OK, {"ok": True, "events": events}, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."}, origin)

        def do_POST(self) -> None:
            if not self._is_loopback_peer() or not self._is_valid_host():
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
                            "tokenMode": "persistent" if state.persistent else "ephemeral",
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
                try:
                    state.resume()
                    print("[Jarvis Hands] Resumed and ready.")
                    self._send_json(HTTPStatus.OK, {"ok": True, "halted": False}, origin)
                except RuntimeError as exc:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "busy": True, "timedOutInFlight": True, "error": str(exc)},
                        origin,
                    )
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

                run_id = f"http-action-{time.monotonic_ns()}"
                acquired, cancel_ev, busy_err = state.begin_run(run_id)
                if not acquired:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "busy": True, "code": "RUN_BUSY", "error": busy_err},
                        origin,
                    )
                    return

                try:
                    # Uniform safety validation & sensitive-window guard for legacy /api/action.
                    action_step = {**body, "mode": "vision"}
                    needs_approval, safety_reason = check_step_safety(action_step)
                    active_title = _get_active_window_title()
                    sensitive_win = _is_sensitive_window_title(active_title)
                    if sensitive_win and not needs_approval:
                        needs_approval = True
                        safety_reason = "A sensitive window (password, login, banking, or vault) is currently active."
                    if needs_approval:
                        digest = compute_action_digest(
                            action_step,
                            active_window=active_title if sensitive_win else "",
                        )
                        approved_ok, _ = state.verify_and_consume_approval_token(
                            body.get("approvalToken"),
                            digest,
                        )
                        if not approved_ok:
                            tok, exp_ms = state.issue_approval_token(digest)
                            self._send_json(
                                HTTPStatus.CONFLICT,
                                {
                                    "ok": False,
                                    "requiresConfirmation": True,
                                    "sensitiveWindow": sensitive_win,
                                    "safetyReason": safety_reason,
                                    "approvalToken": tok,
                                    "approvalExpiresAt": exp_ms,
                                    "error": f"Paused for safety approval: {safety_reason}",
                                },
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

                    result = execute_gui_action(body, state, cancel_event=cancel_ev)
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
                finally:
                    state.end_run(run_id)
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

                run_id = f"http-actions-{time.monotonic_ns()}"
                acquired, cancel_ev, busy_err = state.begin_run(run_id)
                if not acquired:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "busy": True, "code": "RUN_BUSY", "error": busy_err, "results": []},
                        origin,
                    )
                    return

                results: list[dict[str, Any]] = []
                try:
                    for idx, item in enumerate(raw_actions):
                        if _is_cancelled(state, cancel_ev):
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
                        # Uniform safety validation & sensitive-window guard for every item in /api/actions.
                        action_step = {**item, "mode": "vision"}
                        needs_approval, safety_reason = check_step_safety(action_step)
                        active_title = _get_active_window_title()
                        sensitive_win = _is_sensitive_window_title(active_title)
                        if sensitive_win and not needs_approval:
                            needs_approval = True
                            safety_reason = "A sensitive window (password, login, banking, or vault) is currently active."
                        if needs_approval:
                            digest = compute_action_digest(
                                action_step,
                                active_window=active_title if sensitive_win else "",
                            )
                            approved_ok, _ = state.verify_and_consume_approval_token(
                                item.get("approvalToken"),
                                digest,
                            )
                            if not approved_ok:
                                tok, exp_ms = state.issue_approval_token(digest)
                                self._send_json(
                                    HTTPStatus.CONFLICT,
                                    {
                                        "ok": False,
                                        "requiresConfirmation": True,
                                        "pauseIndex": idx,
                                        "sensitiveWindow": sensitive_win,
                                        "safetyReason": safety_reason,
                                        "approvalToken": tok,
                                        "approvalExpiresAt": exp_ms,
                                        "error": f"Paused for safety approval: {safety_reason}",
                                        "results": results,
                                    },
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
                            res = execute_gui_action(item, state, cancel_event=cancel_ev)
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
                finally:
                    state.end_run(run_id)
                return

            if path == "/api/hybrid/step":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return
                run_id = f"http-step-{time.monotonic_ns()}"
                acquired, cancel_ev, busy_err = state.begin_run(run_id)
                if not acquired:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "busy": True, "code": "RUN_BUSY", "error": busy_err},
                        origin,
                    )
                    return
                try:
                    res = execute_hybrid_step(body, state, cancel_event=cancel_ev)
                    status = HTTPStatus.OK
                    if res.get("halted") or res.get("requiresConfirmation") or res.get("busy"):
                        status = HTTPStatus.CONFLICT
                    self._send_json(status, res, origin)
                finally:
                    state.end_run(run_id)
                return

            if path == "/api/hybrid/batch":
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, origin)
                    return
                raw_steps = body.get("steps")
                if not isinstance(raw_steps, list) or not (1 <= len(raw_steps) <= HYBRID_MAX_BATCH_STEPS):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"error": f"steps must be a list of 1 to {HYBRID_MAX_BATCH_STEPS} items."},
                        origin,
                    )
                    return
                try:
                    timeout_ms = int(body.get("defaultTimeoutMs") or DEFAULT_STEP_TIMEOUT_MS)
                except (TypeError, ValueError):
                    timeout_ms = DEFAULT_STEP_TIMEOUT_MS
                run_id = str(body.get("runId") or f"http-{int(time.time() * 1000)}")
                raw_skip = body.get("skipCompletedIds")
                skip_ids = (
                    {str(x) for x in raw_skip if isinstance(x, str)}
                    if isinstance(raw_skip, list)
                    else set()
                )
                acquired, cancel_ev, busy_err = state.begin_run(run_id)
                if not acquired:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "busy": True, "code": "RUN_BUSY", "error": busy_err},
                        origin,
                    )
                    return
                try:
                    summary = _run_hybrid_batch(
                        raw_steps,
                        state,
                        run_id,
                        timeout_ms,
                        emit=None,
                        skip_completed_ids=skip_ids,
                        cancel_event=cancel_ev,
                    )
                    status = HTTPStatus.CONFLICT if (summary.get("halted") or summary.get("paused")) else HTTPStatus.OK
                    self._send_json(status, summary, origin)
                finally:
                    state.end_run(run_id)
                return

            if path == "/api/hybrid/cancel":
                try:
                    body = self._read_json_body()
                except Exception:
                    body = {}
                reason = str(body.get("reason") or "Workflow cancelled by user.")
                run_id = str(body.get("runId") or "").strip() or None
                cancelled = state.cancel_run(run_id, reason)
                self._send_json(
                    HTTPStatus.OK,
                    {"ok": True, "halted": cancelled, "runId": run_id, "reason": reason},
                    origin,
                )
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
    parser.add_argument(
        "--named-pipe",
        type=str,
        default="",
        help="Optional Windows desktop-mode local named pipe (e.g. \\\\.\\pipe\\jarvis-hands-<session>).",
    )
    args = parser.parse_args()

    if args.named_pipe:
        prefix = r"\\.\pipe\jarvis-hands-"
        suffix = args.named_pipe[len(prefix):] if args.named_pipe.startswith(prefix) else ""
        if (
            not suffix
            or len(suffix) > 80
            or ".." in suffix
            or "\\" in suffix
            or "/" in suffix
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", suffix)
        ):
            print("[Jarvis Hands] Refusing invalid named pipe path.", file=sys.stderr)
            sys.exit(1)
        if sys.platform != "win32":
            print("[Jarvis Hands] Named-pipe worker mode requires Windows 10/11.", file=sys.stderr)
            sys.exit(1)

    _ensure_gui_dependencies()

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
    state.perception_monitor = UiaEventMonitor()
    state.perception_monitor.start()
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

    modes = detect_hybrid_capabilities()
    mode_list = [
        "M1:System",
        f"M2:Browser({'on' if modes['browser'] else 'install playwright'})",
        f"M2:UIA({'on' if modes['uia'] else 'optional'})",
        "M3:Vision",
    ]
    print("=" * 64)
    print(f"  J.A.R.V.I.S. Desktop Hands Hybrid Engine v{BRIDGE_VERSION} is running")
    print("=" * 64)
    print(f"  Bridge URL    : http://localhost:{args.port} (WS: /ws)")
    print(f"  Hybrid Modes  : {' | '.join(mode_list)}")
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
            if state.perception_monitor is not None:
                state.perception_monitor.stop()
        except Exception:
            pass
        try:
            state.recorder.stop()
        except Exception:
            pass
        server.server_close()


if __name__ == "__main__":
    main()
