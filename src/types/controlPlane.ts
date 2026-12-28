/**
 * Jarvis Stage 7 — Shared Multi-Device Control Plane Contracts
 *
 * Client-neutral TypeScript contracts consumed identically by:
 * - Web client (React 19 + Vite)
 * - Windows Tauri 2 desktop client (adapter + native IPC)
 * - Future Android client (Kotlin/REST/Firestore contract mirror)
 *
 * Security invariants:
 * - No shell, PowerShell, CMD, eval, or arbitrary command execution task types.
 * - Never store secrets, tokens, passwords, or private keys in task payloads or audit logs.
 * - Cloud authorization NEVER bypasses local Windows approval checks.
 */

export const CONTROL_PLANE_SCHEMA_VERSION = 1;

export type DeviceType = 'web' | 'windows' | 'android';

export const DEVICE_TYPES: readonly DeviceType[] = ['web', 'windows', 'android'] as const;

export type DeviceStatus = 'active' | 'revoked';

export const DEVICE_STATUSES: readonly DeviceStatus[] = ['active', 'revoked'] as const;

export type DeviceCapability =
  | 'ui.control'
  | 'desktop.uia'
  | 'desktop.input'
  | 'desktop.screen_preview'
  | 'desktop.skill_fast_path'
  | 'desktop.native_ipc'
  | 'browser.cdp'
  | 'perception.stream'
  | 'task.approval_local'
  | 'task.requester'
  | 'notifications.push'
  | 'voice.capture';

export const ALLOWED_DEVICE_CAPABILITIES: readonly DeviceCapability[] = [
  'ui.control',
  'desktop.uia',
  'desktop.input',
  'desktop.screen_preview',
  'desktop.skill_fast_path',
  'desktop.native_ipc',
  'browser.cdp',
  'perception.stream',
  'task.approval_local',
  'task.requester',
  'notifications.push',
  'voice.capture',
] as const;

export type CloudTaskState =
  | 'QUEUED'
  | 'CLAIMED'
  | 'RUNNING'
  | 'WAITING_FOR_APPROVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED';

export const CLOUD_TASK_STATES: readonly CloudTaskState[] = [
  'QUEUED',
  'CLAIMED',
  'RUNNING',
  'WAITING_FOR_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
] as const;

export const TERMINAL_CLOUD_TASK_STATES: ReadonlySet<CloudTaskState> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

export const ACTIVE_CLOUD_TASK_STATES: ReadonlySet<CloudTaskState> = new Set([
  'QUEUED',
  'CLAIMED',
  'RUNNING',
  'WAITING_FOR_APPROVAL',
]);

/**
 * Strictly allow-listed remote task types.
 * Arbitrary shell/cmd/powershell/eval/script execution is intentionally excluded.
 */
export type CloudTaskType =
  | 'desktop.skill_run'
  | 'desktop.action_batch'
  | 'desktop.capture_preview'
  | 'browser.navigate'
  | 'browser.action'
  | 'perception.snapshot'
  | 'task.status_ping'
  | 'windows.health_check';

export const ALLOWED_CLOUD_TASK_TYPES: readonly CloudTaskType[] = [
  'desktop.skill_run',
  'desktop.action_batch',
  'desktop.capture_preview',
  'browser.navigate',
  'browser.action',
  'perception.snapshot',
  'task.status_ping',
  'windows.health_check',
] as const;

export const ALLOWED_CLOUD_TASK_TYPE_SET: ReadonlySet<string> = new Set(ALLOWED_CLOUD_TASK_TYPES);

/** Task types that can mutate desktop/browser UI and require local approval verification. */
export const LOCAL_APPROVAL_TASK_TYPES: ReadonlySet<CloudTaskType> = new Set([
  'desktop.skill_run',
  'desktop.action_batch',
  'browser.action',
]);

export type CloudTaskApprovalState =
  | 'not_required'
  | 'pending_local_approval'
  | 'approved_locally'
  | 'denied_locally';

export const CLOUD_TASK_APPROVAL_STATES: readonly CloudTaskApprovalState[] = [
  'not_required',
  'pending_local_approval',
  'approved_locally',
  'denied_locally',
] as const;

export type CloudTaskErrorCode =
  | 'NONE'
  | 'INVALID_PAYLOAD'
  | 'SECRET_REJECTED'
  | 'DISALLOWED_TASK_TYPE'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_REVOKED'
  | 'DEVICE_OFFLINE'
  | 'DEVICE_CREDENTIAL_REQUIRED'
  | 'DEVICE_CREDENTIAL_INVALID'
  | 'CREDENTIAL_MIGRATION_REQUIRED'
  | 'CREDENTIAL_ALREADY_PROVISIONED'
  | 'CAPABILITY_MISSING'
  | 'LEASE_INVALID'
  | 'LEASE_EXPIRED'
  | 'TASK_EXPIRED'
  | 'TASK_CANCELLED'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_DENIED'
  | 'EXECUTION_FAILED'
  | 'SUPERVISOR_ERROR'
  | 'CANCEL_PENDING_ACK'
  | 'INTERNAL_ERROR';

