#!/usr/bin/env python3
"""
Stage 5: Windows 10/11 COM / UIA Live Event Validation Harness (Opt-in).

On non-Windows hosts (such as headless Linux containers), this script exits
cleanly with status NOT EXECUTED so automated CI never fabricates live
Windows COM/UIA results.

Usage on Windows 10/11:
  python scripts/windows_uia_events_validation.py --live
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Stage 5 Windows UIA live event validator")
    parser.add_argument("--live", action="store_true", help="Run live COM/UIA validation on Windows 10/11")
    parser.add_argument("--duration-sec", type=float, default=5.0, help="Observation window in seconds")
    args = parser.parse_args()

    if sys.platform != "win32":
        print(json.dumps({
            "status": "NOT EXECUTED",
            "reason": f"Host platform is {sys.platform}; live Windows COM/UIA event validation requires Windows 10/11.",
            "windowsPlatform": False,
        }, indent=2))
        return 0

    if not args.live:
        print(json.dumps({
            "status": "NOT EXECUTED",
            "reason": "Pass --live on Windows 10/11 to register real UIA COM event handlers.",
            "windowsPlatform": True,
        }, indent=2))
        return 0

    import jarvis_hands_bridge as bridge  # type: ignore[import-not-found]

    mon = bridge.UiaEventMonitor(max_queue_size=256)
    t0 = time.monotonic()
    stats = mon.start([
        "focus_changed",
        "window_opened",
        "window_closed",
        "structure_changed",
    ])
    reg_ms = round((time.monotonic() - t0) * 1000.0, 3)

    deadline = time.monotonic() + max(1.0, float(args.duration_sec))
    observed = 0
    while time.monotonic() < deadline:
        batch = mon.drain_events(50)
        observed += len(batch)
        time.sleep(0.1)

    final_stats = mon.get_stats()
    mon.stop()
    print(json.dumps({
        "status": "EXECUTED" if final_stats.get("available") else "FAILED_COM_INIT",
        "windowsPlatform": True,
        "registrationMs": reg_ms,
        "observedEvents": observed,
        "startStats": stats,
        "finalStats": final_stats,
    }, indent=2))
    return 0 if final_stats.get("available") else 1


if __name__ == "__main__":
    raise SystemExit(main())
