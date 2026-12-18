#!/usr/bin/env python3
"""
J.A.R.V.I.S. Desktop Hands — Local Companion Bridge

Lets the J.A.R.V.I.S. web or installed desktop app see your screen and perform
strictly allowlisted mouse and keyboard actions on your computer.

Security & safety defaults:
- Binds strictly to 127.0.0.1 (never exposed to your Wi-Fi or the internet).
- Generates a fresh random pairing token on every launch (never saved to disk).
- Enforces an exact Origin allowlist (no wildcard CORS).
- Allows only GUI mouse/keyboard primitives (no shell commands or file access).
- Does not print typed text contents to the terminal log.
- Physical kill switch: slam your mouse into the top-left corner (0, 0) at any
  time to abort immediately, click Stop in the app, or press Ctrl+C here.
"""

from __future__ import annotations

import argparse
import base64
import hmac
import io
import json
import secrets
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

try:
    import mss
    import pyautogui
    from PIL import Image
except ImportError as exc:
    missing = getattr(exc, "name", str(exc))
    print(
        f"\n[Jarvis Hands] Missing dependency: {missing}\n"
        "Install the required packages and retry:\n"
        "  pip install pyautogui pillow mss\n",
        file=sys.stderr,
    )
    sys.exit(1)

pyautogui.FAILSAFE = True
pyautogui.PAUSE = 0.05

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 47821
MAX_BODY_BYTES = 64 * 1024
MAX_CAPTURE_WIDTH = 1280
JPEG_QUALITY = 72
MIN_ACTION_INTERVAL_SEC = 0.25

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
    def __init__(self, token: str, allowed_origins: set[str]) -> None:
        self.token = token
        self.allowed_origins = allowed_origins
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.halted = False
        self.halt_reason = ""
        self.last_action_ts = 0.0

    def trigger_stop(self, reason: str) -> None:
        self.stop_event.set()
        with self.lock:
            self.halted = True
            self.halt_reason = reason

    def resume(self) -> None:
        self.stop_event.clear()
        with self.lock:
            self.halted = False
            self.halt_reason = ""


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
    if not isinstance(val, (int, float)):
        raise ValueError("Coordinates must be numeric.")
    clamped = max(0.0, min(1000.0, float(val)))
    px = int(round((clamped / 1000.0) * max(1, total - 1)))
    # Avoid accidentally landing directly on (0, 0) failsafe corner.
    return max(2, px)


