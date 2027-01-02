/**
 * Jarvis Stage 7.1 — Client-Side Control Plane API & Reconnect-Safe Task Receiver
 *
 * IMPORTANT SOURCE-OF-TRUTH NOTE:
 * - The authenticated server API (`/api/jarvis/control-plane/*`) is the SOLE
 *   authoritative source of truth for device registration, credentials, task
 *   claims, leases, approvals, progress, and revocation.
 * - Direct client writes to Firestore `/users/{userId}/devices` and
 *   `/users/{userId}/cloudTasks` are DENIED by `firestore.rules`.
 * - On Starter Tier (no `firebase-admin` Firestore IAM credentials), trusted
 *   server-side Firestore mirror writes are NOT active; `subscribeUserDevices`
 *   and `subscribeUserCloudTasks` remain owner-read-only helpers for future
 *   trusted mirroring and must not be treated as live sync today.
 *
 * Security invariants:
 * - Device credentials are transmitted via `X-Jarvis-Device-Credential` header,
 *   held strictly in memory in the web runtime (Tauri desktop builds should
 *   store them in OS Credential Manager / DPAPI), and never written to Firestore,
 *   localStorage, task payloads, or logs.
 * - `CloudTaskReceiver` never auto-approves local desktop/browser actions.
 */

import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, isFirestoreOfflineError, OperationType } from './firebase';
import type {
  AckCloudTaskRequest,
  CancelCloudTaskRequest,
  ClaimCloudTaskRequest,
  CloudTaskClaimResult,
  CloudTaskRecord,
  ControlPlaneDeploymentStatus,
  CreateCloudTaskRequest,
  DeviceCapability,
  DeviceRegistrationResult,
  FirestoreCloudTaskDoc,
  FirestoreDeviceDoc,
  RegisterDeviceRequest,
  RegisteredDeviceRecord,
  RenewLeaseRequest,
  RevokeDeviceRequest,
  RotateDeviceCredentialResult,
  UpdateCloudTaskProgressRequest,
  UpdatePresenceRequest,
} from '../types/controlPlane';

const BASE = '/api/jarvis/control-plane';
const DEFAULT_DEVICES_LISTENER_LIMIT = 25;
const DEFAULT_TASKS_LISTENER_LIMIT = 50;
const DEVICE_CREDENTIAL_HEADER = 'X-Jarvis-Device-Credential';

// Prevent duplicate Firestore listeners for the same uid/collection key.
const activeSubscriptions = new Map<
  string,
  { refCount: number; unsubscribe: Unsubscribe; listeners: Set<(items: unknown[]) => void> }
>();

export class ControlPlaneApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;

  constructor(message: string, status: number, errorCode?: string) {
    super(message);
    this.name = 'ControlPlaneApiError';
    this.status = status;
    this.errorCode = errorCode;
  }
}

async function getAuthHeaders(deviceCredential?: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const user = auth.currentUser;
  if (user) {
    try {
      const token = await user.getIdToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
      // Fallback to same-origin cookie session if token refresh fails offline.
    }
  }
  if (deviceCredential && deviceCredential.trim()) {
    headers[DEVICE_CREDENTIAL_HEADER] = deviceCredential.trim();
  }
  return headers;
}

async function apiJson<T>(path: string, init?: RequestInit, deviceCredential?: string): Promise<T> {
  const headers = await getAuthHeaders(deviceCredential);
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...headers, ...(init?.headers ?? {}) },
  });
  const data = (await res.json().catch(() => ({}))) as T & {
    ok?: boolean;
    error?: string;
    errorCode?: string;
  };
  if (!res.ok) {
    throw new ControlPlaneApiError(
      data.error || `Control-plane request failed (${res.status}).`,
      res.status,
      data.errorCode
    );
  }
  return data;
}

export async function getControlPlaneStatus(): Promise<ControlPlaneDeploymentStatus> {
  const res = await apiJson<{ ok: true; status: ControlPlaneDeploymentStatus }>('/status');
  return res.status;
}

