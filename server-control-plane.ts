/**
 * Jarvis Stage 7 — Server-Authoritative Multi-Device Control Plane
 *
 * Reuses existing infrastructure without creating a second backend, database,
 * authentication system, or TaskSupervisor:
 * - Reuses `data/jarvis_skills.db` non-destructively via CREATE TABLE IF NOT EXISTS:
 *     `jarvis_devices`, `jarvis_cloud_tasks`, `jarvis_control_audit_logs`
 * - Uses SQLite `BEGIN IMMEDIATE` transactions for atomic task claiming,
 *   duplicate claim prevention, lease renewal, expiry, and revocation.
 * - Forwards permitted claimed Windows work into the existing Phase 1C
 *   `TaskSupervisor` singleton (`server-task-supervisor.ts`).
 * - Enforces server-authoritative owner checks (never trusts client ownerId).
 * - Never allows cloud authorization to bypass local Windows approval.
 * - Stores ONLY SHA-256 hashes of opaque lease tokens (never plaintext).
 */

import crypto from 'node:crypto';
import type { TaskSupervisor, SqliteLike } from './server-task-supervisor.ts';
import {
  ALLOWED_CLOUD_TASK_TYPE_SET,
  DEVICE_TYPES,
  LOCAL_APPROVAL_TASK_TYPES,
  TERMINAL_CLOUD_TASK_STATES,
  isValidControlId,
  redactAuditDetail,
  requiredCapabilityForTaskType,
  sanitizeCapabilities,
  validateCloudTaskPayload,
  type AckCloudTaskRequest,
  type CancelCloudTaskRequest,
  type ClaimCloudTaskRequest,
  type CloudTaskApprovalState,
  type CloudTaskClaimResult,
  type CloudTaskErrorCode,
  type CloudTaskRecord,
  type CloudTaskState,
  type CloudTaskType,
  type ControlPlaneAuditRecord,
  type ControlPlaneDeploymentStatus,
  type CreateCloudTaskRequest,
  type DeviceCapability,
  type DeviceRegistrationResult,
  type DeviceStatus,
  type DeviceType,
  type RegisterDeviceRequest,
  type RegisteredDeviceRecord,
  type RenewLeaseRequest,
  type RevokeDeviceRequest,
  type RotateDeviceCredentialResult,
  type UpdateCloudTaskProgressRequest,
  type UpdatePresenceRequest,
} from './src/types/controlPlane.ts';

export const DEFAULT_DEVICE_ONLINE_WINDOW_MS = 90_000;
export const DEFAULT_TASK_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MIN_TASK_TTL_MS = 15_000;
export const MAX_TASK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_LEASE_DURATION_MS = 45_000; // 45 seconds
export const MIN_LEASE_DURATION_MS = 5_000;
export const MAX_LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_AUDIT_ROWS = 2000;
const MAX_TASKS_RETURNED = 100;

export interface ControlPlaneResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  errorCode?: CloudTaskErrorCode | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'BAD_REQUEST';
  error?: string;
  idempotentReplay?: boolean;
}

const VALID_DEVICE_TYPE_SET = new Set<string>(DEVICE_TYPES);

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function makeTaskId(): string {
  return `ct-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

function makeAuditId(): string {
  return `aud-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function makeLeaseToken(): string {
  return `lt_${crypto.randomBytes(24).toString('base64url')}`;
}

function makeDeviceCredential(): string {
  return `dc_${crypto.randomBytes(32).toString('base64url')}`;
}

const IDEMPOTENT_TASK_TYPES: ReadonlySet<string> = new Set([
  'task.status_ping',
  'windows.health_check',
  'perception.snapshot',
  'desktop.capture_preview',
  'browser.navigate',
]);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeJsonParseCapabilities(raw: unknown): DeviceCapability[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return sanitizeCapabilities(parsed) ?? [];
  } catch {
    return [];
  }
}

export class ControlPlaneEngine {
  private db: SqliteLike | null = null;
  private supervisor: TaskSupervisor | null = null;
  private onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS;
  private initialized = false;
  private restartRecoverySummary = {
    recoveredAtMs: 0,
    interruptedNonIdempotentFailed: 0,
    idempotentRequeued: 0,
    expiredOnStartup: 0,
  };

  init(
    db: SqliteLike,
    supervisor?: TaskSupervisor | null,
    opts?: { onlineWindowMs?: number; skipRestartRecovery?: boolean }
  ): void {
    this.db = db;
    if (supervisor !== undefined) {
      this.supervisor = supervisor;
    }
    if (typeof opts?.onlineWindowMs === 'number' && opts.onlineWindowMs > 0) {
      this.onlineWindowMs = opts.onlineWindowMs;
    }
    this.ensureSchema();
    if (!opts?.skipRestartRecovery) {
      this.recoverInFlightTasksOnStartup();
    }
    this.initialized = true;
  }

  getDeploymentStatus(): ControlPlaneDeploymentStatus {
    return {
      storageEngine: 'sqlite_single_instance',
      distributedQueueGuaranteed: false,
      firestoreMirrorActive: false,
      authoritativeSource: 'api',
      singleInstanceConstraint:
        'Authoritative state lives in local SQLite (data/jarvis_skills.db, WAL mode). Safe for one persistent backend instance only; do not scale horizontally without moving queue/leases to shared transactional storage.',
      restartRecovery: { ...this.restartRecoverySummary },
    };
  }

  attachSupervisor(supervisor: TaskSupervisor): void {
    this.supervisor = supervisor;
  }

  isInitialized(): boolean {
    return this.initialized && this.db !== null;
  }

  private requireDb(): SqliteLike {
    if (!this.db) {
      throw new Error('ControlPlaneEngine has not been initialized with a SQLite database.');
    }
    return this.db;
  }

