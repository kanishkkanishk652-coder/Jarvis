# JARVIS Project State

Last updated: 2026-12-28 (Stage 8 Unified AI Intelligence Engine implemented & verified on Linux; live AI provider calls, Windows 10/11 build/execution, and Android client remain pending)

## Architecture Overview
Jarvis uses a single unified backend (`server.ts`, Express + Vite middleware), one React 19 + TypeScript web frontend, one SQLite database (`data/jarvis_skills.db`, WAL mode, `busy_timeout = 5000`), one Phase 1C `TaskSupervisor` (`server-task-supervisor.ts`), and one Firebase project (`gen-lang-client-0680686478`, Firestore DB `ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504`).

| Stage | Status | Notes |
| --- | --- | --- |
| Stages 1–2 (Audit, UIA-first router, cache, compound batch) | Implemented & tested | Headless Linux tests passed |
| Stages 3–3.1 (Learned Skill Fast Path & integration hardening) | Implemented & tested | 4 real user SQLite skills preserved |
| Stage 4 (Browser CDP provider) | Implemented & tested | Reuses authorized Chrome/Chromium session |
| Stage 5 (Unified event-driven perception engine) | Implemented & tested | Attached to `TaskSupervisor` and CDP |
| Stage 6–6.2 (Native Windows Tauri 2 engine, IPC security audit, validation harness) | Source complete; **Windows validation pending** | `rustc`/`cargo`/MinGW/`pwsh` absent in Linux container |
| Stage 7 (Unified multi-device cloud control plane) | Implemented & hardened in 7.1–7.3 | See below |
| Stage 7.1 (Control-plane hardening) | Implemented & tested on Linux | Read-only Firestore rules deployed; device-bound CSPRNG credentials + migration/rotation/revocation; reconnect-safe `CloudTaskReceiver`; restart recovery |
| Stage 7.2 (Windows credential security & native validation prep) | Source complete & Linux checks passed; **Windows validation pending** | Native DPAPI `CurrentUser` vault (`device_vault.rs`) + WinHTTP broker (`control_plane_broker.rs`); raw credentials never enter JS on Tauri Windows; Web stays memory-only |
| Stage 7.3 (Production Windows installer & first-run experience) | Source complete & Linux checks passed; **Windows validation pending** | Version `0.7.3`, NSIS hooks preserving user data, managed Python worker + diagnostics, 7-step `FirstRunWizard`, `build_windows_installer.ps1`, `docs/WINDOWS_INSTALLER_AND_UPGRADES.md` |
| Stage 8 (Unified AI Intelligence Engine) | Implemented & tested on Linux; **live provider / Windows checks pending** | `server-intelligence-engine.ts`, circuit breaker in `server-ai-router.ts`, token budgets + untrusted sanitization in `server-ai-context.ts`, unified chat/stream/voice routing |
| Stage 9 (Unified Android Client Foundation) | Source complete & Linux checks passed; **Android Studio / Gradle / hardware verification pending** | Native Kotlin + Jetpack Compose (`android/`), shared Firebase Auth, Android Keystore `EncryptedSharedPreferences`, Stage 8 SSE chat & voice, Stage 7 Windows task dispatch, 7 HUD screens, Web `CloudDevicesBar` |
| Stage 10+ (Android Hands / OS Automation) | Not started | Intentionally out of scope |