export interface RegisteredDeviceRecord {
  deviceId: string;
  ownerId: string;
  deviceType: DeviceType;
  displayName: string;
  appVersion: string;
  capabilities: DeviceCapability[];
  status: DeviceStatus;
  online: boolean;
  credentialProvisioned: boolean;
  credentialVersion: number;
  credentialIssuedAtMs?: number;
  credentialRotatedAtMs?: number;
  credentialRevokedAtMs?: number;
  lastSeenAtMs: number;
  registeredAtMs: number;
  updatedAtMs: number;
  revokedAtMs?: number;
  revokedReason?: string;
}

export interface DeviceRegistrationResult {
  device: RegisteredDeviceRecord;
  /** Secret opaque per-device credential returned ONCE at initial registration. Never stored raw server-side. */
  deviceCredential?: string;
  credentialIssued: boolean;
}

export interface RotateDeviceCredentialResult {
  device: RegisteredDeviceRecord;
  /** Newly issued per-device credential returned ONCE. Previous credential and active leases are immediately invalidated. */
  deviceCredential: string;
  invalidatedLeases: number;
  migrated: boolean;
}

export interface ControlPlaneDeploymentStatus {
  storageEngine: 'sqlite_single_instance';
  distributedQueueGuaranteed: false;
  firestoreMirrorActive: false;
  authoritativeSource: 'api';
  singleInstanceConstraint: string;
  restartRecovery: {
    recoveredAtMs: number;
    interruptedNonIdempotentFailed: number;
    idempotentRequeued: number;
    expiredOnStartup: number;
  };
}

export interface CloudTaskRecord {
  taskId: string;
  ownerId: string;
  createdByDeviceId: string;
  targetDeviceId: string;
  claimedByDeviceId?: string;
  taskType: CloudTaskType;
  state: CloudTaskState;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  requiresLocalApproval: boolean;
  approvalState: CloudTaskApprovalState;
  approvalPrompt?: string;
  progressPct: number;
  stage: string;
  resultSummary?: string;
  errorCode?: CloudTaskErrorCode;
  errorMessage?: string;
  /** Phase 1C TaskSupervisor task ID when forwarded to the local supervisor. */
  supervisorTaskId?: string;
  /** Opaque lease expiry epoch ms while CLAIMED/RUNNING/WAITING_FOR_APPROVAL. */
  leaseExpiresAtMs?: number;
  attemptCount: number;
  maxAttempts: number;
  createdAtMs: number;
  updatedAtMs: number;
  claimedAtMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
  cancelledAtMs?: number;
  cancelRequestedByDeviceId?: string;
  cancelReason?: string;
  expiresAtMs: number;
}

export interface CloudTaskClaimResult {
  task: CloudTaskRecord;
  /** Secret opaque lease token returned ONLY to the claiming device. Never persisted in plaintext logs. */
  leaseToken: string;
  leaseExpiresAtMs: number;
}

export interface ControlPlaneAuditRecord {
  auditId: string;
  ownerId: string;
  actorDeviceId?: string;
  action:
    | 'device.register'
    | 'device.presence'
    | 'device.credential_rotate'
    | 'device.credential_migrate'
    | 'device.revoke'
    | 'task.create'
    | 'task.claim'
    | 'task.lease_renew'
    | 'task.ack'
    | 'task.progress'
    | 'task.complete'
    | 'task.fail'
    | 'task.cancel'
    | 'task.expire'
    | 'task.restart_recovery'
    | 'task.approval_state'
    | 'task.supervisor_attach'
    | 'security.denied';
  targetType: 'device' | 'task' | 'system';
  targetId: string;
  outcome: 'ok' | 'denied' | 'error';
  detail?: string;
  createdAtMs: number;
}

// ---------------------------------------------------------------------------
// API request envelopes (client-neutral; ownerId is NEVER accepted from body)
// ---------------------------------------------------------------------------

export interface RegisterDeviceRequest {
  deviceId: string;
  deviceType: DeviceType;
  displayName: string;
  appVersion: string;
  capabilities: DeviceCapability[];
  /** Required when refreshing an already-provisioned active device. */
  deviceCredential?: string;
}