  private ensureSchema(): void {
    const db = this.requireDb();
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jarvis_devices (
        device_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        device_type TEXT NOT NULL,
        display_name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        status TEXT NOT NULL,
        online INTEGER NOT NULL DEFAULT 1,
        credential_hash TEXT,
        credential_version INTEGER NOT NULL DEFAULT 1,
        credential_issued_at_ms INTEGER,
        credential_rotated_at_ms INTEGER,
        credential_revoked_at_ms INTEGER,
        last_seen_at_ms INTEGER NOT NULL,
        registered_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER,
        revoked_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jarvis_devices_owner
        ON jarvis_devices(owner_id, status, last_seen_at_ms DESC);

      CREATE TABLE IF NOT EXISTS jarvis_cloud_tasks (
        task_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        created_by_device_id TEXT NOT NULL,
        target_device_id TEXT NOT NULL,
        claimed_by_device_id TEXT,
        task_type TEXT NOT NULL,
        state TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT,
        requires_local_approval INTEGER NOT NULL DEFAULT 0,
        approval_state TEXT NOT NULL DEFAULT 'not_required',
        approval_prompt TEXT,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        stage TEXT NOT NULL DEFAULT 'Queued',
        result_summary TEXT,
        error_code TEXT,
        error_message TEXT,
        supervisor_task_id TEXT,
        lease_token_hash TEXT,
        lease_expires_at_ms INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        claimed_at_ms INTEGER,
        started_at_ms INTEGER,
        completed_at_ms INTEGER,
        cancelled_at_ms INTEGER,
        cancel_requested_by_device_id TEXT,
        cancel_reason TEXT,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jarvis_cloud_tasks_owner_state
        ON jarvis_cloud_tasks(owner_id, state, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_jarvis_cloud_tasks_target_state
        ON jarvis_cloud_tasks(target_device_id, state, created_at_ms ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jarvis_cloud_tasks_idempotency
        ON jarvis_cloud_tasks(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS jarvis_control_audit_logs (
        audit_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        actor_device_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail TEXT,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jarvis_control_audit_owner
        ON jarvis_control_audit_logs(owner_id, created_at_ms DESC);
    `);

    // Safe additive migration for pre-Stage-7.1 jarvis_devices tables.
    const cols = db.prepare('PRAGMA table_info(jarvis_devices)').all();
    const colNames = new Set(cols.map((c) => String(c.name || '')));
    const additions: Array<[string, string]> = [
      ['credential_hash', 'TEXT'],
      ['credential_version', 'INTEGER NOT NULL DEFAULT 1'],
      ['credential_issued_at_ms', 'INTEGER'],
      ['credential_rotated_at_ms', 'INTEGER'],
      ['credential_revoked_at_ms', 'INTEGER'],
    ];
    for (const [col, def] of additions) {
      if (!colNames.has(col)) {
        db.exec(`ALTER TABLE jarvis_devices ADD COLUMN ${col} ${def}`);
      }
    }
  }

  private recoverInFlightTasksOnStartup(nowMs = Date.now()): void {
    const db = this.requireDb();
    let interruptedNonIdempotentFailed = 0;
    let idempotentRequeued = 0;
    let expiredOnStartup = 0;

    this.withImmediateTx(() => {
      expiredOnStartup = this.sweepExpiredTasksTx(null, nowMs);

      const inFlight = db
        .prepare(`
          SELECT task_id, owner_id, target_device_id, task_type, state, supervisor_task_id, expires_at_ms
          FROM jarvis_cloud_tasks
          WHERE state IN ('CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL')
        `)
        .all();

      for (const r of inFlight) {
        const taskId = String(r.task_id);
        const ownerId = String(r.owner_id);
        const taskType = String(r.task_type);
        const supId = r.supervisor_task_id != null ? String(r.supervisor_task_id) : null;

        if (IDEMPOTENT_TASK_TYPES.has(taskType) && Number(r.expires_at_ms || 0) > nowMs) {
          db.prepare(`
            UPDATE jarvis_cloud_tasks
            SET state = 'QUEUED',
                stage = 'Re-queued after server restart',
                progress_pct = 0,
                claimed_by_device_id = NULL,
                lease_token_hash = NULL,
                lease_expires_at_ms = NULL,
                updated_at_ms = ?
            WHERE task_id = ?
          `).run(nowMs, taskId);
          idempotentRequeued += 1;
          this.writeAudit(
            {
              ownerId,
              action: 'task.restart_recovery',
              targetType: 'task',
              targetId: taskId,
              outcome: 'ok',
              detail: `Idempotent ${taskType} re-queued after restart.`,
            },
            nowMs
          );
        } else {
          db.prepare(`
            UPDATE jarvis_cloud_tasks
            SET state = 'FAILED',
                stage = 'Interrupted by server restart',
                error_code = 'EXECUTION_FAILED',
                error_message = 'Server restarted while task was in flight; non-idempotent action was not auto-replayed.',
                lease_token_hash = NULL,
                lease_expires_at_ms = NULL,
                completed_at_ms = ?,
                updated_at_ms = ?
            WHERE task_id = ?
          `).run(nowMs, nowMs, taskId);
          interruptedNonIdempotentFailed += 1;
          this.writeAudit(
            {
              ownerId,
              action: 'task.restart_recovery',
              targetType: 'task',
              targetId: taskId,
              outcome: 'error',
              detail: `Non-idempotent ${taskType} failed on restart (not replayed).`,
            },
            nowMs
          );
        }

        if (this.supervisor && supId) {
          this.supervisor.failTask(
            supId,
            ownerId,
            'Server restarted while cloud task was in flight; action was not auto-replayed.',
            { quarantined: !IDEMPOTENT_TASK_TYPES.has(taskType) }
          );
        }
      }
    });

    this.restartRecoverySummary = {
      recoveredAtMs: nowMs,
      interruptedNonIdempotentFailed,
      idempotentRequeued,
      expiredOnStartup,
    };
  }

  private verifyDeviceCredentialRow(
    deviceRow: Record<string, unknown>,
    ownerId: string,
    deviceId: string,
    providedCredential: string | undefined,
    nowMs: number,
    contextTargetId: string
  ): { ok: true } | ControlPlaneResult<never> {
    if (String(deviceRow.owner_id) !== ownerId) {
      return { ok: false, status: 403, errorCode: 'FORBIDDEN', error: 'Device belongs to a different account.' };
    }
    if (String(deviceRow.status) === 'revoked') {
      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: 'security.denied',
          targetType: 'device',
          targetId: contextTargetId,
          outcome: 'denied',
          detail: 'Revoked device credential rejected.',
        },
        nowMs
      );
      return { ok: false, status: 403, errorCode: 'DEVICE_REVOKED', error: 'Device has been revoked.' };
    }
    const storedHash = deviceRow.credential_hash != null ? String(deviceRow.credential_hash) : '';
    if (!storedHash) {
      return {
        ok: false,
        status: 401,
        errorCode: 'CREDENTIAL_MIGRATION_REQUIRED',
        error: 'Device has no bound credential yet. Re-pair via POST /devices/:deviceId/rotate-credential.',
      };
    }
    const raw = typeof providedCredential === 'string' ? providedCredential.trim() : '';
    if (!raw) {
      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: 'security.denied',
          targetType: 'device',
          targetId: contextTargetId,
          outcome: 'denied',
          detail: 'Missing device credential.',
        },
        nowMs
      );
      return {
        ok: false,
        status: 401,
        errorCode: 'DEVICE_CREDENTIAL_REQUIRED',
        error: 'Device credential is required for this operation.',
      };
    }
    if (!timingSafeHexEqual(storedHash, sha256Hex(raw))) {
      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: 'security.denied',
          targetType: 'device',
          targetId: contextTargetId,
          outcome: 'denied',
          detail: 'Invalid device credential.',
        },
        nowMs
      );
      return {
        ok: false,
        status: 403,
        errorCode: 'DEVICE_CREDENTIAL_INVALID',
        error: 'Invalid device credential.',
      };
    }
    return { ok: true };
  }

  private withImmediateTx<T>(fn: () => T): T {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private rowToDevice(row: Record<string, unknown>, nowMs = Date.now()): RegisteredDeviceRecord {
    const status = String(row.status) === 'revoked' ? 'revoked' : ('active' as DeviceStatus);
    const lastSeenAtMs = Number(row.last_seen_at_ms || 0);
    const flaggedOnline = Number(row.online || 0) === 1;
    const online = status === 'active' && flaggedOnline && nowMs - lastSeenAtMs <= this.onlineWindowMs;
    return {
      deviceId: String(row.device_id),
      ownerId: String(row.owner_id),
      deviceType: String(row.device_type) as DeviceType,
      displayName: String(row.display_name),
      appVersion: String(row.app_version),
      capabilities: safeJsonParseCapabilities(row.capabilities_json),
      status,
      online,
      credentialProvisioned: row.credential_hash != null && String(row.credential_hash).length > 0,
      credentialVersion: Number(row.credential_version || 1),
      credentialIssuedAtMs: row.credential_issued_at_ms != null ? Number(row.credential_issued_at_ms) : undefined,
      credentialRotatedAtMs: row.credential_rotated_at_ms != null ? Number(row.credential_rotated_at_ms) : undefined,
      credentialRevokedAtMs: row.credential_revoked_at_ms != null ? Number(row.credential_revoked_at_ms) : undefined,
      lastSeenAtMs,
      registeredAtMs: Number(row.registered_at_ms || 0),
      updatedAtMs: Number(row.updated_at_ms || 0),
      revokedAtMs: row.revoked_at_ms != null ? Number(row.revoked_at_ms) : undefined,
      revokedReason: row.revoked_reason != null ? String(row.revoked_reason) : undefined,
    };
  }

  private rowToTask(row: Record<string, unknown>): CloudTaskRecord {
    return {
      taskId: String(row.task_id),
      ownerId: String(row.owner_id),
      createdByDeviceId: String(row.created_by_device_id),
      targetDeviceId: String(row.target_device_id),
      claimedByDeviceId: row.claimed_by_device_id != null ? String(row.claimed_by_device_id) : undefined,
      taskType: String(row.task_type) as CloudTaskType,
      state: String(row.state) as CloudTaskState,
      payload: safeJsonParseObject(row.payload_json),
      idempotencyKey: row.idempotency_key != null ? String(row.idempotency_key) : undefined,
      requiresLocalApproval: Number(row.requires_local_approval || 0) === 1,
      approvalState: String(row.approval_state || 'not_required') as CloudTaskApprovalState,
      approvalPrompt: row.approval_prompt != null ? String(row.approval_prompt) : undefined,
      progressPct: Number(row.progress_pct || 0),
      stage: String(row.stage || ''),
      resultSummary: row.result_summary != null ? String(row.result_summary) : undefined,
      errorCode: row.error_code != null ? (String(row.error_code) as CloudTaskErrorCode) : undefined,
      errorMessage: row.error_message != null ? String(row.error_message) : undefined,
      supervisorTaskId: row.supervisor_task_id != null ? String(row.supervisor_task_id) : undefined,
      leaseExpiresAtMs: row.lease_expires_at_ms != null ? Number(row.lease_expires_at_ms) : undefined,
      attemptCount: Number(row.attempt_count || 0),
      maxAttempts: Number(row.max_attempts || DEFAULT_MAX_ATTEMPTS),
      createdAtMs: Number(row.created_at_ms || 0),
      updatedAtMs: Number(row.updated_at_ms || 0),
      claimedAtMs: row.claimed_at_ms != null ? Number(row.claimed_at_ms) : undefined,
      startedAtMs: row.started_at_ms != null ? Number(row.started_at_ms) : undefined,
      completedAtMs: row.completed_at_ms != null ? Number(row.completed_at_ms) : undefined,
      cancelledAtMs: row.cancelled_at_ms != null ? Number(row.cancelled_at_ms) : undefined,
      cancelRequestedByDeviceId:
        row.cancel_requested_by_device_id != null ? String(row.cancel_requested_by_device_id) : undefined,
      cancelReason: row.cancel_reason != null ? String(row.cancel_reason) : undefined,
      expiresAtMs: Number(row.expires_at_ms || 0),
    };
  }

  private writeAudit(entry: Omit<ControlPlaneAuditRecord, 'auditId' | 'createdAtMs'>, nowMs = Date.now()): void {
    const db = this.requireDb();
    const detail = redactAuditDetail(entry.detail);
    db.prepare(`
      INSERT INTO jarvis_control_audit_logs (
        audit_id, owner_id, actor_device_id, action, target_type, target_id, outcome, detail, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      makeAuditId(),
      entry.ownerId,
      entry.actorDeviceId ?? null,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.outcome,
      detail ?? null,
      nowMs
    );
    // Keep audit table bounded
    db.prepare(`
      DELETE FROM jarvis_control_audit_logs
      WHERE audit_id IN (
        SELECT audit_id FROM jarvis_control_audit_logs
        ORDER BY created_at_ms DESC
        LIMIT -1 OFFSET ?
      )
    `).run(MAX_AUDIT_ROWS);
  }

  private sweepExpiredTasksTx(ownerId: string | null, nowMs: number): number {
    const db = this.requireDb();
    const whereOwner = ownerId ? 'AND owner_id = ?' : '';
    const params: unknown[] = [nowMs];
    if (ownerId) params.push(ownerId);

    const expiredRows = db
      .prepare(
        `SELECT task_id, owner_id, target_device_id, supervisor_task_id FROM jarvis_cloud_tasks
         WHERE state IN ('QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL')
           AND expires_at_ms <= ? ${whereOwner}`
      )
      .all(...params);

    if (expiredRows.length === 0) return 0;

    for (const r of expiredRows) {
      db.prepare(`
        UPDATE jarvis_cloud_tasks
        SET state = 'EXPIRED',
            stage = 'Expired',
            error_code = 'TASK_EXPIRED',
            error_message = 'Task expired before completion.',
            lease_token_hash = NULL,
            lease_expires_at_ms = NULL,
            completed_at_ms = ?,
            updated_at_ms = ?
        WHERE task_id = ?
      `).run(nowMs, nowMs, String(r.task_id));

      this.writeAudit(
        {
          ownerId: String(r.owner_id),
          action: 'task.expire',
          targetType: 'task',
          targetId: String(r.task_id),
          outcome: 'ok',
          detail: `Expired task targeting ${String(r.target_device_id)}`,
        },
        nowMs
      );

      if (this.supervisor && r.supervisor_task_id) {
        this.supervisor.markTaskTimedOut(
          String(r.supervisor_task_id),
          String(r.owner_id),
          'Cloud task expired before completion.'
        );
      }
    }
    return expiredRows.length;
  }

  sweepExpiredTasks(ownerId?: string, nowMs = Date.now()): number {
    return this.withImmediateTx(() => this.sweepExpiredTasksTx(ownerId ?? null, nowMs));
  }

  // -------------------------------------------------------------------------
  // Device registry
  // -------------------------------------------------------------------------

  registerDevice(
    ownerId: string,
    input: Partial<RegisterDeviceRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<DeviceRegistrationResult> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(input.deviceId)) {
      return {
        ok: false,
        status: 400,
        errorCode: 'BAD_REQUEST',
        error: 'deviceId must be 1–128 alphanumeric, underscore, or hyphen characters.',
      };
    }
    const deviceId = input.deviceId;
    if (typeof input.deviceType !== 'string' || !VALID_DEVICE_TYPE_SET.has(input.deviceType)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'deviceType must be web, windows, or android.' };
    }
    const displayName = String(input.displayName || '').trim().slice(0, 80);
    if (!displayName) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'displayName is required.' };
    }
    const appVersion = String(input.appVersion || '0.0.0').trim().slice(0, 32);
    const capabilities = sanitizeCapabilities(input.capabilities ?? []);
    if (!capabilities) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'One or more capabilities are invalid.' };
    }

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      const existing = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ?')
        .get(deviceId);

      let issuedCredential: string | undefined;

      if (existing) {
        if (String(existing.owner_id) !== ownerId) {
          this.writeAudit(
            {
              ownerId,
              actorDeviceId: deviceId,
              action: 'security.denied',
              targetType: 'device',
              targetId: deviceId,
              outcome: 'denied',
              detail: 'Attempted to register a deviceId owned by another account.',
            },
            nowMs
          );
          return {
            ok: false,
            status: 403,
            errorCode: 'FORBIDDEN',
            error: 'Device ID is already bound to a different owner.',
          };
        }
        if (String(existing.status) === 'revoked') {
          this.writeAudit(
            {
              ownerId,
              actorDeviceId: deviceId,
              action: 'security.denied',
              targetType: 'device',
              targetId: deviceId,
              outcome: 'denied',
              detail: 'Attempted to re-register a revoked device.',
            },
            nowMs
          );
          return {
            ok: false,
            status: 403,
            errorCode: 'DEVICE_REVOKED',
            error: 'This device has been revoked and cannot be re-registered. Use a new deviceId.',
          };
        }

        // Prevent account-only callers from impersonating or hijacking an existing device registration.
        const credCheck = this.verifyDeviceCredentialRow(
          existing,
          ownerId,
          deviceId,
          input.deviceCredential,
          nowMs,
          deviceId
        );
        if (!credCheck.ok) {
          return credCheck as ControlPlaneResult<never>;
        }

        db.prepare(`
          UPDATE jarvis_devices
          SET device_type = ?, display_name = ?, app_version = ?, capabilities_json = ?,
              online = 1, last_seen_at_ms = ?, updated_at_ms = ?
          WHERE device_id = ? AND owner_id = ?
        `).run(
          input.deviceType,
          displayName,
          appVersion,
          JSON.stringify(capabilities),
          nowMs,
          nowMs,
          deviceId,
          ownerId
        );
      } else {
        issuedCredential = makeDeviceCredential();
        db.prepare(`
          INSERT INTO jarvis_devices (
            device_id, owner_id, device_type, display_name, app_version,
            capabilities_json, status, online, credential_hash, credential_version,
            credential_issued_at_ms, last_seen_at_ms, registered_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, 1, ?, ?, ?, ?)
        `).run(
          deviceId,
          ownerId,
          input.deviceType,
          displayName,
          appVersion,
          JSON.stringify(capabilities),
          sha256Hex(issuedCredential),
          nowMs,
          nowMs,
          nowMs,
          nowMs
        );
      }

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: 'device.register',
          targetType: 'device',
          targetId: deviceId,
          outcome: 'ok',
          detail: `${input.deviceType} (${appVersion}) caps=${capabilities.length} credIssued=${Boolean(issuedCredential)}`,
        },
        nowMs
      );

      const saved = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?')
        .get(deviceId, ownerId)!;
      return {
        ok: true,
        status: existing ? 200 : 201,
        data: {
          device: this.rowToDevice(saved, nowMs),
          deviceCredential: issuedCredential,
          credentialIssued: Boolean(issuedCredential),
        },
      };
    });
  }

  rotateDeviceCredential(
    ownerId: string,
    deviceId: string,
    reason = 'Owner requested credential rotation.',
    nowMs = Date.now()
  ): ControlPlaneResult<RotateDeviceCredentialResult> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(deviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid deviceId.' };
    }
    const db = this.requireDb();
    return this.withImmediateTx(() => {
      const existing = db.prepare('SELECT * FROM jarvis_devices WHERE device_id = ?').get(deviceId);
      if (!existing || String(existing.owner_id) !== ownerId) {
        return { ok: false, status: 404, errorCode: 'DEVICE_NOT_FOUND', error: 'Device not found.' };
      }
      if (String(existing.status) === 'revoked') {
        return { ok: false, status: 403, errorCode: 'DEVICE_REVOKED', error: 'Cannot rotate credential for a revoked device.' };
      }
      const migrated = !existing.credential_hash || String(existing.credential_hash).length === 0;
      const nextCredential = makeDeviceCredential();
      const nextVersion = Number(existing.credential_version || 0) + 1;

      db.prepare(`
        UPDATE jarvis_devices
        SET credential_hash = ?,
            credential_version = ?,
            credential_issued_at_ms = COALESCE(credential_issued_at_ms, ?),
            credential_rotated_at_ms = ?,
            updated_at_ms = ?
        WHERE device_id = ? AND owner_id = ?
      `).run(sha256Hex(nextCredential), nextVersion, nowMs, nowMs, nowMs, deviceId, ownerId);

      // Immediately invalidate active leases previously claimed by this device.
      const leaseReset = db
        .prepare(`
          UPDATE jarvis_cloud_tasks
          SET state = 'QUEUED',
              stage = 'Lease invalidated by credential rotation',
              lease_token_hash = NULL,
              lease_expires_at_ms = NULL,
              claimed_by_device_id = NULL,
              updated_at_ms = ?
          WHERE owner_id = ?
            AND claimed_by_device_id = ?
            AND state IN ('CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL')
        `)
        .run(nowMs, ownerId, deviceId) as { changes?: number };

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: migrated ? 'device.credential_migrate' : 'device.credential_rotate',
          targetType: 'device',
          targetId: deviceId,
          outcome: 'ok',
          detail: `${String(reason).slice(0, 120)} (v${nextVersion}, invalidatedLeases=${leaseReset?.changes ?? 0})`,
        },
        nowMs
      );

      const updated = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?')
        .get(deviceId, ownerId)!;
      return {
        ok: true,
        status: 200,
        data: {
          device: this.rowToDevice(updated, nowMs),
          deviceCredential: nextCredential,
          invalidatedLeases: Number(leaseReset?.changes ?? 0),
          migrated,
        },
      };
    });
  }

  listDevices(ownerId: string, nowMs = Date.now()): ControlPlaneResult<RegisteredDeviceRecord[]> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT * FROM jarvis_devices WHERE owner_id = ? ORDER BY last_seen_at_ms DESC LIMIT 50')
      .all(ownerId);
    return {
      ok: true,
      status: 200,
      data: rows.map((r) => this.rowToDevice(r, nowMs)),
    };
  }

  getDevice(ownerId: string, deviceId: string, nowMs = Date.now()): RegisteredDeviceRecord | null {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?')
      .get(deviceId, ownerId);
    return row ? this.rowToDevice(row, nowMs) : null;
  }

  verifyActiveDeviceAccess(
    ownerId: string,
    deviceId: string,
    providedCredential: string | undefined,
    nowMs = Date.now()
  ): ControlPlaneResult<RegisteredDeviceRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(deviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid deviceId.' };
    }
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM jarvis_devices WHERE device_id = ?').get(deviceId);
    if (!row || String(row.owner_id) !== ownerId) {
      return { ok: false, status: 404, errorCode: 'DEVICE_NOT_FOUND', error: 'Device not found.' };
    }
    const credCheck = this.verifyDeviceCredentialRow(
      row,
      ownerId,
      deviceId,
      providedCredential,
      nowMs,
      deviceId
    );
    if (!credCheck.ok) {
      return credCheck as ControlPlaneResult<never>;
    }
    return { ok: true, status: 200, data: this.rowToDevice(row, nowMs) };
  }

  updateDevicePresence(
    ownerId: string,
    deviceId: string,
    input: UpdatePresenceRequest,
    nowMs = Date.now()
  ): ControlPlaneResult<RegisteredDeviceRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(deviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid deviceId.' };
    }
    const db = this.requireDb();
    return this.withImmediateTx(() => {
      const existing = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ?')
        .get(deviceId);
      if (!existing || String(existing.owner_id) !== ownerId) {
        return { ok: false, status: 404, errorCode: 'DEVICE_NOT_FOUND', error: 'Device not found.' };
      }
      if (String(existing.status) === 'revoked') {
        return { ok: false, status: 403, errorCode: 'DEVICE_REVOKED', error: 'Device has been revoked.' };
      }
      const credCheck = this.verifyDeviceCredentialRow(
        existing,
        ownerId,
        deviceId,
        input.deviceCredential,
        nowMs,
        deviceId
      );
      if (!credCheck.ok) {
        return credCheck as ControlPlaneResult<never>;
      }

      let nextCapsJson = String(existing.capabilities_json);
      if (input.capabilities !== undefined) {
        const caps = sanitizeCapabilities(input.capabilities);
        if (!caps) {
          return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid capabilities array.' };
        }
        nextCapsJson = JSON.stringify(caps);
      }
      const nextAppVersion =
        typeof input.appVersion === 'string' && input.appVersion.trim()
          ? input.appVersion.trim().slice(0, 32)
          : String(existing.app_version);
      const nextOnline = typeof input.online === 'boolean' ? (input.online ? 1 : 0) : 1;

      db.prepare(`
        UPDATE jarvis_devices
        SET online = ?, app_version = ?, capabilities_json = ?, last_seen_at_ms = ?, updated_at_ms = ?
        WHERE device_id = ? AND owner_id = ?
      `).run(nextOnline, nextAppVersion, nextCapsJson, nowMs, nowMs, deviceId, ownerId);

      const updated = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?')
        .get(deviceId, ownerId)!;
      return { ok: true, status: 200, data: this.rowToDevice(updated, nowMs) };
    });
  }

  revokeDevice(
    ownerId: string,
    deviceId: string,
    input: RevokeDeviceRequest = {},
    nowMs = Date.now()
  ): ControlPlaneResult<{ device: RegisteredDeviceRecord; releasedTasks: number }> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(deviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid deviceId.' };
    }
    const reason = String(input.reason || 'Revoked by account owner.').trim().slice(0, 240);
    const db = this.requireDb();
    return this.withImmediateTx(() => {
      const existing = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ?')
        .get(deviceId);
      if (!existing || String(existing.owner_id) !== ownerId) {
        return { ok: false, status: 404, errorCode: 'DEVICE_NOT_FOUND', error: 'Device not found.' };
      }

      db.prepare(`
        UPDATE jarvis_devices
        SET status = 'revoked', online = 0,
            credential_hash = NULL,
            credential_revoked_at_ms = COALESCE(credential_revoked_at_ms, ?),
            revoked_at_ms = COALESCE(revoked_at_ms, ?),
            revoked_reason = ?, updated_at_ms = ?
        WHERE device_id = ? AND owner_id = ?
      `).run(nowMs, nowMs, reason, nowMs, deviceId, ownerId);

      // Immediately invalidate active leases and cancel queued/active tasks targeting the revoked device.
      const impactedRows = db
        .prepare(`
          SELECT task_id, state, supervisor_task_id FROM jarvis_cloud_tasks
          WHERE owner_id = ?
            AND (target_device_id = ? OR claimed_by_device_id = ?)
            AND state IN ('QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL')
        `)
        .all(ownerId, deviceId, deviceId);

      for (const r of impactedRows) {
        db.prepare(`
          UPDATE jarvis_cloud_tasks
          SET state = 'CANCELLED',
              stage = 'Device revoked',
              error_code = 'DEVICE_REVOKED',
              error_message = 'Target or claiming device was revoked.',
              lease_token_hash = NULL,
              lease_expires_at_ms = NULL,
              cancelled_at_ms = ?,
              cancel_reason = ?,
              completed_at_ms = ?,
              updated_at_ms = ?
          WHERE task_id = ?
        `).run(nowMs, reason, nowMs, nowMs, String(r.task_id));

        if (this.supervisor && r.supervisor_task_id) {
          this.supervisor.confirmTaskCancelled(
            String(r.supervisor_task_id),
            ownerId,
            'Associated device was revoked.'
          );
        }
      }

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: deviceId,
          action: 'device.revoke',
          targetType: 'device',
          targetId: deviceId,
          outcome: 'ok',
          detail: `Revoked (${reason}); cancelled ${impactedRows.length} active task(s).`,
        },
        nowMs
      );

      const updated = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?')
        .get(deviceId, ownerId)!;
      return {
        ok: true,
        status: 200,
        data: { device: this.rowToDevice(updated, nowMs), releasedTasks: impactedRows.length },
      };
    });
  }

  // -------------------------------------------------------------------------
  // Cloud task lifecycle
  // -------------------------------------------------------------------------

  createTask(
    ownerId: string,
    input: Partial<CreateCloudTaskRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<CloudTaskRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(input.targetDeviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Valid targetDeviceId is required.' };
    }
    const createdByDeviceId = input.createdByDeviceId ? String(input.createdByDeviceId) : 'web-unspecified';
    if (input.createdByDeviceId && !isValidControlId(input.createdByDeviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid createdByDeviceId.' };
    }
    if (typeof input.taskType !== 'string' || !ALLOWED_CLOUD_TASK_TYPE_SET.has(input.taskType)) {
      return {
        ok: false,
        status: 400,
        errorCode: 'DISALLOWED_TASK_TYPE',
        error: `Task type "${String(input.taskType)}" is not allow-listed.`,
      };
    }
    const taskType = input.taskType as CloudTaskType;
    const validation = validateCloudTaskPayload(taskType, input.payload ?? {});
    if (!validation.ok || !validation.sanitized) {
      this.writeAudit(
        {
          ownerId,
          actorDeviceId: createdByDeviceId,
          action: 'security.denied',
          targetType: 'task',
          targetId: 'rejected',
          outcome: 'denied',
          detail: `${taskType}: ${validation.error || 'Invalid payload'}`,
        },
        nowMs
      );
      return {
        ok: false,
        status: 400,
        errorCode: validation.errorCode ?? 'INVALID_PAYLOAD',
        error: validation.error ?? 'Invalid task payload.',
      };
    }

    let idempotencyKey: string | null = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== '') {
      if (!isValidControlId(input.idempotencyKey)) {
        return {
          ok: false,
          status: 400,
          errorCode: 'BAD_REQUEST',
          error: 'idempotencyKey must be 1–128 alphanumeric, underscore, or hyphen characters.',
        };
      }
      idempotencyKey = input.idempotencyKey;
    }

    const ttlMs = clamp(
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) ? input.ttlMs : DEFAULT_TASK_TTL_MS,
      MIN_TASK_TTL_MS,
      MAX_TASK_TTL_MS
    );

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      this.sweepExpiredTasksTx(ownerId, nowMs);

      // Idempotency deduplication scoped per authenticated owner.
      if (idempotencyKey) {
        const dup = db
          .prepare('SELECT * FROM jarvis_cloud_tasks WHERE owner_id = ? AND idempotency_key = ?')
          .get(ownerId, idempotencyKey);
        if (dup) {
          return {
            ok: true,
            status: 200,
            data: this.rowToTask(dup),
            idempotentReplay: true,
          };
        }
      }

      // If caller provided a registered createdByDeviceId, verify ownership & active status.
      if (input.createdByDeviceId) {
        const creator = db
          .prepare('SELECT * FROM jarvis_devices WHERE device_id = ?')
          .get(input.createdByDeviceId);
        if (creator) {
          if (String(creator.owner_id) !== ownerId) {
            return { ok: false, status: 403, errorCode: 'FORBIDDEN', error: 'Creator device belongs to another owner.' };
          }
          if (String(creator.status) === 'revoked') {
            return { ok: false, status: 403, errorCode: 'DEVICE_REVOKED', error: 'Creator device has been revoked.' };
          }
        }
      }

      const targetRow = db
        .prepare('SELECT * FROM jarvis_devices WHERE device_id = ?')
        .get(input.targetDeviceId);
      if (!targetRow || String(targetRow.owner_id) !== ownerId) {
        return {
          ok: false,
          status: 404,
          errorCode: 'DEVICE_NOT_FOUND',
          error: 'Target device not found for this account.',
        };
      }
      const target = this.rowToDevice(targetRow, nowMs);
      if (target.status === 'revoked') {
        return {
          ok: false,
          status: 403,
          errorCode: 'DEVICE_REVOKED',
          error: 'Target device has been revoked.',
        };
      }
      const neededCap = requiredCapabilityForTaskType(taskType);
      if (neededCap && !target.capabilities.includes(neededCap)) {
        return {
          ok: false,
          status: 400,
          errorCode: 'CAPABILITY_MISSING',
          error: `Target device does not advertise required capability "${neededCap}".`,
        };
      }

      // Server enforces local approval requirement; client cannot downgrade it to false.
      const requiresLocalApproval =
        LOCAL_APPROVAL_TASK_TYPES.has(taskType) || input.requiresLocalApproval === true;
      const approvalState: CloudTaskApprovalState = requiresLocalApproval
        ? 'pending_local_approval'
        : 'not_required';
      const approvalPrompt = requiresLocalApproval
        ? String(input.approvalPrompt || `Approve ${taskType} on ${target.displayName} locally before execution.`).slice(
            0,
            240
          )
        : null;

      const taskId = makeTaskId();
      const expiresAtMs = nowMs + ttlMs;

      db.prepare(`
        INSERT INTO jarvis_cloud_tasks (
          task_id, owner_id, created_by_device_id, target_device_id, task_type, state,
          payload_json, idempotency_key, requires_local_approval, approval_state,
          approval_prompt, progress_pct, stage, attempt_count, max_attempts,
          created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, 0, 'Queued', 0, ?, ?, ?, ?)
      `).run(
        taskId,
        ownerId,
        createdByDeviceId,
        target.deviceId,
        taskType,
        JSON.stringify(validation.sanitized),
        idempotencyKey,
        requiresLocalApproval ? 1 : 0,
        approvalState,
        approvalPrompt,
        DEFAULT_MAX_ATTEMPTS,
        nowMs,
        nowMs,
        expiresAtMs
      );

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: createdByDeviceId,
          action: 'task.create',
          targetType: 'task',
          targetId: taskId,
          outcome: 'ok',
          detail: `${taskType} -> ${target.deviceId} localApproval=${requiresLocalApproval}`,
        },
        nowMs
      );

      const saved = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      return { ok: true, status: 201, data: this.rowToTask(saved) };
    });
  }

  listTasks(
    ownerId: string,
    opts?: { targetDeviceId?: string; state?: string; limit?: number },
    nowMs = Date.now()
  ): ControlPlaneResult<CloudTaskRecord[]> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    const db = this.requireDb();
    this.sweepExpiredTasks(ownerId, nowMs);

    const conditions: string[] = ['owner_id = ?'];
    const params: unknown[] = [ownerId];
    if (opts?.targetDeviceId && isValidControlId(opts.targetDeviceId)) {
      conditions.push('target_device_id = ?');
      params.push(opts.targetDeviceId);
    }
    if (opts?.state) {
      if (opts.state === 'ACTIVE') {
        conditions.push("state IN ('QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL')");
      } else {
        conditions.push('state = ?');
        params.push(opts.state);
      }
    }
    const lim = clamp(opts?.limit ?? 50, 1, MAX_TASKS_RETURNED);
    params.push(lim);

    const rows = db
      .prepare(`SELECT * FROM jarvis_cloud_tasks WHERE ${conditions.join(' AND ')} ORDER BY created_at_ms DESC LIMIT ?`)
      .all(...params);
    return { ok: true, status: 200, data: rows.map((r) => this.rowToTask(r)) };
  }

  getTask(ownerId: string, taskId: string, nowMs = Date.now()): ControlPlaneResult<CloudTaskRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid taskId.' };
    }
    this.sweepExpiredTasks(ownerId, nowMs);
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ? AND owner_id = ?')
      .get(taskId, ownerId);
    if (!row) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };
    }
    return { ok: true, status: 200, data: this.rowToTask(row) };
  }

  claimTask(
    ownerId: string,
    taskId: string,
    input: Partial<ClaimCloudTaskRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<CloudTaskClaimResult> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId) || !isValidControlId(input.deviceId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Valid taskId and deviceId are required.' };
    }
    const leaseDurationMs = clamp(
      typeof input.leaseDurationMs === 'number' && Number.isFinite(input.leaseDurationMs)
        ? input.leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS,
      MIN_LEASE_DURATION_MS,
      MAX_LEASE_DURATION_MS
    );

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      this.sweepExpiredTasksTx(ownerId, nowMs);

      const deviceRow = db.prepare('SELECT * FROM jarvis_devices WHERE device_id = ?').get(input.deviceId);
      if (!deviceRow || String(deviceRow.owner_id) !== ownerId) {
        return { ok: false, status: 403, errorCode: 'DEVICE_NOT_FOUND', error: 'Claiming device not found.' };
      }
      const credCheck = this.verifyDeviceCredentialRow(
        deviceRow,
        ownerId,
        input.deviceId!,
        input.deviceCredential,
        nowMs,
        taskId
      );
      if (!credCheck.ok) {
        return credCheck as ControlPlaneResult<never>;
      }

      const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId);
      if (!row || String(row.owner_id) !== ownerId) {
        return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };
      }
      if (String(row.target_device_id) !== input.deviceId) {
        this.writeAudit(
          {
            ownerId,
            actorDeviceId: input.deviceId,
            action: 'security.denied',
            targetType: 'task',
            targetId: taskId,
            outcome: 'denied',
            detail: `Device ${input.deviceId} is not target ${String(row.target_device_id)}.`,
          },
          nowMs
        );
        return { ok: false, status: 403, errorCode: 'FORBIDDEN', error: 'Task is not assigned to this device.' };
      }

      const currentState = String(row.state) as CloudTaskState;
      if (TERMINAL_CLOUD_TASK_STATES.has(currentState)) {
        return {
          ok: false,
          status: 409,
          errorCode: currentState === 'EXPIRED' ? 'TASK_EXPIRED' : 'CONFLICT',
          error: `Task is already in terminal state ${currentState}.`,
        };
      }

      const leaseExp = row.lease_expires_at_ms != null ? Number(row.lease_expires_at_ms) : 0;
      const leaseExpired =
        currentState !== 'QUEUED' && leaseExp > 0 && nowMs >= leaseExp;

      if (currentState !== 'QUEUED' && !leaseExpired) {
        return {
          ok: false,
          status: 409,
          errorCode: 'CONFLICT',
          error: `Task is already claimed (${currentState}) with an active lease.`,
        };
      }

      const nextAttempts = Number(row.attempt_count || 0) + 1;
      const maxAttempts = Number(row.max_attempts || DEFAULT_MAX_ATTEMPTS);
      if (nextAttempts > maxAttempts) {
        db.prepare(`
          UPDATE jarvis_cloud_tasks
          SET state = 'FAILED', stage = 'Max attempts exceeded', error_code = 'LEASE_EXPIRED',
              error_message = 'Task exceeded maximum claim attempts.',
              lease_token_hash = NULL, lease_expires_at_ms = NULL,
              completed_at_ms = ?, updated_at_ms = ?
          WHERE task_id = ?
        `).run(nowMs, nowMs, taskId);
        return {
          ok: false,
          status: 409,
          errorCode: 'LEASE_EXPIRED',
          error: 'Task exceeded maximum claim attempts.',
        };
      }

      const leaseToken = makeLeaseToken();
      const leaseHash = sha256Hex(leaseToken);
      const leaseExpiresAtMs = Math.min(nowMs + leaseDurationMs, Number(row.expires_at_ms));

      // Atomic conditional update ensures duplicate concurrent claims never succeed.
      const updateResult = db
        .prepare(`
          UPDATE jarvis_cloud_tasks
          SET state = 'CLAIMED',
              claimed_by_device_id = ?,
              lease_token_hash = ?,
              lease_expires_at_ms = ?,
              attempt_count = ?,
              claimed_at_ms = COALESCE(claimed_at_ms, ?),
              stage = 'Claimed by target device',
              updated_at_ms = ?
          WHERE task_id = ? AND owner_id = ?
            AND (state = 'QUEUED' OR (lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?))
        `)
        .run(input.deviceId, leaseHash, leaseExpiresAtMs, nextAttempts, nowMs, nowMs, taskId, ownerId, nowMs) as {
        changes?: number;
      };

      if (!updateResult || updateResult.changes !== 1) {
        return { ok: false, status: 409, errorCode: 'CONFLICT', error: 'Task was claimed by another worker.' };
      }

      // Refresh claiming device presence timestamp
      db.prepare('UPDATE jarvis_devices SET online = 1, last_seen_at_ms = ?, updated_at_ms = ? WHERE device_id = ?')
        .run(nowMs, nowMs, input.deviceId);

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: input.deviceId,
          action: 'task.claim',
          targetType: 'task',
          targetId: taskId,
          outcome: 'ok',
          detail: leaseExpired ? `Reclaimed after expired lease (attempt ${nextAttempts})` : `Attempt ${nextAttempts}`,
        },
        nowMs
      );

      const claimed = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      return {
        ok: true,
        status: 200,
        data: { task: this.rowToTask(claimed), leaseToken, leaseExpiresAtMs },
      };
    });
  }

  private verifyActiveLease(
    row: Record<string, unknown>,
    ownerId: string,
    deviceId: string,
    leaseToken: string,
    nowMs: number,
    deviceCredential?: string
  ): { ok: true } | ControlPlaneResult<never> {
    if (String(row.owner_id) !== ownerId) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };
    }
    const db = this.requireDb();
    const dev = db.prepare('SELECT * FROM jarvis_devices WHERE device_id = ? AND owner_id = ?').get(deviceId, ownerId);
    if (!dev) {
      return { ok: false, status: 403, errorCode: 'DEVICE_NOT_FOUND', error: 'Device not found.' };
    }
    const credCheck = this.verifyDeviceCredentialRow(
      dev,
      ownerId,
      deviceId,
      deviceCredential,
      nowMs,
      String(row.task_id || deviceId)
    );
    if (!credCheck.ok) {
      return credCheck;
    }
    const state = String(row.state) as CloudTaskState;
    if (TERMINAL_CLOUD_TASK_STATES.has(state)) {
      return { ok: false, status: 409, errorCode: state === 'CANCELLED' ? 'TASK_CANCELLED' : 'CONFLICT', error: `Task is ${state}.` };
    }
    if (String(row.claimed_by_device_id || '') !== deviceId) {
      return { ok: false, status: 403, errorCode: 'LEASE_INVALID', error: 'Lease belongs to a different device.' };
    }
    const storedHash = String(row.lease_token_hash || '');
    if (!leaseToken || !timingSafeHexEqual(storedHash, sha256Hex(leaseToken))) {
      return { ok: false, status: 403, errorCode: 'LEASE_INVALID', error: 'Invalid lease token.' };
    }
    const leaseExp = Number(row.lease_expires_at_ms || 0);
    if (!leaseExp || nowMs >= leaseExp) {
      return { ok: false, status: 409, errorCode: 'LEASE_EXPIRED', error: 'Lease has expired.' };
    }
    return { ok: true };
  }

  renewLease(
    ownerId: string,
    taskId: string,
    input: Partial<RenewLeaseRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<{ task: CloudTaskRecord; leaseExpiresAtMs: number }> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId) || !isValidControlId(input.deviceId) || !input.leaseToken) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'taskId, deviceId, and leaseToken are required.' };
    }
    const leaseDurationMs = clamp(
      typeof input.leaseDurationMs === 'number' && Number.isFinite(input.leaseDurationMs)
        ? input.leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS,
      MIN_LEASE_DURATION_MS,
      MAX_LEASE_DURATION_MS
    );

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      this.sweepExpiredTasksTx(ownerId, nowMs);
      const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId);
      if (!row) return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };

      const check = this.verifyActiveLease(row, ownerId, input.deviceId!, input.leaseToken!, nowMs, input.deviceCredential);
      if (!check.ok) return check as ControlPlaneResult<never>;

      const leaseExpiresAtMs = Math.min(nowMs + leaseDurationMs, Number(row.expires_at_ms));
      db.prepare('UPDATE jarvis_cloud_tasks SET lease_expires_at_ms = ?, updated_at_ms = ? WHERE task_id = ?')
        .run(leaseExpiresAtMs, nowMs, taskId);
      db.prepare('UPDATE jarvis_devices SET online = 1, last_seen_at_ms = ?, updated_at_ms = ? WHERE device_id = ?')
        .run(nowMs, nowMs, input.deviceId);

      const updated = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      return { ok: true, status: 200, data: { task: this.rowToTask(updated), leaseExpiresAtMs } };
    });
  }

  acknowledgeTask(
    ownerId: string,
    taskId: string,
    input: Partial<AckCloudTaskRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<CloudTaskRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId) || !isValidControlId(input.deviceId) || !input.leaseToken) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'taskId, deviceId, and leaseToken are required.' };
    }

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      this.sweepExpiredTasksTx(ownerId, nowMs);
      const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId);
      if (!row) return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };

      const check = this.verifyActiveLease(row, ownerId, input.deviceId!, input.leaseToken!, nowMs, input.deviceCredential);
      if (!check.ok) return check as ControlPlaneResult<never>;

      const requiresLocalApproval = Number(row.requires_local_approval || 0) === 1;
      const currentApprovalState = String(row.approval_state || 'not_required') as CloudTaskApprovalState;
      const nextState: CloudTaskState =
        requiresLocalApproval && currentApprovalState !== 'approved_locally'
          ? 'WAITING_FOR_APPROVAL'
          : 'RUNNING';
      const nextStage =
        input.stage
          ? String(input.stage).slice(0, 120)
          : nextState === 'WAITING_FOR_APPROVAL'
            ? 'Waiting for local device approval'
            : 'Running on target device';
      const supId = input.supervisorTaskId && isValidControlId(input.supervisorTaskId)
        ? input.supervisorTaskId
        : row.supervisor_task_id ?? null;

      db.prepare(`
        UPDATE jarvis_cloud_tasks
        SET state = ?, stage = ?, supervisor_task_id = ?,
            started_at_ms = COALESCE(started_at_ms, ?), updated_at_ms = ?
        WHERE task_id = ?
      `).run(nextState, nextStage, supId, nowMs, nowMs, taskId);

      this.writeAudit(
        {
          ownerId,
          actorDeviceId: input.deviceId,
          action: 'task.ack',
          targetType: 'task',
          targetId: taskId,
          outcome: 'ok',
          detail: `state=${nextState}${supId ? ` supervisor=${String(supId)}` : ''}`,
        },
        nowMs
      );

      const updated = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      return { ok: true, status: 200, data: this.rowToTask(updated) };
    });
  }

  updateTaskProgress(
    ownerId: string,
    taskId: string,
    input: Partial<UpdateCloudTaskProgressRequest>,
    nowMs = Date.now()
  ): ControlPlaneResult<CloudTaskRecord> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId) || !isValidControlId(input.deviceId) || !input.leaseToken) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'taskId, deviceId, and leaseToken are required.' };
    }

    const db = this.requireDb();
    return this.withImmediateTx(() => {
      this.sweepExpiredTasksTx(ownerId, nowMs);
      const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId);
      if (!row) return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };

      const check = this.verifyActiveLease(row, ownerId, input.deviceId!, input.leaseToken!, nowMs, input.deviceCredential);
      if (!check.ok) return check as ControlPlaneResult<never>;

      const requiresLocalApproval = Number(row.requires_local_approval || 0) === 1;
      let approvalState = String(row.approval_state || 'not_required') as CloudTaskApprovalState;

      const allowedApprovalStates = new Set<string>([
        'not_required',
        'pending_local_approval',
        'approved_locally',
        'denied_locally',
      ]);
      if (input.approvalState !== undefined) {
        if (!allowedApprovalStates.has(input.approvalState)) {
          return {
            ok: false,
            status: 400,
            errorCode: 'BAD_REQUEST',
            error: `Invalid approvalState "${String(input.approvalState)}".`,
          };
        }
        approvalState = input.approvalState;
      }

      const allowedProgressStates = new Set<string>([
        'RUNNING',
        'WAITING_FOR_APPROVAL',
        'COMPLETED',
        'FAILED',
      ]);
      if (input.state !== undefined && !allowedProgressStates.has(input.state)) {
        return {
          ok: false,
          status: 400,
          errorCode: 'BAD_REQUEST',
          error: `Invalid progress state "${String(input.state)}".`,
        };
      }
      let nextState = (input.state ?? String(row.state)) as CloudTaskState;

      // Enforce local approval invariant: cannot enter RUNNING/COMPLETED if approval denied or missing.
      if (requiresLocalApproval && (nextState === 'RUNNING' || nextState === 'COMPLETED')) {
        if (approvalState === 'denied_locally') {
          nextState = 'FAILED';
        } else if (approvalState !== 'approved_locally') {
          return {
            ok: false,
            status: 403,
            errorCode: 'APPROVAL_REQUIRED',
            error: 'Local approval on the target Windows device is required before execution.',
          };
        }
      }

      const progressPct =
        typeof input.progressPct === 'number' && Number.isFinite(input.progressPct)
          ? clamp(input.progressPct, 0, 100)
          : nextState === 'COMPLETED'
            ? 100
            : Number(row.progress_pct || 0);
      const stage = input.stage ? String(input.stage).slice(0, 120) : String(row.stage || '');
      const resultSummary = input.resultSummary
        ? redactAuditDetail(String(input.resultSummary))
        : row.result_summary != null
          ? String(row.result_summary)
          : null;
      const errorCode =
        nextState === 'FAILED' && approvalState === 'denied_locally'
          ? 'APPROVAL_DENIED'
          : input.errorCode ?? (row.error_code != null ? String(row.error_code) : null);
      const errorMessage =
        nextState === 'FAILED' && approvalState === 'denied_locally'
          ? 'User denied local approval on target device.'
          : input.errorMessage
            ? redactAuditDetail(String(input.errorMessage))
            : row.error_message != null
              ? String(row.error_message)
              : null;
      const supId =
        input.supervisorTaskId && isValidControlId(input.supervisorTaskId)
          ? input.supervisorTaskId
          : row.supervisor_task_id ?? null;

      const isTerminal = TERMINAL_CLOUD_TASK_STATES.has(nextState);
      db.prepare(`
        UPDATE jarvis_cloud_tasks
        SET state = ?,
            approval_state = ?,
            approval_prompt = COALESCE(?, approval_prompt),
            progress_pct = ?,
            stage = ?,
            result_summary = ?,
            error_code = ?,
            error_message = ?,
            supervisor_task_id = ?,
            started_at_ms = CASE WHEN ? = 'RUNNING' THEN COALESCE(started_at_ms, ?) ELSE started_at_ms END,
            completed_at_ms = CASE WHEN ? THEN ? ELSE completed_at_ms END,
            lease_token_hash = CASE WHEN ? THEN NULL ELSE lease_token_hash END,
            lease_expires_at_ms = CASE WHEN ? THEN NULL ELSE lease_expires_at_ms END,
            updated_at_ms = ?
        WHERE task_id = ?
      `).run(
        nextState,
        approvalState,
        input.approvalPrompt ? String(input.approvalPrompt).slice(0, 240) : null,
        progressPct,
        stage,
        resultSummary ?? null,
        errorCode,
        errorMessage ?? null,
        supId,
        nextState,
        nowMs,
        isTerminal ? 1 : 0,
        nowMs,
        isTerminal ? 1 : 0,
        isTerminal ? 1 : 0,
        nowMs,
        taskId
      );

      // Keep existing TaskSupervisor synchronized when attached.
      if (this.supervisor && supId) {
        const supIdStr = String(supId);
        if (nextState === 'RUNNING') {
          this.supervisor.updateTaskProgress(supIdStr, { state: 'running', progressPct, stage }, ownerId);
        } else if (nextState === 'WAITING_FOR_APPROVAL') {
          this.supervisor.updateTaskProgress(
            supIdStr,
            {
              state: 'waiting_for_approval',
              progressPct,
              stage,
              approvalPrompt: input.approvalPrompt,
            },
            ownerId
          );
        } else if (nextState === 'COMPLETED') {
          this.supervisor.completeTask(supIdStr, ownerId, resultSummary || 'Completed');
        } else if (nextState === 'FAILED') {
          this.supervisor.failTask(supIdStr, ownerId, errorMessage || 'Task failed');
        }
      }

      const auditAction =
        nextState === 'COMPLETED'
          ? 'task.complete'
          : nextState === 'FAILED'
            ? 'task.fail'
            : input.approvalState
              ? 'task.approval_state'
              : 'task.progress';
      this.writeAudit(
        {
          ownerId,
          actorDeviceId: input.deviceId,
          action: auditAction,
          targetType: 'task',
          targetId: taskId,
          outcome: nextState === 'FAILED' ? 'error' : 'ok',
          detail: `state=${nextState} pct=${progressPct} approval=${approvalState}`,
        },
        nowMs
      );

      const updated = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      return { ok: true, status: 200, data: this.rowToTask(updated) };
    });
  }

  async cancelTask(
    ownerId: string,
    taskId: string,
    input: Partial<CancelCloudTaskRequest> = {},
    nowMs = Date.now()
  ): Promise<ControlPlaneResult<CloudTaskRecord>> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    if (!isValidControlId(taskId)) {
      return { ok: false, status: 400, errorCode: 'BAD_REQUEST', error: 'Invalid taskId.' };
    }
    const reason = String(input.reason || 'Cancelled by user.').trim().slice(0, 240);
    const actorDeviceId = input.deviceId && isValidControlId(input.deviceId) ? input.deviceId : undefined;

    const db = this.requireDb();
    let supervisorTaskIdToCancel: string | null = null;
    let cancelledRecord: CloudTaskRecord | null = null;

    const txResult = this.withImmediateTx<ControlPlaneResult<CloudTaskRecord>>(() => {
      const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ? AND owner_id = ?').get(taskId, ownerId);
      if (!row) return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };

      const state = String(row.state) as CloudTaskState;
      if (TERMINAL_CLOUD_TASK_STATES.has(state)) {
        return { ok: true, status: 200, data: this.rowToTask(row) };
      }

      supervisorTaskIdToCancel = row.supervisor_task_id != null ? String(row.supervisor_task_id) : null;

      db.prepare(`
        UPDATE jarvis_cloud_tasks
        SET state = 'CANCELLED',
            stage = 'Cancelled',
            error_code = 'TASK_CANCELLED',
            cancel_requested_by_device_id = ?,
            cancel_reason = ?,
            cancelled_at_ms = ?,
            completed_at_ms = ?,
            lease_token_hash = NULL,
            lease_expires_at_ms = NULL,
            updated_at_ms = ?
        WHERE task_id = ? AND owner_id = ?
      `).run(actorDeviceId ?? null, reason, nowMs, nowMs, nowMs, taskId, ownerId);

      this.writeAudit(
        {
          ownerId,
          actorDeviceId,
          action: 'task.cancel',
          targetType: 'task',
          targetId: taskId,
          outcome: 'ok',
          detail: reason,
        },
        nowMs
      );

      const updated = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
      cancelledRecord = this.rowToTask(updated);
      return { ok: true, status: 200, data: cancelledRecord };
    });

    if (txResult.ok && supervisorTaskIdToCancel && this.supervisor) {
      await this.supervisor.cancelTask(supervisorTaskIdToCancel, ownerId, reason);
    }

    return txResult;
  }

  /**
   * Forward a claimed cloud task into the existing Phase 1C TaskSupervisor.
   * Does NOT create a second supervisor and NEVER bypasses local approval.
   */
  attachClaimedTaskToSupervisor(
    ownerId: string,
    taskId: string,
    deviceId: string,
    leaseToken: string,
    nowMs = Date.now(),
    deviceCredential?: string
  ): ControlPlaneResult<{ cloudTask: CloudTaskRecord; supervisorTaskId: string }> {
    if (!this.supervisor) {
      return {
        ok: false,
        status: 500,
        errorCode: 'SUPERVISOR_ERROR',
        error: 'TaskSupervisor is not attached to ControlPlaneEngine.',
      };
    }
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId);
    if (!row) return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Task not found.' };

    const check = this.verifyActiveLease(row, ownerId, deviceId, leaseToken, nowMs, deviceCredential);
    if (!check.ok) return check as ControlPlaneResult<never>;

    const task = this.rowToTask(row);
    if (task.supervisorTaskId) {
      return { ok: true, status: 200, data: { cloudTask: task, supervisorTaskId: task.supervisorTaskId } };
    }

    const module =
      task.taskType.startsWith('desktop.') ||
      task.taskType.startsWith('browser.') ||
      task.taskType === 'perception.snapshot'
        ? 'desktop-hands'
        : 'task-control';
    const initialState = task.requiresLocalApproval && task.approvalState !== 'approved_locally'
      ? 'waiting_for_approval'
      : 'queued';

    const supTask = this.supervisor.startTask({
      ownerId,
      name: `Cloud: ${task.taskType} (${task.targetDeviceId})`,
      module,
      capabilityId: task.taskType,
      state: initialState,
      stage:
        initialState === 'waiting_for_approval'
          ? 'Waiting for local approval'
          : 'Queued for local provider',
      cancellable: true,
      idempotent: task.taskType === 'task.status_ping' || task.taskType === 'windows.health_check',
      requiresExternalAck: task.taskType.startsWith('desktop.') || task.taskType.startsWith('browser.'),
      externalRefId: task.taskId,
      source: 'api',
      approvalPrompt: task.approvalPrompt,
      metadata: {
        cloudTaskId: task.taskId,
        targetDeviceId: task.targetDeviceId,
        createdByDeviceId: task.createdByDeviceId,
      },
    });

    db.prepare('UPDATE jarvis_cloud_tasks SET supervisor_task_id = ?, updated_at_ms = ? WHERE task_id = ?')
      .run(supTask.id, nowMs, taskId);

    this.writeAudit(
      {
        ownerId,
        actorDeviceId: deviceId,
        action: 'task.supervisor_attach',
        targetType: 'task',
        targetId: taskId,
        outcome: 'ok',
        detail: `Attached to TaskSupervisor ${supTask.id} (${initialState})`,
      },
      nowMs
    );

    const updated = db.prepare('SELECT * FROM jarvis_cloud_tasks WHERE task_id = ?').get(taskId)!;
    return { ok: true, status: 200, data: { cloudTask: this.rowToTask(updated), supervisorTaskId: supTask.id } };
  }

  listAuditLogs(ownerId: string, limit = 50): ControlPlaneResult<ControlPlaneAuditRecord[]> {
    if (!ownerId) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    const db = this.requireDb();
    const lim = clamp(limit, 1, 200);
    const rows = db
      .prepare('SELECT * FROM jarvis_control_audit_logs WHERE owner_id = ? ORDER BY created_at_ms DESC LIMIT ?')
      .all(ownerId, lim);
    return {
      ok: true,
      status: 200,
      data: rows.map((r) => ({
        auditId: String(r.audit_id),
        ownerId: String(r.owner_id),
        actorDeviceId: r.actor_device_id != null ? String(r.actor_device_id) : undefined,
        action: String(r.action) as ControlPlaneAuditRecord['action'],
        targetType: String(r.target_type) as ControlPlaneAuditRecord['targetType'],
        targetId: String(r.target_id),
        outcome: String(r.outcome) as ControlPlaneAuditRecord['outcome'],
        detail: r.detail != null ? String(r.detail) : undefined,
        createdAtMs: Number(r.created_at_ms || 0),
      })),
    };
  }

  purgeOwnerData(
    ownerId: string,
    opts?: { retentionDays?: number }
  ): { deletedDevices: number; deletedTasks: number; anonymizedAuditLogs: number; prunedExpiredAuditLogs: number } {
    const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!cleanOwner.startsWith('fb:') || cleanOwner.length <= 3) {
      return { deletedDevices: 0, deletedTasks: 0, anonymizedAuditLogs: 0, prunedExpiredAuditLogs: 0 };
    }
    const db = this.requireDb();
    const configuredDays = Number(process.env.JARVIS_AUDIT_RETENTION_DAYS);
    const retentionDays =
      typeof opts?.retentionDays === 'number' && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 0
        ? opts.retentionDays
        : Number.isFinite(configuredDays) && configuredDays >= 0
          ? configuredDays
          : 90;
    const anonymizedOwner = `deleted:${crypto.createHash('sha256').update(cleanOwner).digest('hex').slice(0, 16)}`;
    const cutoffMs = Date.now() - Math.floor(retentionDays * 24 * 60 * 60 * 1000);

    db.exec('BEGIN IMMEDIATE');
    try {
      const tRes = db.prepare('DELETE FROM jarvis_cloud_tasks WHERE owner_id = ?').run(cleanOwner);
      const dRes = db.prepare('DELETE FROM jarvis_devices WHERE owner_id = ?').run(cleanOwner);
      const aRes = db
        .prepare(
          `UPDATE jarvis_control_audit_logs
           SET owner_id = ?, actor_device_id = NULL, target_id = 'redacted', detail = 'redacted_on_account_deletion'
           WHERE owner_id = ?`
        )
        .run(anonymizedOwner, cleanOwner);
      const pRes = db
        .prepare(`DELETE FROM jarvis_control_audit_logs WHERE owner_id LIKE 'deleted:%' AND created_at_ms < ?`)
        .run(cutoffMs);
      db.exec('COMMIT');
      return {
        deletedDevices: Number((dRes as { changes?: number })?.changes || 0),
        deletedTasks: Number((tRes as { changes?: number })?.changes || 0),
        anonymizedAuditLogs: Number((aRes as { changes?: number })?.changes || 0),
        prunedExpiredAuditLogs: Number((pRes as { changes?: number })?.changes || 0),
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
}

export const sharedControlPlane = new ControlPlaneEngine();
