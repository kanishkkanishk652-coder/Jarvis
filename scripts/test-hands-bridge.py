#!/usr/bin/env python3
"""Regression tests for Phase 1A repairs in scripts/jarvis_hands_bridge.py.

Runs cleanly on headless Linux/macOS/Windows without real GUI side effects by
stubbing pyautogui/mss/PIL only when unavailable, while exercising the real
BridgeState, InputRecorder, safety checks, approval tokens, timeout quarantine,
single-active-run protection, clipboard restore, Unicode validation, and HTTP
endpoint handlers.
"""

from __future__ import annotations

import http.client
import json
import os
import sys
import threading
import time
import types
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)


def _install_headless_stubs() -> None:
    if "pyautogui" not in sys.modules:
        pg = types.ModuleType("pyautogui")
        pg.FAILSAFE = True
        pg.PAUSE = 0.015

        class FailSafeException(Exception):
            pass

        pg.FailSafeException = FailSafeException
        pg.size = lambda: (1920, 1080)
        pg.position = lambda: (500, 500)
        pg.click = lambda *a, **kw: None
        pg.doubleClick = lambda *a, **kw: None
        pg.rightClick = lambda *a, **kw: None
        pg.moveTo = lambda *a, **kw: None
        pg.dragTo = lambda *a, **kw: None
        pg.write = lambda *a, **kw: None
        pg.press = lambda *a, **kw: None
        pg.hotkey = lambda *a, **kw: None
        pg.scroll = lambda *a, **kw: None
        pg.hscroll = lambda *a, **kw: None
        sys.modules["pyautogui"] = pg

    if "mss" not in sys.modules:
        mss_mod = types.ModuleType("mss")

        class _FakeGrab:
            size = (2, 2)
            rgb = b"\x00" * (2 * 2 * 3)

        class _FakeMss:
            monitors = [
                {"left": 0, "top": 0, "width": 1920, "height": 1080},
                {"left": 0, "top": 0, "width": 1920, "height": 1080},
            ]

            def grab(self, _mon):
                return _FakeGrab()

        mss_mod.mss = lambda: _FakeMss()
        sys.modules["mss"] = mss_mod

    if "PIL" not in sys.modules:
        pil_mod = types.ModuleType("PIL")
        img_mod = types.ModuleType("PIL.Image")

        class _FakeImg:
            def __init__(self, size=(2, 2)):
                self.size = size

            def resize(self, new_size, _resample=None):
                return _FakeImg(new_size)

            def save(self, buf, format="JPEG", quality=70):  # noqa: A002
                buf.write(b"\xff\xd8\xff\xd9")

        class _Resampling:
            LANCZOS = 1

        img_mod.Resampling = _Resampling
        img_mod.frombytes = lambda _mode, size, _data: _FakeImg(size)
        pil_mod.Image = img_mod
        sys.modules["PIL"] = pil_mod
        sys.modules["PIL.Image"] = img_mod


_install_headless_stubs()
import jarvis_hands_bridge as bridge  # noqa: E402