export async function registerControlPlaneDevice(
  input: RegisterDeviceRequest
): Promise<DeviceRegistrationResult> {
  const { deviceCredential, ...body } = input;
  return apiJson<{ ok: true } & DeviceRegistrationResult>(
    '/devices/register',
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
}

export async function rotateControlPlaneDeviceCredential(
  deviceId: string,
  reason?: string
): Promise<RotateDeviceCredentialResult> {
  return apiJson(`/devices/${encodeURIComponent(deviceId)}/rotate-credential`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function listControlPlaneDevices(): Promise<RegisteredDeviceRecord[]> {
  const res = await apiJson<{ ok: true; devices: RegisteredDeviceRecord[] }>('/devices');
  return res.devices;
}

export async function updateControlPlanePresence(
  deviceId: string,
  input: UpdatePresenceRequest
): Promise<RegisteredDeviceRecord> {
  const { deviceCredential, ...body } = input;
  const res = await apiJson<{ ok: true; device: RegisteredDeviceRecord }>(
    `/devices/${encodeURIComponent(deviceId)}/presence`,
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
  return res.device;
}

export async function revokeControlPlaneDevice(
  deviceId: string,
  input: RevokeDeviceRequest = {}
): Promise<{ device: RegisteredDeviceRecord; releasedTasks: number }> {
  return apiJson(`/devices/${encodeURIComponent(deviceId)}/revoke`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function createCloudTask(input: CreateCloudTaskRequest): Promise<{
  task: CloudTaskRecord;
  idempotentReplay: boolean;
}> {
  return apiJson('/tasks', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listCloudTasks(opts?: {
  targetDeviceId?: string;
  state?: string;
  limit?: number;
}): Promise<CloudTaskRecord[]> {
  const params = new URLSearchParams();
  if (opts?.targetDeviceId) params.set('targetDeviceId', opts.targetDeviceId);
  if (opts?.state) params.set('state', opts.state);
  if (opts?.limit) params.set('limit', String(opts.limit));
  const qs = params.toString();
  const res = await apiJson<{ ok: true; tasks: CloudTaskRecord[] }>(`/tasks${qs ? `?${qs}` : ''}`);
  return res.tasks;
}

export async function getCloudTask(taskId: string): Promise<CloudTaskRecord> {
  const res = await apiJson<{ ok: true; task: CloudTaskRecord }>(
    `/tasks/${encodeURIComponent(taskId)}`
  );
  return res.task;
}

export async function claimCloudTask(
  taskId: string,
  input: ClaimCloudTaskRequest
): Promise<CloudTaskClaimResult> {
  const { deviceCredential, ...body } = input;
  return apiJson(
    `/tasks/${encodeURIComponent(taskId)}/claim`,
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
}

export async function renewCloudTaskLease(
  taskId: string,
  input: RenewLeaseRequest
): Promise<{ task: CloudTaskRecord; leaseExpiresAtMs: number }> {
  const { deviceCredential, ...body } = input;
  return apiJson(
    `/tasks/${encodeURIComponent(taskId)}/lease`,
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
}

export async function ackCloudTask(
  taskId: string,
  input: AckCloudTaskRequest & { attachSupervisor?: boolean }
): Promise<CloudTaskRecord> {
  const { deviceCredential, ...body } = input;
  const res = await apiJson<{ ok: true; task: CloudTaskRecord }>(
    `/tasks/${encodeURIComponent(taskId)}/ack`,
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
  return res.task;
}

export async function updateCloudTaskProgress(
  taskId: string,
  input: UpdateCloudTaskProgressRequest
): Promise<CloudTaskRecord> {
  const { deviceCredential, ...body } = input;
  const res = await apiJson<{ ok: true; task: CloudTaskRecord }>(
    `/tasks/${encodeURIComponent(taskId)}/progress`,
    { method: 'POST', body: JSON.stringify(body) },
    deviceCredential
  );
  return res.task;
}

export async function cancelCloudTask(
  taskId: string,
  input: CancelCloudTaskRequest = {}
): Promise<CloudTaskRecord> {
  const res = await apiJson<{ ok: true; task: CloudTaskRecord }>(
    `/tasks/${encodeURIComponent(taskId)}/cancel`,
    { method: 'POST', body: JSON.stringify(input) }
  );
  return res.task;
}

// ---------------------------------------------------------------------------
// Owner-read-only Firestore helpers (inactive mirror on Starter Tier;
// authoritative reads/writes flow through the REST API above)
// ---------------------------------------------------------------------------

export function subscribeUserDevices(
  userId: string,
  onDevices: (devices: Array<FirestoreDeviceDoc & { id: string }>) => void,
  onStatus?: (status: { offline: boolean; error?: string }) => void,
  maxDocs = DEFAULT_DEVICES_LISTENER_LIMIT
): () => void {
  const key = `devices:${userId}:${maxDocs}`;
  const path = `users/${userId}/devices`;
  const wrapped = (items: unknown[]) => onDevices(items as Array<FirestoreDeviceDoc & { id: string }>);

  let entry = activeSubscriptions.get(key);
  if (!entry) {
    const q = query(
      collection(db, 'users', userId, 'devices'),
      orderBy('lastSeenAt', 'desc'),
      limit(Math.max(1, Math.min(50, maxDocs)))
    );
    const listeners = new Set<(items: unknown[]) => void>();
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        const docs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as FirestoreDeviceDoc) }));
        onStatus?.({ offline: false });
        for (const fn of listeners) fn(docs);
      },
      (err) => {
        if (isFirestoreOfflineError(err)) {
          onStatus?.({ offline: true, error: 'Firestore is offline; using REST API state.' });
          return;
        }
        handleFirestoreError(err, OperationType.LIST, path);
        onStatus?.({ offline: false, error: err instanceof Error ? err.message : String(err) });
      }
    );
    entry = { refCount: 0, unsubscribe, listeners };
    activeSubscriptions.set(key, entry);
  }

  entry.refCount += 1;
  entry.listeners.add(wrapped);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = activeSubscriptions.get(key);
    if (!current) return;
    current.listeners.delete(wrapped);
    current.refCount -= 1;
    if (current.refCount <= 0) {
      current.unsubscribe();
      activeSubscriptions.delete(key);
    }
  };
}

export function subscribeUserCloudTasks(
  userId: string,
  onTasks: (tasks: Array<FirestoreCloudTaskDoc & { id: string }>) => void,
  onStatus?: (status: { offline: boolean; error?: string }) => void,
  maxDocs = DEFAULT_TASKS_LISTENER_LIMIT
): () => void {
  const key = `cloudTasks:${userId}:${maxDocs}`;
  const path = `users/${userId}/cloudTasks`;
  const wrapped = (items: unknown[]) => onTasks(items as Array<FirestoreCloudTaskDoc & { id: string }>);

  let entry = activeSubscriptions.get(key);
  if (!entry) {
    const q = query(
      collection(db, 'users', userId, 'cloudTasks'),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, Math.min(100, maxDocs)))
    );
    const listeners = new Set<(items: unknown[]) => void>();
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        const docs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as FirestoreCloudTaskDoc) }));
        onStatus?.({ offline: false });
        for (const fn of listeners) fn(docs);
      },
      (err) => {
        if (isFirestoreOfflineError(err)) {
          onStatus?.({ offline: true, error: 'Firestore is offline; using REST API state.' });
          return;
        }
        handleFirestoreError(err, OperationType.LIST, path);
        onStatus?.({ offline: false, error: err instanceof Error ? err.message : String(err) });
      }
    );
    entry = { refCount: 0, unsubscribe, listeners };
    activeSubscriptions.set(key, entry);
  }

  entry.refCount += 1;
  entry.listeners.add(wrapped);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = activeSubscriptions.get(key);
    if (!current) return;
    current.listeners.delete(wrapped);
    current.refCount -= 1;
    if (current.refCount <= 0) {
      current.unsubscribe();
      activeSubscriptions.delete(key);
    }
  };
}

