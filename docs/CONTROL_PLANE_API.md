# Jarvis Control Plane API (Stage 7.1)

Base path: `/api/jarvis/control-plane`

## Source of Truth & Deployment Durability
- **Authoritative store**: authenticated REST API backed by single-instance SQLite (`data/jarvis_skills.db`, `WAL` mode, `busy_timeout = 5000`).
- **Single-instance constraint**: do NOT horizontally scale this backend across multiple ephemeral containers without migrating task queue and lease locks to shared transactional storage.
- **Firestore status**: `/users/{userId}/devices` and `/users/{userId}/cloudTasks` are **owner-read-only** (`allow create, update, delete: if false`). Because Starter Tier deployments do not supply `firebase-admin` Firestore IAM credentials, trusted server-side mirroring is currently **inactive**. Clients must read authoritative state from this REST API.

## Authentication Layers
1. **Account authentication** (required on every endpoint):
   - `Authorization: Bearer <Firebase ID Token>` (Web, Windows Tauri, future Android), OR
   - an existing verified same-origin server session cookie (`createCookie = false`; unauthenticated requests return `401`).
   - Client-supplied `ownerId`, `uid`, or `userId` fields are ignored.
   - Cross-origin browser requests (`Origin` mismatch) return `403`.
2. **Device-bound authentication** (required on device-originated mutations):
   - Header: `X-Jarvis-Device-Credential: <dc_...>` (preferred; keeps credentials out of URLs/body logs).
   - Fallback body field: `deviceCredential`.
   - Credentials are 32-byte CSPRNG tokens (`dc_<base64url>`), returned **once** at registration/rotation and stored server-side ONLY as SHA-256 hex digests, verified with `crypto.timingSafeEqual`.
   - Never persist raw credentials in SQLite, Firestore, task payloads, or logs. Tauri desktop builds should persist credentials in OS Credential Manager / DPAPI.
   - **Legacy migration**: pre-Stage-7.1 devices without a `credential_hash` fail closed with `401 CREDENTIAL_MIGRATION_REQUIRED` and re-pair cleanly via `POST /devices/:deviceId/rotate-credential`.

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/status` | Account | Reports storage engine (`sqlite_single_instance`), `distributedQueueGuaranteed: false`, `firestoreMirrorActive: false`, `authoritativeSource: 'api'`, and startup restart recovery counts. |
| `POST` | `/devices/register` | Account (+ Device Cred if refreshing existing) | Registers a new device and returns `{ device, deviceCredential, credentialIssued: true }` once. Refreshing an existing active device requires its current valid credential. Rejects cross-owner hijacks and revoked IDs (`403`). |
| `POST` | `/devices/:deviceId/rotate-credential` | Account | Rotates (or migrates a legacy device's) credential, increments `credentialVersion`, immediately invalidates old credential & active leases (returns `invalidatedLeases`), and returns the new `deviceCredential` once. |
| `GET` | `/devices` | Account | Lists up to 50 devices owned by the authenticated account (never returns credential hashes). |
| `POST` | `/devices/:deviceId/presence` | Account + Device Cred | Updates `online`, `appVersion`, and `capabilities` heartbeat. |
| `POST` | `/devices/:deviceId/revoke` | Account | Immediately revokes device, clears `credential_hash`, invalidates active leases, and cancels active/queued tasks targeting or claimed by it. Irreversible for that `deviceId`. |
| `POST` | `/tasks` | Account | Creates a `QUEUED` allow-listed task (no shell/PowerShell/eval, no secrets) with owner-scoped `idempotencyKey`. Server enforces `requiresLocalApproval` for mutating task types. |
| `GET` | `/tasks` | Account | Lists owned tasks (`?targetDeviceId=&state=&limit=`). Automatically sweeps expired tasks. |
| `GET` | `/tasks/:taskId` | Account | Retrieves one owned task. |
| `POST` | `/tasks/:taskId/claim` | Account + Device Cred | Atomically claims a `QUEUED` (or expired-lease) task via SQLite `BEGIN IMMEDIATE`. Returns `{ task, leaseToken, leaseExpiresAtMs }`. Duplicate claims return `409`. |
| `POST` | `/tasks/:taskId/lease` | Account + Device Cred + Lease | Renews an active lease. |
| `POST` | `/tasks/:taskId/ack` | Account + Device Cred + Lease | Acknowledges claim; optional `attachSupervisor: true` forwards into Phase 1C `TaskSupervisor`. |
| `POST` | `/tasks/:taskId/progress` | Account + Device Cred + Lease | Reports progress/approval/terminal state; blocks `RUNNING`/`COMPLETED` until `approved_locally` when required. |
| `POST` | `/tasks/:taskId/cancel` | Account | Cancels task, clears lease, and forwards cancellation to `TaskSupervisor`. |
| `GET` | `/audit` | Account | Bounded redacted audit log (`dc_*`, `lt_*`, tokens, and passwords redacted). |

## Restart Recovery Semantics
On server startup (`ControlPlaneEngine.init()`):
- Past-TTL active/queued tasks transition to `EXPIRED`.
- In-flight **non-idempotent** tasks (`desktop.skill_run`, `desktop.action_batch`, `browser.action`) transition to `FAILED` (never auto-replayed) and mark any attached `TaskSupervisor` task `quarantined`.
- In-flight **idempotent** unexpired tasks (`task.status_ping`, `windows.health_check`, `perception.snapshot`, `desktop.capture_preview`, `browser.navigate`) clear their leases and return to `QUEUED`.