## Stage 9 Unified Android Client Foundation Changes
1. **Native Android App (`android/`)**: Production-oriented Kotlin + Jetpack Compose application preserving the Jarvis Smoked Bronze HUD (`Theme.kt`, `MainActivity.kt`, `JarvisViewModel.kt`, `JarvisApplication.kt`, `gradle.properties`, `app/build.gradle.kts`) with zero npm bloat and zero hardcoded API keys.
2. **Shared Firebase Auth & Firestore (`AuthRepository.kt`, `FirestoreSyncRepository.kt`, `JarvisConfig.kt`)**: Uses Credential Manager + Google Sign-In (`GoogleAuthProvider`) bound to the identical Firebase UID (`gen-lang-client-0680686478`) and Firestore DB (`ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504`), respecting Stage 7.1 immutable `/devices` and `/cloudTasks` rules.
3. **Android Keystore Credential Vault (`DeviceCredentialVault.kt`)**: Stores stable Android `deviceId` and `deviceCredential` strictly in AES-256-GCM `MasterKey` + `EncryptedSharedPreferences` (fail-closed, zero plaintext fallback, zero JS/Firestore/log exposure) plus strict HTTPS server URL validation.
4. **7 Mobile HUD Views + Voice + Notifications (`ui/screens/*`, `AndroidVoiceController.kt`, `JarvisNotificationManager.kt`, `JarvisApiClient.kt`)**: Home Dashboard, Streaming AI Chat (OkHttp SSE + cancellation against `/api/jarvis/chat/stream`), Voice (`SpeechRecognizer` + `TextToSpeech` + `RECORD_AUDIO` rationale + `/api/jarvis/tts` fallback), Task Centre (allow-listed Windows dispatch preserving `requiresLocalApproval`), Devices (register/rotate/revoke), Notifications (Android 13+ `POST_NOTIFICATIONS` + approval/error/offline feed), and Settings.
5. **Backend & Web Companion Enhancements (`server.ts`, `src/components/CloudDevicesBar.tsx`, `DesktopHandsPanel.tsx`, `LeftNavRail.tsx`, `App.tsx`)**: Added `source: 'android'` Stage 8 routing parity in `/api/jarvis/chat` and `/api/jarvis/chat/stream`, added authenticated `GET /api/jarvis/android/overview`, and added Web visibility for registered Web/Windows/Android devices and cross-device cloud tasks.

## Stage 8 Unified AI Intelligence Engine Changes
1. **Single orchestration layer (`server-intelligence-engine.ts`)**: Composes existing `server-ai-router.ts`, `server-ai-context.ts`, `server-control-router.ts`, `server-hands-engine.ts`, `server-capability-registry.ts`, and `server-task-supervisor.ts` with zero duplicate routers, task engines, or databases.
2. **6-way intelligent planning (`classifyExecutionPlan`)**: Classifies requests into `direct_response`, `learned_skill` (read-only match against existing `data/jarvis_skills.db`), `browser_action`, `windows_desktop_action`, `multi_step_task`, or `ai_assisted_task`, preferring deterministic local execution when safe.
3. **Provider resilience & circuit breaker (`server-ai-router.ts`)**: Added per-provider circuit breaker (trips after 3 consecutive transient failures or immediately on auth/permission/payment errors; 60s cooldown transitioning to `half_open`), cost-preference/latency/availability ranking in `selectRankedCandidates`, and secret-redacted `formatStructuredAiError`.
4. **Context orchestration, memory retrieval & untrusted safety (`server-ai-context.ts`)**: Added `sanitizeUntrustedContent` (XML boundary wrapping + injection/secret stripping), reusable `retrieveRelevantMemories`, `validateSafeContextUpdate`, active task & compact capability layers, and strict `maxContextTokens` progressive trimming (tighter 1800-token budget for voice vs 2200 for android vs 3200 for chat/windows).
5. **Supervised capability execution (`executeSupervisedCapability`)**: Wraps `capabilityRegistry.execute` under `taskSupervisor` with server-verified approval enforcement, `AbortSignal` propagation, bounded timeout quarantine, and secret-redacted recovery status.
6. **Chat, streaming & voice parity (`server.ts`, `src/lib/useJarvisLive.ts`)**: Wired `prepareUnifiedTurn` and `buildUnifiedIntelligenceContext` into `/api/jarvis/chat` and `/api/jarvis/chat/stream` (adding pre-delta stream fallback + `GET /api/jarvis/intelligence/status`), added compact capability awareness to `/api/jarvis/live`, and tagged universal voice fetches with `source: 'voice'`.