// ---------------------------------------------------------------------------
// Local execution + reconnect-safe Windows task receiver (injectable transport
// so tests run cleanly in headless Node without mocks sneaking into production)
// ---------------------------------------------------------------------------

export interface CloudTaskTransport {
  listQueuedTasks(targetDeviceId: string): Promise<CloudTaskRecord[]>;
  updatePresence(
    deviceId: string,
    deviceCredential: string,
    online: boolean,
    capabilities?: DeviceCapability[]
  ): Promise<void>;
  claimTask(taskId: string, deviceId: string, deviceCredential: string, leaseDurationMs: number): Promise<CloudTaskClaimResult>;
  renewLease(
    taskId: string,
    deviceId: string,
    deviceCredential: string,
    leaseToken: string,
    leaseDurationMs: number
  ): Promise<{ task: CloudTaskRecord; leaseExpiresAtMs: number }>;
  ackTask(
    taskId: string,
    deviceId: string,
    deviceCredential: string,
    leaseToken: string,
    attachSupervisor: boolean
  ): Promise<CloudTaskRecord>;
  updateProgress(
    taskId: string,
    input: UpdateCloudTaskProgressRequest
  ): Promise<CloudTaskRecord>;
}

export const defaultCloudTaskTransport: CloudTaskTransport = {
  listQueuedTasks: (targetDeviceId) =>
    listCloudTasks({ targetDeviceId, state: 'QUEUED', limit: 10 }),
  updatePresence: async (deviceId, deviceCredential, online, capabilities) => {
    await updateControlPlanePresence(deviceId, {
      deviceCredential,
      online,
      ...(capabilities ? { capabilities } : {}),
    });
  },
  claimTask: (taskId, deviceId, deviceCredential, leaseDurationMs) =>
    claimCloudTask(taskId, { deviceId, deviceCredential, leaseDurationMs }),
  renewLease: (taskId, deviceId, deviceCredential, leaseToken, leaseDurationMs) =>
    renewCloudTaskLease(taskId, { deviceId, deviceCredential, leaseToken, leaseDurationMs }),
  ackTask: (taskId, deviceId, deviceCredential, leaseToken, attachSupervisor) =>
    ackCloudTask(taskId, { deviceId, deviceCredential, leaseToken, attachSupervisor }),
  updateProgress: (taskId, input) => updateCloudTaskProgress(taskId, input),
};

