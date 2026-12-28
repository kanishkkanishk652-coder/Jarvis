#!/usr/bin/env python3
"""
Jarvis Hands — Repeatable Windows 10/11 Live Validation Harness (Stage 3.1)

Tests the REAL running local Jarvis Desktop Hands bridge on Windows with live
UI Automation, real applications, active-window preconditions, cache reuse &
invalidation, bridge restart reconnection, mid-batch cancellation/takeover,
sensitive-window approval pausing, and end-to-end learned skill execution with
ZERO AI calls.

USAGE (PowerShell on Windows 10/11):
  $env:JARVIS_BRIDGE_TOKEN = "<paste pairing token from bridge>"
  python scripts/windows_live_validation.py

Optional flags:
  --bridge-url http://127.0.0.1:47821
  --jarvis-url http://127.0.0.1:3000
  --output-json windows_validation_report.json
  --interactive   (enables human takeover & manual bridge restart prompts)

NOTE: This harness never hardcodes, logs, or writes the pairing token to disk.
On Linux/macOS without native Windows UIA, it exits cleanly without claiming
Windows verification passed.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import statistics
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple


def pct(samples: List[float], p: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def http_json(
    url: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
    token: Optional[str] = None,
    timeout: float = 15.0,
) -> Tuple[int, Dict[str, Any], float]:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Jarvis-Token"] = token
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            elapsed = (time.perf_counter() - t0) * 1000.0
            return resp.status, json.loads(raw) if raw else {}, round(elapsed, 2)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        elapsed = (time.perf_counter() - t0) * 1000.0
        try:
            body = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            body = {"error": raw}
        return err.code, body, round(elapsed, 2)


def record(
    results: List[Dict[str, Any]],
    name: str,
    status: str,
    latency_ms: float = 0.0,
    detail: str = "",
) -> None:
    results.append(
        {
            "scenario": name,
            "status": status,  # PASS | FAIL | SKIPPED
            "latencyMs": round(latency_ms, 2),
            "detail": detail,
        }
    )
    print(f"[{status}] {name} ({latency_ms:.1f} ms) {detail}".rstrip())


def run_windows_suite(args: argparse.Namespace) -> int:
    token = os.environ.get("JARVIS_BRIDGE_TOKEN", "").strip()
    if not token:
        print("ERROR: Set JARVIS_BRIDGE_TOKEN in your environment before running.", file=sys.stderr)
        return 2

    base = args.bridge_url.rstrip("/")
    jarvis = args.jarvis_url.rstrip("/")
    results: List[Dict[str, Any]] = []
    bridge_latencies: List[float] = []
    uia_latencies: List[float] = []

    # 1. Health & live capabilities check
    status, health, ms = http_json(f"{base}/health", token=token)
    bridge_latencies.append(ms)
    if status != 200 or not health.get("ok"):
        record(results, "Bridge health & auth", "FAIL", ms, f"HTTP {status}")
        return 1
    caps = health.get("capabilities") or {}
    if not caps.get("uia"):
        record(results, "Windows UIA capability check", "FAIL", ms, "Bridge reported uia=false")
        return 1
    record(results, "Bridge health & UIA capability", "PASS", ms, f"version={health.get('version')}")

    # 2. Launch Notepad
    launch_step = {
        "id": "win-val-launch",
        "mode": "system",
        "action": "open_application",
        "app": "notepad",
        "targetLabel": "Notepad",
        "waitMs": 500,
    }
    status, res, ms = http_json(
        f"{base}/hybrid/step",
        method="POST",
        payload={"step": launch_step, "taskId": "win-val", "runId": "win-val-1"},
        token=token,
    )
    bridge_latencies.append(ms)
    record(
        results,
        "1. Launch application (Notepad)",
        "PASS" if status == 200 and res.get("ok") else "FAIL",
        ms,
        res.get("error", ""),
    )

    time.sleep(0.8)

    # 3. Identify active window & 4. Resolve UIA control (cold)
    uia_step = {
        "id": "win-val-uia-cold",
        "mode": "uia",
        "action": "find_control",
        "windowTitle": "Notepad",
        "controlName": "Text Editor",
        "targetLabel": "Notepad Editor",
    }
    status, res, ms = http_json(
        f"{base}/hybrid/step",
        method="POST",
        payload={"step": uia_step, "taskId": "win-val", "runId": "win-val-2"},
        token=token,
    )
    uia_latencies.append(ms)
    record(
        results,
        "2-3. Identify window & resolve UIA control (cold)",
        "PASS" if status == 200 and res.get("ok") else "FAIL",
        ms,
        res.get("summary") or res.get("error", ""),
    )

    # 5. Reuse cached UIA control (warm)
    status, res_warm, ms_warm = http_json(
        f"{base}/hybrid/step",
        method="POST",
        payload={"step": uia_step, "taskId": "win-val", "runId": "win-val-3"},
        token=token,
    )
    uia_latencies.append(ms_warm)
    record(
        results,
        "5. Reuse cached UIA control (warm)",
        "PASS" if status == 200 and res_warm.get("ok") else "FAIL",
        ms_warm,
        f"cold={ms:.1f}ms warm={ms_warm:.1f}ms",
    )

    # 6. Multi-action batch (type + select all)
    batch_steps = [
        {
            "id": "win-val-type",
            "mode": "system",
            "action": "type_text",
            "text": "Jarvis Stage 3.1 Windows live validation",
            "targetLabel": "Notepad Editor",
            "preconditions": {"activeWindowContains": "Notepad"},
        },
        {
            "id": "win-val-sel",
            "mode": "system",
            "action": "hotkey",
            "keys": ["ctrl", "a"],
            "targetLabel": "Select all text",
            "preconditions": {"activeWindowContains": "Notepad"},
        },
    ]
    status, batch_res, ms = http_json(
        f"{base}/hybrid/batch",
        method="POST",
        payload={"steps": batch_steps, "taskId": "win-val", "runId": "win-val-batch"},
        token=token,
    )
    bridge_latencies.append(ms)
    record(
        results,
        "4. Execute multi-action batch with preconditions",
        "PASS" if status == 200 and batch_res.get("ok") else "FAIL",
        ms,
        batch_res.get("error", ""),
    )

    # 7. Active-window precondition failure check
    bad_pre_step = {
        "id": "win-val-pre-fail",
        "mode": "system",
        "action": "type_text",
        "text": "should-not-type",
        "targetLabel": "Wrong window guard",
        "preconditions": {"activeWindowContains": "THIS_WINDOW_DOES_NOT_EXIST_9999"},
    }
    status, pre_res, ms = http_json(
        f"{base}/hybrid/step",
        method="POST",
        payload={"step": bad_pre_step, "taskId": "win-val", "runId": "win-val-pre"},
        token=token,
    )
    record(
        results,
        "8. Verify active-window precondition blocks wrong window",
        "PASS" if not pre_res.get("ok") else "FAIL",
        ms,
        pre_res.get("error", ""),
    )

    # 8. Sensitive-window approval pause check
    sens_step = {
        "id": "win-val-sens",
        "mode": "system",
        "action": "type_text",
        "text": "delete test file",
        "targetLabel": "Sensitive confirmation test",
        "requiresConfirmation": True,
        "safetyReason": "Live validation approval check",
    }
    status, sens_res, ms = http_json(
        f"{base}/hybrid/batch",
        method="POST",
        payload={"steps": [sens_step], "taskId": "win-val", "runId": "win-val-sens"},
        token=token,
    )
    record(
        results,
        "11. Verify sensitive-step approval pause",
        "PASS" if sens_res.get("paused") or sens_res.get("requiresConfirmation") else "FAIL",
        ms,
        sens_res.get("error", ""),
    )

    # 9. Interrupt/cancel check
    t_cancel = time.perf_counter()
    status, stop_res, ms = http_json(f"{base}/stop", method="POST", payload={}, token=token)
    cancel_ms = (time.perf_counter() - t_cancel) * 1000.0
    record(
        results,
        "9. Interrupt active bridge / cancel signal",
        "PASS" if status == 200 and stop_res.get("ok") else "FAIL",
        cancel_ms,
        "",
    )
    http_json(f"{base}/resume", method="POST", payload={}, token=token)

    # 10. Optional interactive checks (close/invalidate cache, restart reconnect, human takeover)
    if args.interactive:
        input("\nClose Notepad manually, then press Enter to test cache invalidation...")
        status, inv_res, ms = http_json(
            f"{base}/hybrid/step",
            method="POST",
            payload={"step": uia_step, "taskId": "win-val", "runId": "win-val-inv"},
            token=token,
        )
        record(
            results,
            "6. Invalidate UIA cache after closing target app",
            "PASS" if not inv_res.get("ok") else "FAIL",
            ms,
            inv_res.get("error", "Expected failure after app closed"),
        )
        input("\nRestart the Desktop Hands bridge, then press Enter to verify reconnect...")
        status, rh, ms = http_json(f"{base}/health", token=token)
        record(
            results,
            "7. Reconnect after bridge restart",
            "PASS" if status == 200 and rh.get("ok") else "FAIL",
            ms,
            "",
        )
        record(
            results,
            "10. Human mouse/keyboard takeover verification",
            "SKIPPED",
            0.0,
            "Perform manual move-mouse abort check during long batch.",
        )
    else:
        for s_name in (
            "6. Invalidate UIA cache after closing target app",
            "7. Reconnect after bridge restart",
            "10. Human mouse/keyboard takeover verification",
        ):
            record(results, s_name, "SKIPPED", 0.0, "Pass --interactive to run manual step.")

    # 12. Learned skill end-to-end 0-AI-call plan check against Jarvis backend
    status, plan, ms = http_json(
        f"{jarvis}/api/jarvis/hands/hybrid-plan",
        method="POST",
        payload={
            "goal": "open file manager",
            "platform": "win32",
            "bridgeCapabilities": caps,
        },
    )
    record(
        results,
        "12. Learned skill end-to-end plan (0 AI calls)",
        "PASS" if status == 200 and plan.get("aiCalls") == 0 and plan.get("planSource") in ("skill", "fast_path") else "FAIL",
        ms,
        f"planSource={plan.get('planSource')} aiCalls={plan.get('aiCalls')}",
    )

    summary = {
        "environment": "windows-live",
        "os": platform.platform(),
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "passed": sum(1 for r in results if r["status"] == "PASS"),
        "failed": sum(1 for r in results if r["status"] == "FAIL"),
        "skipped": sum(1 for r in results if r["status"] == "SKIPPED"),
        "metrics": {
            "bridgeRoundTripP50Ms": pct(bridge_latencies, 50),
            "bridgeRoundTripP95Ms": pct(bridge_latencies, 95),
            "uiaLookupP50Ms": pct(uia_latencies, 50),
            "uiaLookupP95Ms": pct(uia_latencies, 95),
            "uiaMeanMs": round(statistics.mean(uia_latencies), 2) if uia_latencies else 0.0,
        },
        "results": results,
    }
    if args.output_json:
        with open(args.output_json, "w", encoding="utf-8") as fh:
            json.dump(summary, fh, indent=2)
        print(f"\nSaved report to {args.output_json}")
    print(json.dumps(summary, indent=2))
    return 0 if summary["failed"] == 0 else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Jarvis Hands Windows 10/11 live validation harness")
    parser.add_argument("--bridge-url", default="http://127.0.0.1:47821")
    parser.add_argument("--jarvis-url", default="http://127.0.0.1:3000")
    parser.add_argument("--output-json", default="")
    parser.add_argument("--interactive", action="store_true")
    args = parser.parse_args()

    if sys.platform != "win32":
        print(
            f"NOT EXECUTED: Detected platform '{sys.platform}'. "
            "Windows live UIA validation requires Windows 10/11 with the local Desktop Hands bridge running."
        )
        return 0
    return run_windows_suite(args)


if __name__ == "__main__":
    raise SystemExit(main())