## Stage 7.3 Installer & First-Run Changes
1. **NSIS installer & non-destructive lifecycle (`src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/nsis/installer-hooks.nsh`)**:
   - Bumped version to `0.7.3` with `allowDowngrades: false`, `installMode: "currentUser"`, `webviewInstallMode: "embedBootstrapper"`, and read-only `bundle.resources` (`jarvis_hands_bridge.py`, `windows_uia_events_validation.py`).
   - Hooks record `previous_version.txt`/`installed_version.txt`, preserve `%LOCALAPPDATA%\JarvisCommandCenter` across upgrades and silent uninstalls, and default interactive uninstall confirmation to **No (Keep Data)**.
2. **Managed worker lifecycle & diagnostics (`src-tauri/src/worker_lifecycle.rs`, `ipc_protocol.rs`, `ipc.rs`, `main.rs`, `src/lib/tauriNativeAdapter.ts`)**:
   - Detects optional release-bundled Python (`runtime\python\python.exe`) first, then system Python on Windows (`CREATE_NO_WINDOW`, no shell).
   - Added HMAC-authenticated `jarvis_desktop_system_diagnostics`, `jarvis_desktop_worker_start`, and `jarvis_desktop_worker_stop` with Job Object orphan protection, bounded restart counter (`MAX_WORKER_RESTARTS = 3`), and explicit `manualRepair` reset.
3. **First-run setup wizard (`src/components/FirstRunWizard.tsx`, `SystemSetupModal.tsx`, `App.tsx`)**:
   - 7 plain-language steps (Welcome, System Check, Sign In, Secure Device, Desktop Engine, Capabilities, Ready).
   - Auto-opens only on first run inside Tauri desktop; Web mode stays unchanged and stores only a non-sensitive boolean completion flag. Re-openable via **System Setup → Run Setup Wizard**.
4. **Build script & docs (`scripts/build_windows_installer.ps1`, `docs/WINDOWS_INSTALLER_AND_UPGRADES.md`, `scripts/windows_stage6_validation.ps1`)**:
   - Added repeatable NSIS build script, upgrade/rollback guide, and automated validation assertions.

## Stage 7.2 Native Credential Security Changes
1. **Windows DPAPI `CurrentUser` vault (`src-tauri/src/device_vault.rs`)**:
   - Uses existing `windows-sys = "0.59"` (`Win32_Security_Cryptography`) — zero new crates.
   - Encrypts with `CryptProtectData` + `CRYPTPROTECT_UI_FORBIDDEN` (`CurrentUser` scope only; `CRYPTPROTECT_LOCAL_MACHINE` is explicitly omitted).
   - Binds ciphertext with per-device SHA-256 optional entropy, stores blobs under `%LOCALAPPDATA%\JarvisCommandCenter\device_vault\<sha256(device_id)>.dpapi` (no path traversal), zeroizes OS buffers via `write_volatile` before `LocalFree`, and fails closed on non-Windows hosts.
2. **Native control-plane request broker (`src-tauri/src/control_plane_broker.rs`)**:
   - Uses Windows native WinHTTP (`Win32_Networking_WinHttp`, Schannel TLS) with zero new crates.
   - Strictly allow-listed operations; validates API base URLs (HTTPS or loopback `http://localhost` / `http://127.0.0.1` only; blocks metadata/link-local IPs and userinfo).
   - `register_device` and `rotate_credential` store `deviceCredential` directly in DPAPI inside Rust and strip it before returning JSON to JS.
   - Device-bound calls load the credential inside Rust and attach `X-Jarvis-Device-Credential`; `revoke_device` and `DEVICE_REVOKED` responses delete the DPAPI blob immediately.