export interface NativeBrokerCaller {
  controlPlaneRequest?: (req: {
    operation:
      | 'status'
      | 'register_device'
      | 'rotate_credential'
      | 'revoke_device'
      | 'list_devices'
      | 'update_presence'
      | 'list_tasks'
      | 'get_task'
      | 'claim_task'
      | 'renew_lease'
      | 'ack_task'
      | 'update_progress'
      | 'cancel_task';
    apiBaseUrl: string;
    firebaseIdToken: string;
    deviceId: string;
    taskId?: string;
    stateFilter?: string;
    limit?: number;
    body?: Record<string, unknown>;
  }) => Promise<{
    ok: boolean;
    status: number;
    storedInVault: boolean;
    vaultDeleted: boolean;
    errorCode?: string | null;
    error?: string | null;
    data?: Record<string, unknown> | null;
  }>;
}

/**
 * Stage 7.2 native Windows Tauri transport.
 * Routes every control-plane request through the Rust DPAPI + WinHTTP broker so the
 * per-device credential NEVER enters JavaScript memory, storage, or logs.
 */
export function createNativeControlPlaneTransport(opts: {
  adapter: NativeBrokerCaller;
  apiBaseUrl: string;
  deviceId: string;
  getFirebaseIdToken: () => Promise<string>;
}): CloudTaskTransport & {
  registerOrPair(input: Omit<RegisterDeviceRequest, 'deviceCredential'>): Promise<{
    storedInVault: boolean;
    device?: RegisteredDeviceRecord;
  }>;
  rotateAndStore(reason?: string): Promise<{ storedInVault: boolean; device?: RegisteredDeviceRecord }>;
  revokeAndClear(reason?: string): Promise<{ vaultDeleted: boolean }>;
} {
  const invokeBroker = async (
    operation: Parameters<NonNullable<NativeBrokerCaller['controlPlaneRequest']>>[0]['operation'],
    extra: {
      taskId?: string;
      stateFilter?: string;
      limit?: number;
      body?: Record<string, unknown>;
    } = {}
  ) => {
    if (!opts.adapter.controlPlaneRequest) {
      throw new ControlPlaneApiError(
        'Native control-plane broker is unavailable.',
        503,
        'NATIVE_VAULT_UNAVAILABLE'
      );
    }
    const firebaseIdToken = await opts.getFirebaseIdToken();
    if (!firebaseIdToken) {
      throw new ControlPlaneApiError(
        'Authenticated Firebase ID token required.',
        401,
        'UNAUTHORIZED'
      );
    }
    const res = await opts.adapter.controlPlaneRequest({
      operation,
      apiBaseUrl: opts.apiBaseUrl,
      firebaseIdToken,
      deviceId: opts.deviceId,
      ...extra,
    });
    if (!res.ok) {
      throw new ControlPlaneApiError(
        res.error || `Native broker request failed (${res.status}).`,
        res.status,
        res.errorCode || undefined
      );
    }
    return res;
  };

  return {
    async registerOrPair(input) {
      const res = await invokeBroker('register_device', {
        body: {
          deviceId: input.deviceId,
          deviceType: input.deviceType,
          displayName: input.displayName,
          appVersion: input.appVersion,
          capabilities: input.capabilities,
        },
      });
      return {
        storedInVault: res.storedInVault,
        device: res.data?.device as RegisteredDeviceRecord | undefined,
      };
    },
    async rotateAndStore(reason) {
      const res = await invokeBroker('rotate_credential', {
        body: reason ? { reason } : {},
      });
      return {
        storedInVault: res.storedInVault,
        device: res.data?.device as RegisteredDeviceRecord | undefined,
      };
    },
    async revokeAndClear(reason) {
      const res = await invokeBroker('revoke_device', {
        body: reason ? { reason } : {},
      });
      return { vaultDeleted: res.vaultDeleted };
    },
    async listQueuedTasks(targetDeviceId) {
      const res = await invokeBroker('list_tasks', { stateFilter: 'QUEUED', limit: 10 });
      const tasks = Array.isArray(res.data?.tasks) ? (res.data!.tasks as CloudTaskRecord[]) : [];
      return tasks.filter((t) => t.targetDeviceId === targetDeviceId);
    },
    async updatePresence(_deviceId, _deviceCredential, online, capabilities) {
      await invokeBroker('update_presence', {
        body: capabilities ? { online, capabilities } : { online },
      });
    },
    async claimTask(taskId, deviceId, _deviceCredential, leaseDurationMs) {
      const res = await invokeBroker('claim_task', {
        taskId,
        body: { deviceId, leaseDurationMs },
      });
      return res.data as unknown as CloudTaskClaimResult;
    },
    async renewLease(taskId, deviceId, _deviceCredential, leaseToken, leaseDurationMs) {
      const res = await invokeBroker('renew_lease', {
        taskId,
        body: { deviceId, leaseToken, leaseDurationMs },
      });
      return res.data as unknown as { task: CloudTaskRecord; leaseExpiresAtMs: number };
    },
    async ackTask(taskId, deviceId, _deviceCredential, leaseToken, attachSupervisor) {
      const res = await invokeBroker('ack_task', {
        taskId,
        body: { deviceId, leaseToken, attachSupervisor },
      });
      return (res.data?.task ?? res.data) as CloudTaskRecord;
    },
    async updateProgress(taskId, input) {
      const { deviceCredential: _ignored, ...safeBody } = input;
      void _ignored;
      const res = await invokeBroker('update_progress', {
        taskId,
        body: safeBody as unknown as Record<string, unknown>,
      });
      return (res.data?.task ?? res.data) as CloudTaskRecord;
    },
  };
}