class JarvisHandsPhase1ARegressionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.state = bridge.BridgeState(
            token="test-pairing-token-1234567890",
            allowed_origins={"http://localhost:3000"},
            port=0,
            persistent=False,
        )

    def test_ctypes_imported_at_module_scope(self) -> None:
        self.assertIn("ctypes", bridge.__dict__)
        # On Linux returns "" cleanly without NameError; on Windows returns title or "".
        title = bridge._get_active_window_title()
        self.assertIsInstance(title, str)

    def test_get_active_window_title_windows_mock(self) -> None:
        fake_user32 = mock.Mock()
        fake_user32.GetForegroundWindow.return_value = 12345
        fake_user32.GetWindowTextLengthW.return_value = len("Notepad - Test")

        def _fill_buf(_hwnd, buf, _n):
            buf.value = "Notepad - Test"
            return len(buf.value)

        fake_user32.GetWindowTextW.side_effect = _fill_buf
        fake_windll = mock.Mock(user32=fake_user32)
        fake_wintypes = types.SimpleNamespace(
            HWND=bridge.ctypes.c_void_p,
            LPWSTR=bridge.ctypes.c_wchar_p,
        )
        with (
            mock.patch.object(bridge.sys, "platform", "win32"),
            mock.patch.object(bridge, "wintypes", fake_wintypes),
            mock.patch.object(bridge.ctypes, "windll", fake_windll, create=True),
        ):
            self.assertEqual(bridge._get_active_window_title(), "Notepad - Test")

    def test_blocked_combos_alias_normalization(self) -> None:
        with self.assertRaises(PermissionError):
            bridge._validate_combo_allowed(["control", "shift", "escape"])
        with self.assertRaises(PermissionError):
            bridge._validate_combo_allowed(["lwin", "r"])
        with self.assertRaises(PermissionError):
            bridge._validate_combo_allowed(["rwin", "x"])
        with self.assertRaises(PermissionError):
            bridge._validate_combo_allowed(["lalt", "f4"])
        with self.assertRaises(PermissionError):
            bridge._validate_combo_allowed(["ctrl", "alt", "del"])
        norm, _ = bridge._validate_combo_allowed(["control", "c"])
        self.assertEqual(norm, ["ctrl", "c"])

    def test_action_bound_single_use_approval_token(self) -> None:
        step = {"mode": "system", "action": "delete_file", "path": "C:/temp/a.txt"}
        # Caller-supplied approved: true MUST NOT bypass verification.
        res1 = bridge.execute_hybrid_step({**step, "approved": True}, self.state)
        self.assertFalse(res1["ok"])
        self.assertTrue(res1["requiresConfirmation"])
        tok = res1.get("approvalToken")
        self.assertTrue(isinstance(tok, str) and "." in tok)

        # Tampered argument MUST be rejected even with a genuine token.
        tampered = {**step, "path": "C:/temp/b.txt", "approvalToken": tok}
        res_tampered = bridge.execute_hybrid_step(tampered, self.state)
        self.assertFalse(res_tampered["ok"])
        self.assertTrue(res_tampered["requiresConfirmation"])

        # Matching digest succeeds once (and replay fails because token is single-use).
        digest = bridge.compute_action_digest(step)
        ok_first, err_first = self.state.verify_and_consume_approval_token(tok, digest)
        self.assertTrue(ok_first, err_first)
        ok_replay, _ = self.state.verify_and_consume_approval_token(tok, digest)
        self.assertFalse(ok_replay)

        # Expired token MUST be rejected.
        exp_tok, _ = self.state.issue_approval_token(digest, ttl_sec=0.0)
        # Force payload expiry timestamp into the past via signing secret.
        expired_payload = bridge._b64url_encode(
            json.dumps({"d": digest, "e": int((time.time() - 10) * 1000), "n": "oldnonce"}).encode("utf-8")
        )
        import hashlib
        import hmac

        sig = hmac.new(self.state._approval_secret, expired_payload.encode("ascii"), hashlib.sha256).digest()
        forged_expired = f"{expired_payload}.{bridge._b64url_encode(sig)}"
        ok_exp, _ = self.state.verify_and_consume_approval_token(forged_expired, digest)
        self.assertFalse(ok_exp)
        self.assertTrue(isinstance(exp_tok, str))

    def test_single_active_run_and_scoped_cancel(self) -> None:
        ok1, cancel1, err1 = self.state.begin_run("run-1")
        self.assertTrue(ok1, err1)
        ok2, _cancel2, err2 = self.state.begin_run("run-2")
        self.assertFalse(ok2)
        self.assertIn("run-1", err2)
        # Cancelling wrong runId MUST NOT cancel run-1.
        self.assertFalse(self.state.cancel_run("run-other", "wrong id"))
        self.assertFalse(cancel1.is_set())
        # Cancelling run-1 sets cancel1.
        self.assertTrue(self.state.cancel_run("run-1", "user stop"))
        self.assertTrue(cancel1.is_set())
        self.state.end_run("run-1")
        self.state.resume()
        ok3, _cancel3, err3 = self.state.begin_run("run-3")
        self.assertTrue(ok3, err3)
        self.state.end_run("run-3")

    def test_timeout_quarantine_blocks_new_mutations_until_exit(self) -> None:
        release = threading.Event()
        entered = threading.Event()

        def _slow_action(_step, _state, _cancel=None):
            entered.set()
            release.wait(timeout=3.0)
            return {"ok": True, "summary": "late finish"}

        with mock.patch.object(bridge, "execute_system_action", side_effect=_slow_action):
            res = bridge.execute_hybrid_step(
                {"mode": "system", "action": "open_application", "app": "notepad", "timeoutMs": 500},
                self.state,
            )
        self.assertTrue(entered.is_set())
        self.assertFalse(res["ok"])
        self.assertTrue(res.get("timedOut"))
        self.assertTrue(res.get("timedOutInFlight"))

        # Subsequent mutation MUST be refused while timed-out worker is still alive.
        res_blocked = bridge.execute_hybrid_step(
            {"mode": "vision", "action": "click", "x": 100, "y": 100},
            self.state,
        )
        self.assertFalse(res_blocked["ok"])
        self.assertTrue(res_blocked.get("busy"))
        self.assertTrue(res_blocked.get("timedOutInFlight"))

        # Resume must also refuse while quarantined.
        with self.assertRaises(RuntimeError):
            self.state.resume()

        # Once worker exits, quarantine clears automatically.
        release.set()
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            q, _ = self.state.check_in_flight_quarantine()
            if not q:
                break
            time.sleep(0.02)
        q_after, _ = self.state.check_in_flight_quarantine()
        self.assertFalse(q_after)

    def test_sensitive_window_guards_execution_capture_and_recording(self) -> None:
        with mock.patch.object(bridge, "_get_active_window_title", return_value="1Password - Vault Login"):
            # Automated execution paused.
            res = bridge.execute_hybrid_step(
                {"mode": "vision", "action": "type_text", "text": "hello"},
                self.state,
            )
            self.assertFalse(res["ok"])
            self.assertTrue(res["requiresConfirmation"])
            self.assertTrue(res["sensitiveWindow"])

            # Screen capture blocked with approval token.
            cap = bridge.capture_screen_payload(state=self.state)
            self.assertFalse(cap["ok"])
            self.assertTrue(cap["sensitiveWindow"])
            self.assertTrue(cap["requiresConfirmation"])
            self.assertTrue(isinstance(cap.get("approvalToken"), str))

            # Checkpoint screenshot blocked.
            self.assertIsNone(bridge._capture_checkpoint_jpeg())

            # Recording drops keystrokes in sensitive windows.
            rec = bridge.InputRecorder()
            rec._reset_buffers(capture_checkpoints=False, max_checkpoints=0, now_ms=100.0)
            rec.record_key_event("a", "a", set(), now_ms=120.0)
            st = rec.status()
            self.assertEqual(st["eventCount"], 0)
            self.assertEqual(st["sensitiveEventsRedacted"], 1)

    def test_non_blocking_raw_event_worker_records_without_hook_size_call(self) -> None:
        rec = bridge.InputRecorder()
        rec._reset_buffers(capture_checkpoints=False, max_checkpoints=0, now_ms=100.0)
        rec._start_raw_event_worker()
        try:
            with mock.patch.object(bridge.pyautogui, "size", side_effect=AssertionError("size() must not run in hook enqueue!")):
                rec._enqueue_raw_event(("click", "left", 960, 540, 150.0))
                rec._enqueue_raw_event(("scroll", 0, -120, 960, 540, 200.0))
                deadline = time.monotonic() + 1.5
                while time.monotonic() < deadline and rec.status()["eventCount"] < 2:
                    time.sleep(0.01)
            out = rec.stop()
            self.assertEqual(len(out["events"]), 2)
            self.assertEqual(out["events"][0]["action"], "click")
            self.assertEqual(out["events"][1]["action"], "scroll")
        finally:
            if rec.is_recording():
                rec.stop()

    def test_clipboard_save_and_restore_on_paste_block(self) -> None:
        clipboard_state = {"text": "USER_ORIGINAL_CLIPBOARD"}

        def _fake_read():
            return True, clipboard_state["text"]

        def _fake_copy(val: str) -> bool:
            clipboard_state["text"] = val
            return True

        with (
            mock.patch.object(bridge, "_read_clipboard", side_effect=_fake_read),
            mock.patch.object(bridge, "_copy_to_clipboard", side_effect=_fake_copy),
            mock.patch.object(bridge.pyautogui, "hotkey") as fake_hotkey,
        ):
            res = bridge.execute_system_action(
                {"action": "paste_block", "text": "नमस्ते दुनिया 🚀\nLine 2"},
                self.state,
            )
        self.assertTrue(res["ok"])
        self.assertTrue(res["verification"]["clipboardRestored"])
        self.assertEqual(clipboard_state["text"], "USER_ORIGINAL_CLIPBOARD")
        fake_hotkey.assert_called_once()

    def test_unicode_and_long_text_no_silent_truncation(self) -> None:
        # Non-ASCII rejected cleanly when allow_unicode=False (never silently stripped).
        with self.assertRaises(ValueError):
            bridge.sanitize_typed_text("Hello नमस्ते", allow_unicode=False)
        # Non-ASCII preserved completely when allow_unicode=True.
        val, skipped = bridge.sanitize_typed_text("Hello नमस्ते 🚀 日本語", allow_unicode=True)
        self.assertEqual(val, "Hello नमस्ते 🚀 日本語")
        self.assertEqual(skipped, 0)
        # Over-limit text raises ValueError (never silently truncated to 1000/12000).
        with self.assertRaises(ValueError):
            bridge.sanitize_typed_text("a" * (bridge.MAX_DIRECT_TYPE_LEN + 1), allow_unicode=False)
        with self.assertRaises(ValueError):
            bridge.execute_system_action(
                {"action": "paste_block", "text": "x" * (bridge.MAX_PASTE_TEXT_LEN + 1)},
                self.state,
            )
        # Recording preserves printable Unicode chars too.
        rec = bridge.InputRecorder()
        rec._reset_buffers(capture_checkpoints=False, max_checkpoints=0, now_ms=10.0)
        with mock.patch.object(bridge, "_get_active_window_title", return_value="Notepad"):
            rec.record_key_event("", "é", set(), now_ms=20.0)
        self.assertEqual(rec._events[0]["text"], "é")

    def test_http_endpoints_enforce_safety_and_approvals(self) -> None:
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(self.state))
        self.state.port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            headers = {
                "Authorization": f"Bearer {self.state.token}",
                "Content-Type": "application/json",
                "Host": f"127.0.0.1:{self.state.port}",
            }

            # 1) Legacy /api/action enforces sensitive check and rejects caller-supplied approved: true.
            conn = http.client.HTTPConnection("127.0.0.1", self.state.port, timeout=3)
            conn.request(
                "POST",
                "/api/action",
                body=json.dumps({"action": "delete_file", "approved": True}),
                headers=headers,
            )
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp.status, 409)
            self.assertTrue(body.get("requiresConfirmation"))
            self.assertTrue(isinstance(body.get("approvalToken"), str))

            # 2) Legacy /api/actions enforces sensitive check on every item.
            conn = http.client.HTTPConnection("127.0.0.1", self.state.port, timeout=3)
            conn.request(
                "POST",
                "/api/actions",
                body=json.dumps({"actions": [{"action": "type_text", "text": "my password is secret"}]}),
                headers=headers,
            )
            resp2 = conn.getresponse()
            body2 = json.loads(resp2.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp2.status, 409)
            self.assertTrue(body2.get("requiresConfirmation"))

            # 3) Disallowed Origin is rejected on /ws upgrade.
            conn = http.client.HTTPConnection("127.0.0.1", self.state.port, timeout=3)
            conn.request(
                "GET",
                "/ws",
                headers={
                    "Host": f"127.0.0.1:{self.state.port}",
                    "Origin": "https://evil.example",
                    "Upgrade": "websocket",
                    "Connection": "Upgrade",
                    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
                    "Sec-WebSocket-Version": "13",
                },
            )
            resp3 = conn.getresponse()
            resp3.read()
            conn.close()
            self.assertEqual(resp3.status, 403)
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_ws_auth_and_rotate_token_atomic_no_stale_registration(self) -> None:
        class _FakeWsClient:
            def __init__(self, used_token: str) -> None:
                self.used_token = used_token
                self.closed = False
                self.messages: list[dict] = []

            def send_json(self, payload: dict) -> None:
                self.messages.append(payload)

            def close(self) -> None:
                self.closed = True

        # Run 200 tight concurrent races between verify_and_register_ws(old_token) and rotate_token().
        for _ in range(200):
            state = bridge.BridgeState(
                token="initial_race_token_1234567890",
                allowed_origins={"http://localhost:3000"},
                persistent=False,
            )
            old_token = state.token
            client = _FakeWsClient(old_token)
            barrier = threading.Barrier(2)
            registered: list[bool] = []

            def do_auth() -> None:
                barrier.wait()
                registered.append(state.verify_and_register_ws(old_token, client))

            def do_rotate() -> None:
                barrier.wait()
                state.rotate_token()

            t1 = threading.Thread(target=do_auth)
            t2 = threading.Thread(target=do_rotate)
            t1.start()
            t2.start()
            t1.join(timeout=2)
            t2.join(timeout=2)

            self.assertFalse(t1.is_alive())
            self.assertFalse(t2.is_alive())
            # Invariant: after rotate_token() completes, NO old-token client may remain registered.
            with state.lock:
                self.assertEqual(state._ws_clients, [])
            if registered and registered[0]:
                # If auth won the lock first, rotation MUST have evicted and closed it with auth_error.
                self.assertTrue(client.closed)
                self.assertTrue(any(m.get("type") == "auth_error" for m in client.messages))
            else:
                self.assertEqual(registered, [False])

    def test_health_and_rotate_schema_consistency(self) -> None:
        for persistent, expected_mode in ((False, "ephemeral"), (True, "persistent")):
            state = bridge.BridgeState(
                token="schema_test_token_1234567890",
                allowed_origins={"http://localhost:3000"},
                persistent=persistent,
            )
            httpd = ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(state))
            state.port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                host_hdr = {"Host": f"127.0.0.1:{state.port}"}

                # Unauthenticated /health
                conn = http.client.HTTPConnection("127.0.0.1", state.port, timeout=3)
                conn.request("GET", "/health", headers=host_hdr)
                resp = conn.getresponse()
                unauth = json.loads(resp.read().decode("utf-8"))
                conn.close()
                self.assertEqual(resp.status, 200)
                self.assertFalse(unauth["authorized"])
                self.assertEqual(unauth["persistentToken"], persistent)
                self.assertEqual(unauth["tokenMode"], expected_mode)

                # Authenticated /health
                auth_hdr = {**host_hdr, "Authorization": f"Bearer {state.token}"}
                conn = http.client.HTTPConnection("127.0.0.1", state.port, timeout=3)
                conn.request("GET", "/health", headers=auth_hdr)
                resp = conn.getresponse()
                auth = json.loads(resp.read().decode("utf-8"))
                conn.close()
                self.assertEqual(resp.status, 200)
                self.assertTrue(auth["authorized"])
                self.assertEqual(auth["persistentToken"], persistent)
                self.assertEqual(auth["tokenMode"], expected_mode)

                # /api/token/rotate (patch disk write when persistent so no local files are created)
                with mock.patch.object(bridge, "_write_saved_token", return_value="/tmp/mock-token"):
                    conn = http.client.HTTPConnection("127.0.0.1", state.port, timeout=3)
                    conn.request("POST", "/api/token/rotate", body="{}", headers={**auth_hdr, "Content-Type": "application/json"})
                    resp = conn.getresponse()
                    rot = json.loads(resp.read().decode("utf-8"))
                    conn.close()
                self.assertEqual(resp.status, 200)
                self.assertTrue(rot["ok"])
                self.assertEqual(rot["persistentToken"], persistent)
                self.assertEqual(rot["tokenMode"], expected_mode)
            finally:
                httpd.shutdown()
                httpd.server_close()