export interface UpdatePresenceRequest {
  online?: boolean;
  appVersion?: string;
  capabilities?: DeviceCapability[];
  deviceCredential?: string;
}

export interface RevokeDeviceRequest {
  reason?: string;
}

export interface CreateCloudTaskRequest {
  createdByDeviceId?: string;
  targetDeviceId: string;
  taskType: CloudTaskType;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  ttlMs?: number;
  requiresLocalApproval?: boolean;
  approvalPrompt?: string;
}

export interface ClaimCloudTaskRequest {
  deviceId: string;
  deviceCredential?: string;
  leaseDurationMs?: number;
}

export interface RenewLeaseRequest {
  deviceId: string;
  deviceCredential?: string;
  leaseToken: string;
  leaseDurationMs?: number;
}

export interface AckCloudTaskRequest {
  deviceId: string;
  deviceCredential?: string;
  leaseToken: string;
  supervisorTaskId?: string;
  stage?: string;
}

export interface UpdateCloudTaskProgressRequest {
  deviceId: string;
  deviceCredential?: string;
  leaseToken: string;
  state?: 'RUNNING' | 'WAITING_FOR_APPROVAL' | 'COMPLETED' | 'FAILED';
  progressPct?: number;
  stage?: string;
  approvalState?: CloudTaskApprovalState;
  approvalPrompt?: string;
  resultSummary?: string;
  errorCode?: CloudTaskErrorCode;
  errorMessage?: string;
  supervisorTaskId?: string;
}

export interface CancelCloudTaskRequest {
  deviceId?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Firestore real-time mirror document shapes (camelCase, bounded, no secrets)
// ---------------------------------------------------------------------------

export interface FirestoreDeviceDoc {
  ownerId: string;
  deviceType: DeviceType;
  displayName: string;
  appVersion: string;
  capabilities: DeviceCapability[];
  status: DeviceStatus;
  online: boolean;
  lastSeenAt: unknown; // Firestore Timestamp / serverTimestamp()
  revokedAt?: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface FirestoreCloudTaskDoc {
  ownerId: string;
  createdByDeviceId: string;
  targetDeviceId: string;
  claimedByDeviceId?: string;
  taskType: CloudTaskType;
  state: CloudTaskState;
  requiresLocalApproval: boolean;
  approvalState: CloudTaskApprovalState;
  progressPct: number;
  stage: string;
  resultSummary?: string;
  errorCode?: CloudTaskErrorCode;
  errorMessage?: string;
  idempotencyKey?: string;
  supervisorTaskId?: string;
  leaseExpiresAt?: unknown;
  expiresAt: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}

// ---------------------------------------------------------------------------
// Shared validation & secret rejection helpers (safe for Web/Node/Tauri/tests)
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[a-zA-Z0-9_\-]{1,128}$/;

export function isValidControlId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

const SECRET_KEY_PATTERN =
  /(password|passcode|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|authorization|cookie|lease[_-]?token|device[_-]?credential|session[_-]?key|cvv|credit[_-]?card|pin[_-]?code|otp|ssn)/i;

const SECRET_VALUE_PATTERN =
  /(AIza[0-9A-Za-z_\-]{20,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|dc_[A-Za-z0-9\-_]{24,}|lt_[A-Za-z0-9\-_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9\-._~+/]+=*)/;

const FORBIDDEN_COMMAND_VALUE_PATTERN =
  /\b(powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|rm\s+-rf|curl\s+.*\|\s*(?:sh|bash)|iex\s*\(|invoke-expression)\b/i;

export interface PayloadValidationResult {
  ok: boolean;
  errorCode?: CloudTaskErrorCode;
  error?: string;
  sanitized?: Record<string, unknown>;
}

const ALLOWED_DEVICE_CAPABILITY_SET: ReadonlySet<string> = new Set(ALLOWED_DEVICE_CAPABILITIES);

export function sanitizeCapabilities(input: unknown): DeviceCapability[] | null {
  if (!Array.isArray(input) || input.length > 32) return null;
  const out: DeviceCapability[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string' || !ALLOWED_DEVICE_CAPABILITY_SET.has(item)) {
      return null;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item as DeviceCapability);
    }
  }
  return out;
}

function scanObjectForSecretsAndShell(
  value: unknown,
  depth: number
): { ok: boolean; errorCode?: CloudTaskErrorCode; error?: string } {
  if (depth > 5) {
    return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload nesting exceeds maximum depth (5).' };
  }
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload contains non-finite number.' };
    }
    return { ok: true };
  }
  if (typeof value === 'string') {
    if (value.length > 4000) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload string exceeds 4000 characters.' };
    }
    if (SECRET_VALUE_PATTERN.test(value)) {
      return { ok: false, errorCode: 'SECRET_REJECTED', error: 'Payload appears to contain a secret or credential.' };
    }
    if (FORBIDDEN_COMMAND_VALUE_PATTERN.test(value)) {
      return { ok: false, errorCode: 'DISALLOWED_TASK_TYPE', error: 'Arbitrary shell or PowerShell execution is forbidden.' };
    }
    return { ok: true };
  }
  if (Array.isArray(value)) {
    if (value.length > 40) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload array exceeds 40 entries.' };
    }
    for (const item of value) {
      const check = scanObjectForSecretsAndShell(item, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 32) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload object exceeds 32 keys.' };
    }
    for (const [k, v] of entries) {
      if (SECRET_KEY_PATTERN.test(k)) {
        return { ok: false, errorCode: 'SECRET_REJECTED', error: `Sensitive key "${k}" is not allowed in cloud task payloads.` };
      }
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Forbidden prototype key in payload.' };
      }
      const check = scanObjectForSecretsAndShell(v, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Unsupported value type in payload.' };
}