/**
 * Windows agent adapter contract: claims a cloud task assigned to this device
 * using its device-bound credential, attaches it to the central TaskSupervisor,
 * maintains lease renewal + cancellation detection, enforces local approval via
 * an explicit callback (NEVER bypassing local confirmation), and reports terminal state.
 */
export async function executeClaimedCloudTaskLocally(opts: {
  deviceId: string;
  deviceCredential: string;
  taskId: string;
  requestLocalApproval: (task: CloudTaskRecord) => Promise<boolean>;
  runLocalTask: (
    task: CloudTaskRecord,
    signal: AbortSignal,
    reportProgress: (pct: number, stage: string) => Promise<void>
  ) => Promise<{ ok: boolean; summary: string; error?: string }>;
  signal?: AbortSignal;
  leaseDurationMs?: number;
  transport?: CloudTaskTransport;
}): Promise<CloudTaskRecord> {
  const transport = opts.transport ?? defaultCloudTaskTransport;
  const leaseDurationMs = opts.leaseDurationMs ?? 30_000;
  const claim = await transport.claimTask(
    opts.taskId,
    opts.deviceId,
    opts.deviceCredential,
    leaseDurationMs
  );

  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', forwardAbort, { once: true });

  // Automatic lease renewal & remote cancellation detection.
  const renewEveryMs = Math.max(1_000, Math.floor(leaseDurationMs / 2));
  let renewStopped = false;
  let renewTimer: ReturnType<typeof setInterval> | null = null;

  const stopLeaseLoop = () => {
    renewStopped = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  renewTimer = setInterval(() => {
    if (renewStopped || controller.signal.aborted) {
      stopLeaseLoop();
      return;
    }
    void transport
      .renewLease(opts.taskId, opts.deviceId, opts.deviceCredential, claim.leaseToken, leaseDurationMs)
      .then((res) => {
        const s = res.task.state;
        if (s === 'CANCELLED' || s === 'EXPIRED') {
          controller.abort();
          stopLeaseLoop();
        }
      })
      .catch(() => {
        // Remote cancel, expiry, credential rotation, or revocation invalidates lease -> abort local run.
        controller.abort();
        stopLeaseLoop();
      });
  }, renewEveryMs);

  try {
    let current = await transport.ackTask(
      opts.taskId,
      opts.deviceId,
      opts.deviceCredential,
      claim.leaseToken,
      true
    );

    if (current.requiresLocalApproval && current.approvalState !== 'approved_locally') {
      let approved = false;
      try {
        approved = await opts.requestLocalApproval(current);
      } catch {
        approved = false;
      }
      if (controller.signal.aborted) {
        return current;
      }
      if (!approved) {
        return await transport.updateProgress(opts.taskId, {
          deviceId: opts.deviceId,
          deviceCredential: opts.deviceCredential,
          leaseToken: claim.leaseToken,
          approvalState: 'denied_locally',
          state: 'FAILED',
          stage: 'Denied locally',
          errorCode: 'APPROVAL_DENIED',
          errorMessage: 'Local approval denied on target device.',
        });
      }
      current = await transport.updateProgress(opts.taskId, {
        deviceId: opts.deviceId,
        deviceCredential: opts.deviceCredential,
        leaseToken: claim.leaseToken,
        approvalState: 'approved_locally',
        state: 'RUNNING',
        progressPct: 10,
        stage: 'Approved locally; starting execution',
      });
    }

    const reportProgress = async (pct: number, stage: string) => {
      if (controller.signal.aborted) return;
      try {
        const updated = await transport.updateProgress(opts.taskId, {
          deviceId: opts.deviceId,
          deviceCredential: opts.deviceCredential,
          leaseToken: claim.leaseToken,
          state: 'RUNNING',
          progressPct: pct,
          stage,
        });
        if (updated.state === 'CANCELLED' || updated.state === 'EXPIRED') {
          controller.abort();
        }
      } catch {
        controller.abort();
      }
    };

    const outcome = await opts.runLocalTask(current, controller.signal, reportProgress);
    if (controller.signal.aborted) {
      return current;
    }
    return await transport.updateProgress(opts.taskId, {
      deviceId: opts.deviceId,
      deviceCredential: opts.deviceCredential,
      leaseToken: claim.leaseToken,
      state: outcome.ok ? 'COMPLETED' : 'FAILED',
      progressPct: outcome.ok ? 100 : current.progressPct,
      stage: outcome.ok ? 'Completed' : 'Execution failed',
      resultSummary: outcome.ok ? outcome.summary : undefined,
      errorCode: outcome.ok ? 'NONE' : 'EXECUTION_FAILED',
      errorMessage: outcome.ok ? undefined : outcome.error || outcome.summary,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      return claim.task;
    }
    try {
      return await transport.updateProgress(opts.taskId, {
        deviceId: opts.deviceId,
        deviceCredential: opts.deviceCredential,
        leaseToken: claim.leaseToken,
        state: 'FAILED',
        stage: 'Execution exception',
        errorCode: 'EXECUTION_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    } catch {
      return claim.task;
    }
  } finally {
    stopLeaseLoop();
    opts.signal?.removeEventListener('abort', forwardAbort);
  }
}

export interface CloudTaskReceiverOptions {
  deviceId: string;
  deviceCredential: string;
  capabilities?: DeviceCapability[];
  requestLocalApproval: (task: CloudTaskRecord) => Promise<boolean>;
  runLocalTask: (
    task: CloudTaskRecord,
    signal: AbortSignal,
    reportProgress: (pct: number, stage: string) => Promise<void>
  ) => Promise<{ ok: boolean; summary: string; error?: string }>;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  leaseDurationMs?: number;
  transport?: CloudTaskTransport;
  onStatusChange?: (status: {
    running: boolean;
    connected: boolean;
    consecutiveErrors: number;
    inFlightCount: number;
    lastError?: string;
  }) => void;
}

/**
 * Bounded, reconnect-safe cloud task receiver for the existing Windows agent /
 * DesktopHandsPanel lifecycle. Uses single-flight duplicate-execution prevention,
 * exponential backoff on transient failures, and automatic lease renewal.
 */
export class CloudTaskReceiver {
  private readonly opts: CloudTaskReceiverOptions;
  private readonly transport: CloudTaskTransport;
  private readonly baseIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly inFlight = new Map<string, AbortController>();
  private readonly seenCompleted = new Set<string>();
  private readonly seenCompletedOrder: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private consecutiveErrors = 0;
  private capabilities?: DeviceCapability[];

  constructor(opts: CloudTaskReceiverOptions) {
    this.opts = opts;
    this.transport = opts.transport ?? defaultCloudTaskTransport;
    this.baseIntervalMs = Math.max(50, opts.pollIntervalMs ?? 5_000);
    this.maxBackoffMs = Math.max(this.baseIntervalMs, opts.maxBackoffMs ?? 30_000);
    this.capabilities = opts.capabilities ? [...opts.capabilities] : undefined;
  }

  setCapabilities(capabilities: DeviceCapability[]): void {
    const next = [...capabilities];
    const prevKey = this.capabilities ? this.capabilities.slice().sort().join(',') : '';
    const nextKey = next.slice().sort().join(',');
    this.capabilities = next;
    if (this.running && prevKey !== nextKey) {
      void this.transport
        .updatePresence(this.opts.deviceId, this.opts.deviceCredential, true, this.capabilities)
        .catch(() => undefined);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.consecutiveErrors = 0;
    this.emitStatus(true);
    this.scheduleNext(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const ctrl of this.inFlight.values()) {
      ctrl.abort();
    }
    this.inFlight.clear();
    this.emitStatus(false);
  }

  isRunning(): boolean {
    return this.running;
  }

  private emitStatus(connected: boolean, lastError?: string): void {
    this.opts.onStatusChange?.({
      running: this.running,
      connected,
      consecutiveErrors: this.consecutiveErrors,
      inFlightCount: this.inFlight.size,
      lastError,
    });
  }

  private recordCompleted(taskId: string): void {
    if (this.seenCompleted.has(taskId)) return;
    this.seenCompleted.add(taskId);
    this.seenCompletedOrder.push(taskId);
    if (this.seenCompletedOrder.length > 200) {
      const oldest = this.seenCompletedOrder.shift();
      if (oldest) this.seenCompleted.delete(oldest);
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
  }

  async tick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.transport.updatePresence(
        this.opts.deviceId,
        this.opts.deviceCredential,
        true,
        this.capabilities
      );
      const queued = await this.transport.listQueuedTasks(this.opts.deviceId);
      this.consecutiveErrors = 0;
      this.emitStatus(true);

      // Process sequentially to respect single desktop input focus (no parallel cursor wars).
      for (const task of queued) {
        if (!this.running) break;
        if (this.inFlight.has(task.taskId) || this.seenCompleted.has(task.taskId)) {
          continue;
        }
        const ctrl = new AbortController();
        this.inFlight.set(task.taskId, ctrl);
        this.emitStatus(true);
        try {
          const result = await executeClaimedCloudTaskLocally({
            deviceId: this.opts.deviceId,
            deviceCredential: this.opts.deviceCredential,
            taskId: task.taskId,
            requestLocalApproval: this.opts.requestLocalApproval,
            runLocalTask: this.opts.runLocalTask,
            signal: ctrl.signal,
            leaseDurationMs: this.opts.leaseDurationMs,
            transport: this.transport,
          });
          if (
            result.state === 'COMPLETED' ||
            result.state === 'FAILED' ||
            result.state === 'CANCELLED' ||
            result.state === 'EXPIRED'
          ) {
            this.recordCompleted(task.taskId);
          }
        } catch (err) {
          const code = err instanceof ControlPlaneApiError ? err.errorCode : undefined;
          // 409 CONFLICT means another worker claimed it; don't trip backoff.
          if (code !== 'CONFLICT') {
            this.emitStatus(true, err instanceof Error ? err.message : String(err));
          }
        } finally {
          this.inFlight.delete(task.taskId);
          this.emitStatus(true);
        }
      }
      this.scheduleNext(this.baseIntervalMs);
    } catch (err) {
      this.consecutiveErrors += 1;
      const backoff = Math.min(
        this.maxBackoffMs,
        this.baseIntervalMs * Math.pow(2, Math.min(this.consecutiveErrors, 5))
      );
      this.emitStatus(false, err instanceof Error ? err.message : String(err));
      this.scheduleNext(backoff);
    }
  }
}