def capture_screen_payload() -> dict[str, Any]:
    logical_w, logical_h = pyautogui.size()
    with mss.mss() as sct:
        # Monitor 1 is the primary display (index 0 spans all monitors).
        monitor = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
        raw = sct.grab(monitor)
        img = Image.frombytes("RGB", raw.size, raw.rgb)

    orig_w, orig_h = img.size
    if orig_w > MAX_CAPTURE_WIDTH:
        ratio = MAX_CAPTURE_WIDTH / float(orig_w)
        new_size = (MAX_CAPTURE_WIDTH, max(1, int(round(orig_h * ratio))))
        resampling = getattr(Image, "Resampling", Image).LANCZOS
        img = img.resize(new_size, resampling)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=JPEG_QUALITY, optimize=True)
    encoded = base64.b64encode(buf.getvalue()).decode("ascii")

    return {
        "ok": True,
        "mimeType": "image/jpeg",
        "imageBase64": encoded,
        "imageWidth": img.size[0],
        "imageHeight": img.size[1],
        "screenWidth": int(logical_w),
        "screenHeight": int(logical_h),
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
    action = str(payload.get("action") or "").strip().lower()
    logical_w, logical_h = pyautogui.size()

    if action == "click":
        x = norm_to_pixel(payload.get("x"), logical_w)
        y = norm_to_pixel(payload.get("y"), logical_h)
        pyautogui.click(x=x, y=y, button="left")
        return {"ok": True, "summary": f"Clicked ({x}, {y})"}

    if action == "double_click":
        x = norm_to_pixel(payload.get("x"), logical_w)
        y = norm_to_pixel(payload.get("y"), logical_h)
        pyautogui.doubleClick(x=x, y=y, button="left")
        return {"ok": True, "summary": f"Double-clicked ({x}, {y})"}

    if action == "right_click":
        x = norm_to_pixel(payload.get("x"), logical_w)
        y = norm_to_pixel(payload.get("y"), logical_h)
        pyautogui.rightClick(x=x, y=y)
        return {"ok": True, "summary": f"Right-clicked ({x}, {y})"}

    if action == "move":
        x = norm_to_pixel(payload.get("x"), logical_w)
        y = norm_to_pixel(payload.get("y"), logical_h)
        pyautogui.moveTo(x, y, duration=0.18)
        return {"ok": True, "summary": f"Moved cursor to ({x}, {y})"}

    if action == "drag":
        x1 = norm_to_pixel(payload.get("x"), logical_w)
        y1 = norm_to_pixel(payload.get("y"), logical_h)
        x2 = norm_to_pixel(payload.get("toX"), logical_w)
        y2 = norm_to_pixel(payload.get("toY"), logical_h)
        pyautogui.moveTo(x1, y1, duration=0.12)
        pyautogui.dragTo(x2, y2, duration=0.35, button="left")
        return {"ok": True, "summary": f"Dragged ({x1}, {y1}) to ({x2}, {y2})"}

    if action == "type_text":
        if payload.get("x") is not None and payload.get("y") is not None:
            x = norm_to_pixel(payload.get("x"), logical_w)
            y = norm_to_pixel(payload.get("y"), logical_h)
            pyautogui.click(x=x, y=y)
            time.sleep(0.08)

        text, skipped = sanitize_typed_text(payload.get("text"))
        if not text:
            raise ValueError(
                "Only standard keyboard characters can be typed automatically. Copy the text from the panel for non-ASCII scripts."
            )

        lines = text.split("\n")
        for idx, line in enumerate(lines):
            if state.stop_event.is_set():
                return {"ok": False, "error": "Stopped by user."}
            if line:
                pyautogui.write(line, interval=0.015)
            if idx < len(lines) - 1:
                pyautogui.press("enter")

        if payload.get("pressEnter") is True and not state.stop_event.is_set():
            pyautogui.press("enter")

        note = f" ({skipped} unsupported char skipped)" if skipped else ""
        return {"ok": True, "summary": f"Typed {len(text)} chars{note}", "skippedChars": skipped}

    if action == "press_key":
        key = normalize_key(payload.get("key"))
        if not key:
            raise ValueError("Unsupported or missing key name.")
        pyautogui.press(key)
        return {"ok": True, "summary": f"Pressed {key}"}

    if action == "hotkey":
        raw_keys = payload.get("keys")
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

        if len(normalized) == 1:
            pyautogui.press(normalized[0])
        else:
            pyautogui.hotkey(*normalized)
        return {"ok": True, "summary": f"Pressed {' + '.join(normalized)}"}

    if action == "scroll":
        raw_delta = payload.get("deltaY", -360)
        if not isinstance(raw_delta, (int, float)):
            raise ValueError("deltaY must be numeric.")
        delta = int(max(-2000, min(2000, raw_delta)))
        if payload.get("x") is not None and payload.get("y") is not None:
            x = norm_to_pixel(payload.get("x"), logical_w)
            y = norm_to_pixel(payload.get("y"), logical_h)
            pyautogui.scroll(delta, x=x, y=y)
        else:
            pyautogui.scroll(delta)
        direction = "up" if delta > 0 else "down"
        return {"ok": True, "summary": f"Scrolled {direction} ({abs(delta)})"}

    if action == "wait":
        raw_ms = payload.get("waitMs", 800)
        if not isinstance(raw_ms, (int, float)):
            raw_ms = 800
        wait_sec = max(0.2, min(5.0, float(raw_ms) / 1000.0))
        if state.stop_event.wait(timeout=wait_sec):
            return {"ok": False, "error": "Stopped by user."}
        return {"ok": True, "summary": f"Waited {int(round(wait_sec * 1000))} ms"}

    raise ValueError(f"Unsupported action: {action!r}")


def make_handler(state: BridgeState) -> type[BaseHTTPRequestHandler]:
    class HandsHandler(BaseHTTPRequestHandler):
        server_version = "JarvisHandsBridge/1.0"
        sys_version = ""

        def log_message(self, fmt: str, *args: Any) -> None:
            # Suppress default verbose access logging to keep terminal clean.
            return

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
            return bool(supplied) and hmac.compare_digest(supplied, state.token)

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
            ok, origin = self._validated_origin(require_present=True)
            if not ok or not origin:
                self.send_response(HTTPStatus.FORBIDDEN)
                self.end_headers()
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            if self.headers.get("Access-Control-Request-Private-Network") == "true":
                self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self) -> None:
            ok, origin = self._validated_origin(require_present=False)
            if not ok:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed."})
                return

            path = urlparse(self.path).path
            if path == "/health":
                if self._is_authorized():
                    w, h = pyautogui.size()
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "authorized": True,
                            "halted": state.halted,
                            "haltReason": state.halt_reason,
                            "platform": sys.platform,
                            "screenWidth": int(w),
                            "screenHeight": int(h),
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
                    payload = capture_screen_payload()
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

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."}, origin)

        def do_POST(self) -> None:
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

                try:
                    result = execute_gui_action(body, state)
                    action_name = str(body.get("action") or "action")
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
    args = parser.parse_args()

    if not (1024 <= args.port <= 65535):
        print("[Jarvis Hands] Port must be between 1024 and 65535.", file=sys.stderr)
        sys.exit(1)

    allowed = set(DEFAULT_ALLOWED_ORIGINS)
    for raw in args.allow_origin:
        norm = normalize_origin(raw)
        if not norm:
            print(f"[Jarvis Hands] Ignoring invalid origin: {raw}", file=sys.stderr)
            continue
        allowed.add(norm)

    token = secrets.token_urlsafe(24)
    state = BridgeState(token=token, allowed_origins=allowed)
    server = ThreadingHTTPServer((DEFAULT_HOST, args.port), make_handler(state))

    print("=" * 64)
    print("  J.A.R.V.I.S. Desktop Hands Bridge is running")
    print("=" * 64)
    print(f"  Bridge URL    : http://localhost:{args.port}")
    print(f"  Pairing Token : {token}")
    print("  Network Scope : Local computer only (127.0.0.1)")
    print("  Emergency Stop: Slam mouse to top-left corner or press Ctrl+C")
    if sys.platform == "darwin":
        print("  macOS Tip     : Allow Screen Recording & Accessibility for this terminal.")
    print("=" * 64)
    print("Paste the Pairing Token into J.A.R.V.I.S. -> Desktop Hands -> Connect.")
    print()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Jarvis Hands] Shutting down cleanly.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