export function validateCloudTaskPayload(
  taskType: CloudTaskType,
  rawPayload: unknown
): PayloadValidationResult {
  if (!ALLOWED_CLOUD_TASK_TYPE_SET.has(taskType)) {
    return {
      ok: false,
      errorCode: 'DISALLOWED_TASK_TYPE',
      error: `Task type "${String(taskType)}" is not allow-listed.`,
    };
  }
  if (rawPayload === null || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload must be a JSON object.' };
  }
  const obj = rawPayload as Record<string, unknown>;
  const scan = scanObjectForSecretsAndShell(obj, 0);
  if (!scan.ok) {
    return scan;
  }

  let encoded = '';
  try {
    encoded = JSON.stringify(obj);
  } catch {
    return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload is not JSON-serializable.' };
  }
  if (encoded.length > 8192) {
    return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Payload exceeds 8192 byte limit.' };
  }

  // Per-task-type lightweight schema validation
  if (taskType === 'desktop.skill_run') {
    if (!isValidControlId(obj.skillId)) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'desktop.skill_run requires a valid skillId.' };
    }
    if (obj.params !== undefined && (obj.params === null || typeof obj.params !== 'object' || Array.isArray(obj.params))) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'desktop.skill_run params must be an object.' };
    }
  } else if (taskType === 'desktop.action_batch') {
    if (!Array.isArray(obj.actions) || obj.actions.length === 0 || obj.actions.length > 20) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'desktop.action_batch requires 1–20 actions.' };
    }
    const allowedActions = new Set([
      'click',
      'double_click',
      'type',
      'press',
      'hotkey',
      'scroll',
      'wait',
      'focus_window',
    ]);
    for (const action of obj.actions) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'Each action in desktop.action_batch must be an object.' };
      }
      const actionType = String((action as Record<string, unknown>).type || '');
      if (!allowedActions.has(actionType)) {
        return {
          ok: false,
          errorCode: 'DISALLOWED_TASK_TYPE',
          error: `Action type "${actionType}" is not allow-listed in desktop.action_batch.`,
        };
      }
    }
  } else if (taskType === 'browser.navigate') {
    if (typeof obj.url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(obj.url)) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'browser.navigate requires an http/https URL.' };
    }
  } else if (taskType === 'browser.action') {
    const allowedBrowserOps = new Set(['click', 'type', 'scroll', 'wait', 'snapshot', 'focus_tab']);
    if (typeof obj.action !== 'string' || !allowedBrowserOps.has(obj.action)) {
      return { ok: false, errorCode: 'INVALID_PAYLOAD', error: 'browser.action requires an allow-listed action.' };
    }
  }

  return { ok: true, sanitized: JSON.parse(encoded) as Record<string, unknown> };
}

export function requiredCapabilityForTaskType(taskType: CloudTaskType): DeviceCapability | null {
  switch (taskType) {
    case 'desktop.skill_run':
      return 'desktop.skill_fast_path';
    case 'desktop.action_batch':
      return 'desktop.input';
    case 'desktop.capture_preview':
      return 'desktop.screen_preview';
    case 'browser.navigate':
    case 'browser.action':
      return 'browser.cdp';
    case 'perception.snapshot':
      return 'perception.stream';
    case 'task.status_ping':
    case 'windows.health_check':
      return null;
  }
}

export function redactAuditDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  return detail
    .replace(SECRET_VALUE_PATTERN, '[REDACTED]')
    .replace(
      /(device[_-]?credential|lease[_-]?token|password|secret|api[_-]?key|token)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]'
    )
    .slice(0, 400);
}