3. **HMAC-authenticated Tauri IPC & JS integration (`src-tauri/src/ipc.rs`, `src-tauri/src/main.rs`, `src/lib/tauriNativeAdapter.ts`, `src/lib/controlPlaneClient.ts`, `src/components/DesktopHandsPanel.tsx`)**:
   - Added `jarvis_desktop_vault_status`, `jarvis_desktop_vault_delete`, and `jarvis_desktop_control_plane_request` (no command ever returns a raw credential to JS).
   - All 3 commands require a valid session-bound HMAC-SHA256 `IpcCallAuth` header and replay protection.
   - `DesktopHandsPanel` routes Tauri native desktop hosts through `createNativeControlPlaneTransport` and fails closed if the native DPAPI vault is unavailable (never falls back to JS memory, `localStorage`, `sessionStorage`, or Firestore). Web mode retains Stage 7.1 memory-only behavior.
4. **Windows validation harness (`scripts/windows_stage6_validation.ps1`)**:
   - Extended to verify Stage 7.2 Cargo features, `CurrentUser` DPAPI config, DPAPI Rust unit test output (`dpapi_roundtrip_rotation_and_delete_on_windows`), optional `-RunStage7Tests`, and explicit `NOT RUN` markers for live checks requiring `jarvis-desktop.exe`.

## Stage 7.1 Hardening Changes
1. **Firestore client-write lockdown (`firestore.rules`, `firebase-blueprint.json`)**: `/users/{userId}/devices/{deviceId}` and `/users/{userId}/cloudTasks/{taskId}` enforce `allow create, update, delete: if false;` while preserving owner-only `get`/`list`. Trusted server-side Firestore mirroring is inactive on Starter Tier (no `firebase-admin` credentials); REST API is authoritative.
2. **Device-bound authentication (`src/types/controlPlane.ts`, `server-control-plane.ts`, `server.ts`, `src/lib/controlPlaneClient.ts`)**: 32-byte CSPRNG credentials (`dc_<base64url>`) stored server-side only as SHA-256 hashes, verified via `crypto.timingSafeEqual`, with rotation, legacy migration, and revocation lease invalidation.
3. **Reconnect-safe task receiver & restart recovery**: `CloudTaskReceiver` wired into `DesktopHandsPanel` + `DesktopExecutionProviderManager` + `TaskSupervisor`. Single-instance SQLite WAL (`busy_timeout = 5000`); `/api/jarvis/control-plane/status` reports `distributedQueueGuaranteed: false` and `firestoreMirrorActive: false`.

## Windows 10/11 Validation Commands (Run on Your Windows Laptop)
```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows_stage6_validation.ps1 -RunCargoTests -RunNativeTests -RunStage7Tests
```
To also build the NSIS installer once Rust/MSVC/WebView2 prerequisites pass:
```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows_stage6_validation.ps1 -RunCargoTests -RunNativeTests -RunStage7Tests -BuildInstaller
```

## Remaining Limitations & Pending Verification
1. **Real Windows 10/11 validation pending**: Rust compilation (`cargo check`/`cargo test`), live DPAPI encrypt/decrypt/rotation/entropy/delete, WinHTTP TLS requests, live revocation blob deletion, Tauri IPC HMAC checks, named-pipe SDDL/SID rejection, Win32 `SendInput`, Job Objects, sleep/resume recovery, and NSIS installer build have NOT been executed on Windows.
2. **Android Gradle build & device testing pending**: Android Studio / Gradle compilation (`assembleDebug`), Android unit/Compose UI tests, emulator runs, Credential Manager Google Sign-In on physical hardware, `SpeechRecognizer` / `TextToSpeech` audio hardware, Android Keystore `EncryptedSharedPreferences` runtime checks, and `POST_NOTIFICATIONS` on Android 13+ were NOT executed in Linux (`java`/`gradle`/`adb`/`sdkmanager` absent).
3. **No live Firestore server-side mirroring**: Starter Tier lacks `firebase-admin` Firestore IAM credentials. Clients must use `/api/jarvis/control-plane/*`.
4. **Single-instance SQLite durability**: Not a distributed queue across multiple backend instances.
5. **Web runtime credential storage**: Browser mode keeps `deviceCredential` strictly in JS memory (re-pairs on refresh). Windows Tauri uses DPAPI; Android uses Keystore `EncryptedSharedPreferences`.
6. **In-memory rate limiting**: `checkHandsRateLimit` is process-local.
