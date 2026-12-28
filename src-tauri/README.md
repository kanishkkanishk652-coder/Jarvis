# J.A.R.V.I.S. Desktop App (Tauri 2 — Stage 6.1 Native Windows Execution Layer)

Dual-mode desktop packaging reusing the exact same React 19 + TypeScript + Vite frontend (`../dist`).
Web Mode (`npm run dev` / `npm run build` + `server.ts` + HTTP/WS Python bridge) and Windows Desktop Mode (Tauri 2 + Rust host + optional Python UIA worker) remain permanently supported in one shared codebase.

## Architecture Modules (`src-tauri/src/`)
- `ipc_protocol.rs` — Versioned IPC envelope (`v1`), local named-pipe validator (`\\.\pipe\jarvis-hands-<id>`), `1 MiB` frame limit, owner-only + SYSTEM SDDL (`D:P(A;;GA;;;OW)(A;;GA;;;SY)`), `CreateNamedPipeW` owner-only creator (`FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, non-inheritable handle), real `GetNamedPipeClientProcessId` + `EqualSid` peer User SID verification, ephemeral `IpcSessionAuth` with volatile secret zeroization, bounded `ReplayGuard` (60 s window, 5 s future skew, 1,024-entry cache), constant-time HMAC-SHA256 verification, strict `ALLOWED_BATCH_ACTIONS` allow-list, normalized blocked-hotkey checks, sensitive-window masking, and Stage 5 `NativePerceptionEvent` schema.
- `win_native.rs` — `#[cfg(windows)]` Win32 `GetForegroundWindow` / `GetWindowTextW` / `GetWindowThreadProcessId`, multi-monitor `MOUSEEVENTF_VIRTUALDESK` `SendInput` coordinate normalization tagged with `dwExtraInfo = JARVIS_SYNTHETIC_MAGIC` (`0x4A415256`), fail-closed foreground window verification, mid-double-click atomic cancellation, and honest non-Windows errors.
- `worker_lifecycle.rs` — Optional local Python worker supervisor (`--named-pipe`), bounded restart limits (`MAX_WORKER_RESTARTS = 3`) with exponential backoff, heartbeat age/staleness monitoring, sleep/resume drift detection (`15_000 ms`), Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object orphan prevention, and scoped shutdown on window destroy (never terminates user browsers or unrelated apps).
- `ipc.rs` — Allow-listed Tauri 2 IPC handlers (`session_init`, `session_reset`, `health`, `execute`, `cancel`, `pause`, `resume`, `window_info`, `perception_events`, `worker_status`, `offline_capabilities`). Fail-closed `ready: false, authorized: false` until Windows named-pipe worker attachment succeeds.
- `main.rs` — Registers all core + Stage 6.1 commands, zeroizes IPC session secrets, and shuts down the owned worker cleanly on window destroy.

## Web Mode vs. Windows Desktop Mode
| Capability | Web Mode | Windows Desktop Mode |
|---|---|---|
| Frontend | React 19 + Vite (`dist/`) | Exact same React 19 + Vite (`dist/`) |
| Execution provider | `WebBridgeProvider` (HTTP/WS `127.0.0.1:47821`) | `NativeDesktopProvider` (Tauri 2 IPC + Rust host) |
| Browser automation | Stage 4 Browser CDP (`127.0.0.1:9222`) | Stage 4 Browser CDP (`127.0.0.1:9222`) |
| Python UIA fallback | Active HTTP/WS bridge | Retained optional worker (`--named-pipe`) |
| Skill registry | Local SQLite (`data/jarvis_skills.db`) | Local SQLite (`data/jarvis_skills.db`) |
| Cloud services | Cloud AI, Firestore sync, OAuth | Cloud AI, Firestore sync, OAuth |

## IPC Security Overview
1. **Session establishment**: When the native host reports `sessionRequired: true`, `tauriNativeAdapter.ts` invokes `jarvis_desktop_session_init` once per connection. Rust generates an OS-CSPRNG 256-bit key (`getrandom`) and `sessionId` with a 1-hour TTL. The key stays strictly in JS memory (never `localStorage`, never `sessionStorage`, never logged).
2. **Signed calls**: Every `execute`, `cancel`, `pause`, and `resume` request carries `{ version, sessionId, requestId, timestampMs, authMac }` signed with HMAC-SHA256 over `version|sessionId|requestId|command|timestampMs|payloadCanonical`.
3. **Replay & tamper defense**: Rust verifies constant-time HMAC-SHA256 (`mac.verify_slice`), timestamp freshness (`60 s` past / `5 s` future), and unique `requestId` in a bounded cache.
4. **Disconnect cleanup & trust boundary**: Calling `disconnect()` invokes `jarvis_desktop_session_reset`, zeroizing Rust's secret buffer with `write_volatile` and clearing the replay cache. Frontend `health()` checks also drop any stale local session key if Rust reports `sessionEstablished: false`. Note that `Uint8Array.fill(0)` in JavaScript is **best-effort only** — JS/WebView2 cannot guarantee erasure of immutable string copies or GC heap pages, so the primary security boundary is Tauri's isolated single-window WebView (`withGlobalTauri: false`, `frame-ancestors 'none'`, `core:default` only) paired with Rust's volatile zeroization, 1-hour TTL, and replay protection.
5. **Least privilege**: `capabilities/default.json` grants only `core:default` to `main`. Zero `tauri-plugin-shell`, zero `tauri-plugin-fs`, `withGlobalTauri: false`, `frame-ancestors 'none'`.

## Windows 10/11 Prerequisites
- Windows 10 (build 10240+) or Windows 11 x64
- **Rust** (`rustup`, target `x86_64-pc-windows-msvc`)
- **Visual Studio Build Tools** with *Desktop development with C++* (MSVC `cl.exe`)
- **Microsoft Edge WebView2 Runtime** (Evergreen)
- **Node.js 20+** and npm (for Vite build & `@tauri-apps/cli@2`)
- **Python 3.10+** (for optional UIA fallback worker)

## Development Setup
```powershell
npm install
npm run dev
# In another terminal, launch Tauri dev window on Windows:
npx @tauri-apps/cli@2 dev
```

## Native Build & Installer Instructions
1. Generate native Windows icons (creates `src-tauri/icons/icon.ico`):
   ```powershell
   npx @tauri-apps/cli@2 icon public/pwa-512x512.png
   ```
2. Validate prerequisites, compile Rust, run unit tests, and build the current-user NSIS installer:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/windows_stage6_validation.ps1 -RunCargoTests -RunNativeTests -BuildInstaller
   ```
3. Outputs:
   - Installer: `src-tauri/target/release/bundle/nsis/`
   - Validation logs & JSON/text reports: `artifacts/stage6-validation/`

## Troubleshooting
- **`cl.exe` / linker not found**: Re-open a *Developer PowerShell for VS* or install *Desktop development with C++* in Visual Studio Installer.
- **WebView2 missing**: Install the Evergreen WebView2 Bootstrapper from Microsoft (NSIS also embeds the bootstrapper via `embedBootstrapper`).
- **`tauri build` icon error**: Run `npx @tauri-apps/cli@2 icon public/pwa-512x512.png` first.
- **Native host shows `ready: false`**: Expected until the Windows-side authenticated Python worker attaches over `\\.\pipe\jarvis-hands-<id>` and passes SID verification. Web Bridge mode stays usable immediately.
- **Cross-account pipe ACL verification**: Test connecting to the pipe from a secondary local Windows account; access must be denied by `WINDOWS_PIPE_SDDL_OWNER_ONLY` (`D:P(A;;GA;;;OW)(A;;GA;;;SY)`).
