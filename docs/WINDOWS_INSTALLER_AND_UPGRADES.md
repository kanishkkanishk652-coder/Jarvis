# J.A.R.V.I.S. Windows Installer, Upgrades & Rollback Guide (v0.7.3)

## Overview
The Windows desktop app is packaged using **Tauri 2** and **NSIS** (`installMode: "currentUser"`, `compression: "lzma"`). End users install a single `.exe` setup file without needing PowerShell, Rust, Cargo, or Node.js.

## What Is Packaged vs. What Remains Optional
| Component | Status | Notes |
| --- | --- | --- |
| Jarvis desktop app & web UI | Packaged | Built into the Windows executable via Tauri 2 |
| Microsoft Edge WebView2 runtime | Bootstrapped | Official `embedBootstrapper` included; runs only if WebView2 is absent |
| Desktop helper scripts (`jarvis_hands_bridge.py`, `windows_uia_events_validation.py`) | Packaged (read-only) | Installed inside the app's resource directory; never overwrites user data |
| Python 3.10+ runtime | Optional / Release-bundled | If `src-tauri/runtime/python/python.exe` is staged before building, Jarvis bundles and uses it automatically. Otherwise, Jarvis detects system Python and shows plain-language install guidance only if desktop automation is needed |
| User data (`jarvis_skills.db`, `device_vault\`, logs) | Preserved externally | Stored in `%LOCALAPPDATA%\JarvisCommandCenter`, outside the install binary folder |
| Authenticode code signing | Release-owner action | Sign the final `.exe` with `signtool.exe` before public distribution to prevent SmartScreen warnings |

## Versioning & Upgrade Safety
- Both `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json` use version **`0.7.3`** (enforced by validation scripts and `scripts/build_windows_installer.ps1`).
- **`allowDowngrades: false`** prevents older installers from accidentally downgrading a newer installation.
- During install (`NSIS_HOOK_PREINSTALL`), the installer records the previous version in `%LOCALAPPDATA%\JarvisCommandCenter\previous_version.txt`.
- After install (`NSIS_HOOK_POSTINSTALL`), the installer ensures `data\` and `logs\` folders exist **without modifying or overwriting** `jarvis_skills.db` or `device_vault\`, and updates `installed_version.txt`.

## Uninstall Behavior (Data Preservation Default)
- During **upgrades** (`$UpdateMode == 1`), no user data is deleted.
- During **silent uninstalls**, user data is preserved automatically.
- During **interactive uninstalls**, a confirmation prompt asks whether to remove saved skills, encrypted device credentials, and logs — defaulting to **No (Keep Data)** (`MB_DEFBUTTON2`).

## Rollback Strategy
1. Uninstall the newer version using Windows Settings → Apps → Installed apps → J.A.R.V.I.S. and choose **No** when asked to delete user data.
2. Run the previous known-good installer (version recorded in `%LOCALAPPDATA%\JarvisCommandCenter\previous_version.txt`).
3. Verify existing skills (`%LOCALAPPDATA%\JarvisCommandCenter\data\jarvis_skills.db`) and device pairing status inside **System Setup → Desktop Setup & Repair**.
4. If the desktop helper ever stops after repeated crashes, click **Repair & Retry** in the Setup Wizard to reset the crash counter and restart safely.

## Building on Windows 10/11
```powershell
powershell -ExecutionPolicy Bypass -File scripts\build_windows_installer.ps1
```
To run full pre-release validation first:
```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows_stage6_validation.ps1 -RunCargoTests -RunNativeTests -RunStage7Tests
```

## Security Guarantees Preserved
- `app.withGlobalTauri` remains `false`, CSP retains `frame-ancestors 'none'`, and `capabilities/default.json` grants only `core:default`.
- All new diagnostics and worker lifecycle IPC commands enforce ephemeral session HMAC-SHA256 authentication and replay protection.
- Device credentials stay strictly inside Windows DPAPI (`CurrentUser` scope) and are never written to browser `localStorage`, `sessionStorage`, Firestore, or logs.
- Managed Python workers start without a shell (`CREATE_NO_WINDOW`), bind to an owner-only local named pipe, attach to a kill-on-close Windows Job Object, and enforce bounded restart limits (`MAX_WORKER_RESTARTS = 3`).