class JarvisHandsStage2Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.state = bridge.BridgeState(
            token="stage2-test-token-1234567890",
            allowed_origins={"http://localhost:3000"},
            port=0,
            persistent=False,
        )
        bridge.clear_uia_cache(reset_stats=True)
        bridge.detect_hybrid_capabilities(force_refresh=True)

    def tearDown(self) -> None:
        bridge.clear_uia_cache(reset_stats=True)

    def test_resolve_execution_route_precedence(self) -> None:
        caps_all = {"system": True, "uia": True, "browser": True, "vision": True, "websocket": True}
        caps_no_uia = {**caps_all, "uia": False, "browser": False}

        # System direct action takes priority when mode omitted
        self.assertEqual(bridge.resolve_execution_route({"action": "find_window"}, caps_all), ("system", "find_window"))
        # Semantic grounding auto-upgrades vision click/type to UIA when UIA is available
        self.assertEqual(
            bridge.resolve_execution_route({"mode": "vision", "action": "click", "automationId": "SubmitBtn"}, caps_all),
            ("uia", "ui_click"),
        )
        self.assertEqual(
            bridge.resolve_execution_route(
                {"mode": "vision", "action": "type_and_enter", "windowTitle": "Notepad", "controlName": "Editor"},
                caps_all,
            ),
            ("uia", "ui_type"),
        )
        # Without UIA, ungrounded/auto-upgradable vision stays on vision and ui_/browser_ fall back cleanly
        self.assertEqual(
            bridge.resolve_execution_route({"mode": "vision", "action": "click", "automationId": "SubmitBtn"}, caps_no_uia),
            ("vision", "click"),
        )
        self.assertEqual(bridge.resolve_execution_route({"action": "ui_click"}, caps_no_uia), ("vision", "ui_click"))
        self.assertEqual(bridge.resolve_execution_route({"action": "browser_click"}, caps_no_uia), ("vision", "browser_click"))
        # With browser enabled, browser_ routes to browser
        self.assertEqual(bridge.resolve_execution_route({"action": "browser_click"}, caps_all), ("browser", "browser_click"))

    def test_execute_hybrid_step_type_and_enter_preserves_press_enter_on_uia_upgrade(self) -> None:
        captured: dict = {}

        def _fake_uia(step: dict, _timeout_ms: int) -> dict:
            captured.update(step)
            return {"ok": True, "summary": "ok"}

        with (
            mock.patch.object(
                bridge,
                "detect_hybrid_capabilities",
                return_value={"system": True, "uia": True, "browser": False, "vision": True, "websocket": True},
            ),
            mock.patch.object(bridge, "_get_active_window_title", return_value="Notepad"),
            mock.patch.object(bridge, "execute_uia_action", side_effect=_fake_uia),
        ):
            res = bridge.execute_hybrid_step(
                {
                    "mode": "vision",
                    "action": "type_and_enter",
                    "windowTitle": "Notepad",
                    "controlName": "Editor",
                    "text": "hello world",
                },
                self.state,
            )
        self.assertTrue(res["ok"])
        self.assertEqual(captured.get("mode"), "uia")
        self.assertEqual(captured.get("action"), "ui_type")
        self.assertIs(captured.get("pressEnter"), True)

    def test_uia_cache_hits_staleness_invalidation_and_value_verification(self) -> None:
        counters = {"windows_calls": 0, "child_calls": 0}
        win_state = {"alive": True, "title": "Notepad - Draft"}

        class _FakeCtrl:
            def __init__(self) -> None:
                self.alive = True
                self.value = ""

            def wait(self, *_a, **_kw) -> None:
                return None

            def exists(self, timeout=0) -> bool:
                return self.alive

            def is_enabled(self) -> bool:
                return self.alive

            def click_input(self) -> None:
                return None

            def set_edit_text(self, text: str) -> None:
                self.value = text

            def get_value(self) -> str:
                return self.value

        ctrl_holder = {"ctrl": _FakeCtrl()}

        class _FakeWin:
            def exists(self, timeout=0) -> bool:
                return win_state["alive"]

            def window_text(self) -> str:
                return win_state["title"]

            def child_window(self, **_kw) -> _FakeCtrl:
                counters["child_calls"] += 1
                return ctrl_holder["ctrl"]

        class _FakeDesktop:
            def __init__(self, backend="uia") -> None:
                self.backend = backend

            def windows(self) -> list[_FakeWin]:
                counters["windows_calls"] += 1
                return [_FakeWin()]

        fake_pywinauto = types.ModuleType("pywinauto")
        fake_pywinauto.Desktop = _FakeDesktop

        prev_mod = sys.modules.get("pywinauto")
        sys.modules["pywinauto"] = fake_pywinauto
        try:
            with (
                mock.patch.object(bridge.sys, "platform", "win32"),
                mock.patch.object(
                    bridge,
                    "detect_hybrid_capabilities",
                    return_value={"system": True, "uia": True, "browser": False, "vision": True, "websocket": True},
                ),
            ):
                # 1st call: miss on window & control
                r1 = bridge.execute_uia_action(
                    {"action": "ui_click", "windowTitle": "Notepad", "controlName": "Save"},
                    2000,
                )
                self.assertTrue(r1["ok"])
                self.assertFalse(r1["verification"]["cachedControl"])
                self.assertEqual(counters["windows_calls"], 1)
                self.assertEqual(counters["child_calls"], 1)

                # 2nd call: cache hit on both window & control
                r2 = bridge.execute_uia_action(
                    {"action": "ui_click", "windowTitle": "Notepad", "controlName": "Save"},
                    2000,
                )
                self.assertTrue(r2["ok"])
                self.assertTrue(r2["verification"]["cachedControl"])
                self.assertTrue(r2["verification"]["enabledAfter"])
                self.assertEqual(counters["windows_calls"], 1)
                self.assertEqual(counters["child_calls"], 1)

                # ui_type verifies value without leaking text
                secret_sample = "Draft Note Body 42"
                r_type = bridge.execute_uia_action(
                    {"action": "ui_type", "windowTitle": "Notepad", "controlName": "Save", "text": secret_sample},
                    2000,
                )
                self.assertTrue(r_type["ok"])
                self.assertIs(r_type["verification"]["valueVerified"], True)
                self.assertEqual(r_type["verification"]["typedChars"], len(secret_sample))
                self.assertNotIn(secret_sample, r_type["summary"])
                self.assertNotIn(secret_sample, json.dumps(r_type["verification"]))

                # Title change invalidates window cache AND dependent control cache entries
                win_state["title"] = "Other App"
                r_miss = bridge.execute_uia_action(
                    {"action": "ui_click", "windowTitle": "Notepad", "controlName": "Save"},
                    2000,
                )
                self.assertFalse(r_miss["ok"])
                self.assertEqual(counters["windows_calls"], 2)

                # Window reappears -> re-resolves cleanly
                win_state["title"] = "Notepad - Reopened"
                ctrl_holder["ctrl"] = _FakeCtrl()
                r3 = bridge.execute_uia_action(
                    {"action": "ui_click", "windowTitle": "Notepad", "controlName": "Save"},
                    2000,
                )
                self.assertTrue(r3["ok"])
                self.assertFalse(r3["verification"]["cachedControl"])
                self.assertEqual(counters["windows_calls"], 3)
                self.assertEqual(counters["child_calls"], 2)

                stats = bridge.get_uia_cache_stats()
                self.assertGreaterEqual(stats["windowCacheHits"], 2)
                self.assertGreaterEqual(stats["controlCacheHits"], 2)
                self.assertEqual(stats["windowInvalidations"], 1)
        finally:
            if prev_mod is None:
                sys.modules.pop("pywinauto", None)
            else:
                sys.modules["pywinauto"] = prev_mod

    def test_validate_batch_step_and_preconditions(self) -> None:
        self.assertFalse(bridge._validate_batch_step("not-a-dict")[0])
        self.assertFalse(bridge._validate_batch_step({"mode": "system"})[0])
        self.assertFalse(bridge._validate_batch_step({"mode": "invalid_mode", "action": "click"})[0])
        self.assertFalse(bridge._validate_batch_step({"mode": "vision", "action": "delete_file"})[0])
        self.assertFalse(bridge._validate_batch_step({"mode": "vision", "action": "wait", "preconditions": "bad"})[0])
        self.assertTrue(bridge._validate_batch_step({"mode": "vision", "action": "wait", "waitMs": 0})[0])

        # Batch aborts cleanly on invalid step without executing subsequent valid wave
        executed: list[str] = []
        with mock.patch.object(bridge, "execute_hybrid_step", side_effect=lambda s, *a, **kw: executed.append(s["action"]) or {"ok": True}):
            res = bridge._run_hybrid_batch(
                [
                    {"mode": "vision", "action": "not_allowed_action"},
                    {"mode": "vision", "action": "wait", "waitMs": 0},
                ],
                self.state,
                "run-invalid",
            )
        self.assertFalse(res["ok"])
        self.assertEqual(res["failed"], 1)
        self.assertEqual(executed, [])

        # activeWindowContains precondition check
        with mock.patch.object(bridge, "_get_active_window_title", return_value="Chrome - Docs"):
            pre_fail = bridge.execute_hybrid_step(
                {
                    "mode": "vision",
                    "action": "wait",
                    "waitMs": 0,
                    "preconditions": {"activeWindowContains": "Notepad"},
                },
                self.state,
            )
            self.assertFalse(pre_fail["ok"])
            self.assertTrue(pre_fail.get("preconditionFailed"))

            pre_ok = bridge.execute_hybrid_step(
                {
                    "mode": "vision",
                    "action": "wait",
                    "waitMs": 0,
                    "preconditions": {"activeWindowContains": "Chrome"},
                },
                self.state,
            )
            self.assertTrue(pre_ok["ok"])

    def test_scoped_cancel_event_stops_batch_without_global_halt(self) -> None:
        cancel = threading.Event()
        seen: list[str] = []

        def _fake_exec(step: dict, *_a, **_kw) -> dict:
            seen.append(step["id"])
            cancel.set()
            return {"ok": True, "summary": "done"}

        with mock.patch.object(bridge, "execute_hybrid_step", side_effect=_fake_exec):
            res = bridge._run_hybrid_batch(
                [
                    {"id": "s1", "mode": "vision", "action": "wait", "waitMs": 0},
                    {"id": "s2", "mode": "vision", "action": "wait", "waitMs": 0},
                ],
                self.state,
                "run-scoped-cancel",
                cancel_event=cancel,
            )
        self.assertTrue(res["halted"])
        self.assertEqual(seen, ["s1"])
        self.assertFalse(self.state.halted)

    def test_read_only_steps_skip_active_window_lookup(self) -> None:
        emitted: list[dict] = []
        with (
            mock.patch.object(bridge, "_get_active_window_title", side_effect=AssertionError("Must not inspect active window for read-only step!")),
            mock.patch.object(bridge, "execute_system_action", return_value={"ok": True, "summary": "found"}),
        ):
            res = bridge._run_hybrid_batch(
                [{"id": "ro-1", "mode": "system", "action": "find_window", "title": "Notepad"}],
                self.state,
                "run-ro",
                emit=emitted.append,
            )
        self.assertTrue(res["ok"])
        self.assertEqual(res["completed"], 1)
        started_evt = next(e for e in emitted if e["type"] == "step_started")
        self.assertEqual(started_evt["activeWindow"], "")

    def test_detect_hybrid_capabilities_ttl_cache(self) -> None:
        with mock.patch.object(bridge.importlib.util, "find_spec", return_value=None) as spy:
            bridge.detect_hybrid_capabilities(force_refresh=True)
            first_count = spy.call_count
            bridge.detect_hybrid_capabilities()
            bridge.detect_hybrid_capabilities()
            self.assertEqual(spy.call_count, first_count)
            bridge.detect_hybrid_capabilities(force_refresh=True)
            self.assertGreater(spy.call_count, first_count)

    def test_wait_zero_ms_does_not_sleep_50ms_floor(self) -> None:
        t0 = time.monotonic()
        res = bridge.execute_gui_action({"action": "wait", "waitMs": 0}, self.state)
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        self.assertTrue(res["ok"])
        self.assertEqual(res["summary"], "Waited 0 ms")
        self.assertLess(elapsed_ms, 40.0)

    def test_stage5_uia_event_monitor_queue_and_registration(self) -> None:
        mon = bridge.UiaEventMonitor(max_queue_size=16)
        r1 = mon.register_handlers(["focus_changed", "window_closed", "unknown_kind"])
        self.assertEqual(r1["added"], ["focus_changed", "window_closed"])
        # Duplicate registration is suppressed
        r2 = mon.register_handlers(["focus_changed", "window_closed"])
        self.assertEqual(r2["added"], [])
        self.assertEqual(r2["registered"], ["focus_changed", "window_closed"])

        # Non-blocking overflow drops oldest instead of stalling
        for i in range(25):
            ok = mon.enqueue_event("uia_element_changed", window_title=f"App {i}", target=f"Btn {i}")
            self.assertTrue(ok)
        stats = mon.get_stats()
        self.assertEqual(stats["queueDepth"], 16)
        self.assertGreaterEqual(stats["droppedEvents"], 9)
        drained = mon.drain_events(30)
        self.assertEqual(len(drained), 16)
        self.assertEqual(drained[-1]["target"], "Btn 24")

        # Sensitive window title redaction
        mon.enqueue_event("window_focused", window_title="1Password - Vault", target="Master Password")
        sens = mon.drain_events(1)[0]
        self.assertTrue(sens["sensitiveWindow"])
        self.assertEqual(sens["target"], "[SENSITIVE_WINDOW]")

        # Clean unregister
        unreg = mon.unregister_all()
        self.assertEqual(unreg, 2)
        self.assertEqual(mon.get_stats()["registeredHandlers"], [])

    def test_stage5_targeted_uia_invalidation_and_synthetic_suppression(self) -> None:
        bridge.clear_uia_cache(reset_stats=True)
        now = time.monotonic()
        with bridge._UIA_CACHE_LOCK:
            bridge._UIA_WINDOW_CACHE["notepad"] = (now, object(), "Notepad - Draft.txt")
            bridge._UIA_WINDOW_CACHE["calculator"] = (now, object(), "Calculator")
            bridge._UIA_CONTROL_CACHE[("notepad", "save", "", "")] = (now, object())
            bridge._UIA_CONTROL_CACHE[("calculator", "equals", "", "")] = (now, object())

        mon = bridge.UiaEventMonitor(max_queue_size=16)
        mon.enqueue_event("window_closed", window_title="Notepad")
        with bridge._UIA_CACHE_LOCK:
            self.assertNotIn("notepad", bridge._UIA_WINDOW_CACHE)
            self.assertIn("calculator", bridge._UIA_WINDOW_CACHE)
            self.assertNotIn(("notepad", "save", "", ""), bridge._UIA_CONTROL_CACHE)
            self.assertIn(("calculator", "equals", "", ""), bridge._UIA_CONTROL_CACHE)
        stats = bridge.get_uia_cache_stats()
        self.assertEqual(stats["windowInvalidations"], 1)
        self.assertEqual(stats["controlInvalidations"], 1)

        # Synthetic input attribution suppression
        bridge.mark_synthetic_input(250.0)
        self.assertTrue(bridge.is_synthetic_input_active())
        mon.enqueue_event("user_input_detected", window_title="Notepad")
        ev = mon.drain_events(5)[-1]
        self.assertTrue(ev["synthetic"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
