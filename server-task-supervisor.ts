/**
 * Jarvis Universal Task Supervisor (Phase 1C)
 *
 * Single central lifecycle manager for active and historical tasks across
 * Desktop Hands, Video Studio, Media Engine, Publishing, and Control Ops.
 *
 * Design guarantees:
 * - Explicit lifecycle states: queued, starting, running, waiting_for_approval,
 *   cancelling, cancelled, completed, failed, timed_out, blocked.
 * - Never falsely reports `cancelled` before terminal state confirmation.
 *   Tasks that require an external/client-bridge ack transition to `cancelling`
 *   until confirmed via `confirmTaskCancelled()` or `failTask()`.
 * - Reuses the existing `data/jarvis_skills.db` SQLite database non-destructively
 *   (CREATE TABLE IF NOT EXISTS jarvis_tasks) without creating a new database or
 *   altering `skills` / `execution_history`.
 * - On restart, any previously non-terminal task is marked `failed` with
 *   `interruptedByRestart = true`. Non-idempotent desktop actions are NEVER
 *   auto-replayed after crash/restart.
 */

import crypto from 'node:crypto';
import type { CapabilityModule } from './server-capability-registry.ts';

export type JarvisTaskState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting_for_approval'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'blocked';

export const TERMINAL_TASK_STATES: ReadonlySet<JarvisTaskState> = new Set([
  'cancelled',
  'completed',
  'failed',
  'timed_out',
]);

export const ACTIVE_TASK_STATES: ReadonlySet<JarvisTaskState> = new Set([
  'queued',
  'starting',
  'running',
  'waiting_for_approval',
  'cancelling',
]);

export interface JarvisTaskRecord {
  id: string;
  ownerId: string;
  name: string;
  module: CapabilityModule;
  capabilityId?: string;
  state: JarvisTaskState;
  stage: string;
  progressPct: number;
  paused: boolean;
  cancellable: boolean;
  idempotent: boolean;
  /** True when cancellation must be confirmed by an external executor (e.g. local Windows bridge). */
  requiresExternalAck: boolean;
  /** Optional executor reference (e.g. Python bridge run_id, media jobId, studio genJobId, publishing jobId). */
  externalRefId?: string;
  source: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  cancelRequestedAtMs?: number;
  cancelReason?: string;
  errorMessage?: string;
  resultSummary?: string;
  interruptedByRestart: boolean;
  quarantined: boolean;
  approvalPrompt?: string;
  metadata?: Record<string, unknown>;
}

export interface SqliteLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
}

export interface CancelHandlerOutcome {
  confirmed: boolean;
  pending?: boolean;
  alreadyTerminal?: boolean;
  terminalState?: 'cancelled' | 'completed' | 'failed';
  message: string;
}

export type TaskCancelHandler = (
  task: JarvisTaskRecord,
  reason: string
) => Promise<CancelHandlerOutcome> | CancelHandlerOutcome;

export interface CancelTaskResult {
  ok: boolean;
  alreadyTerminal?: boolean;
  alreadyCancelling?: boolean;
  pendingConfirmation?: boolean;
  message: string;
  task: JarvisTaskRecord | null;
}

export interface StartTaskInput {
  id?: string;
  ownerId: string;
  name: string;
  module: CapabilityModule;
  capabilityId?: string;
  state?: 'queued' | 'starting' | 'running' | 'waiting_for_approval' | 'blocked';
  stage?: string;
  progressPct?: number;
  cancellable?: boolean;
  idempotent?: boolean;
  requiresExternalAck?: boolean;
  externalRefId?: string;
  source?: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  approvalPrompt?: string;
  metadata?: Record<string, unknown>;
  onCancel?: TaskCancelHandler;
}

const MAX_IN_MEMORY_HISTORY = 250;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MAX_DB_ROWS = 1000;

function makeTaskId(): string {
  return `tsk-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function clampProgress(pct: number | undefined): number {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function safeJsonStringify(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    const s = JSON.stringify(value);
    return s.length > 8000 ? s.slice(0, 8000) : s;
  } catch {
    return null;
  }
}

function safeJsonParse(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const VALID_STATES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'running',
  'waiting_for_approval',
  'cancelling',
  'cancelled',
  'completed',
  'failed',
  'timed_out',
  'blocked',
]);

function rowToTask(row: Record<string, unknown>): JarvisTaskRecord {
  const rawState = String(row.state || 'failed');
  const state: JarvisTaskState = VALID_STATES.has(rawState)
    ? (rawState as JarvisTaskState)
    : 'failed';
  return {
    id: String(row.id),
    ownerId: String(row.owner_id || 'local'),
    name: String(row.name || 'Unnamed task'),
    module: String(row.module || 'task-control') as CapabilityModule,
    capabilityId: row.capability_id ? String(row.capability_id) : undefined,
    state,
    stage: String(row.stage || ''),
    progressPct: clampProgress(Number(row.progress_pct)),
    paused: Boolean(row.paused),
    cancellable: row.cancellable === undefined ? true : Boolean(row.cancellable),
    idempotent: Boolean(row.idempotent),
    requiresExternalAck: Boolean(row.requires_external_ack),
    externalRefId: row.external_ref_id ? String(row.external_ref_id) : undefined,
    source: (['chat', 'voice', 'api', 'ui', 'system'].includes(String(row.source))
      ? String(row.source)
      : 'system') as JarvisTaskRecord['source'],
    startedAtMs: Number(row.started_at_ms) || Date.now(),
    updatedAtMs: Number(row.updated_at_ms) || Date.now(),
    completedAtMs:
      row.completed_at_ms !== null && row.completed_at_ms !== undefined
        ? Number(row.completed_at_ms)
        : undefined,
    cancelRequestedAtMs:
      row.cancel_requested_at_ms !== null && row.cancel_requested_at_ms !== undefined
        ? Number(row.cancel_requested_at_ms)
        : undefined,
    cancelReason: row.cancel_reason ? String(row.cancel_reason) : undefined,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    resultSummary: row.result_summary ? String(row.result_summary) : undefined,
    interruptedByRestart: Boolean(row.interrupted_by_restart),
    quarantined: Boolean(row.quarantined),
    approvalPrompt: row.approval_prompt ? String(row.approval_prompt) : undefined,
    metadata: safeJsonParse(row.metadata_json),
  };
}

export class TaskSupervisor {
  private readonly tasks = new Map<string, JarvisTaskRecord>();
  private readonly cancelHandlers = new Map<string, TaskCancelHandler>();
  private readonly abortControllers = new Map<string, AbortController>();
  private db: SqliteLike | null = null;
  private initialized = false;
  private interruptedOnLastInit = 0;

  init(db: SqliteLike | null): { interruptedCount: number; persistenceMode: 'sqlite' | 'memory' } {
    this.db = db;
    this.tasks.clear();
    this.cancelHandlers.clear();
    this.abortControllers.clear();
    this.interruptedOnLastInit = 0;

    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS jarvis_tasks (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          name TEXT NOT NULL,
          module TEXT NOT NULL,
          capability_id TEXT,
          state TEXT NOT NULL,
          stage TEXT NOT NULL DEFAULT '',
          progress_pct INTEGER NOT NULL DEFAULT 0,
          paused INTEGER NOT NULL DEFAULT 0,
          cancellable INTEGER NOT NULL DEFAULT 1,
          idempotent INTEGER NOT NULL DEFAULT 0,
          requires_external_ack INTEGER NOT NULL DEFAULT 0,
          external_ref_id TEXT,
          source TEXT NOT NULL DEFAULT 'system',
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          cancel_requested_at_ms INTEGER,
          cancel_reason TEXT,
          error_message TEXT,
          result_summary TEXT,
          interrupted_by_restart INTEGER NOT NULL DEFAULT 0,
          quarantined INTEGER NOT NULL DEFAULT 0,
          approval_prompt TEXT,
          metadata_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_owner_state ON jarvis_tasks(owner_id, state);
        CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_updated ON jarvis_tasks(updated_at_ms DESC);
      `);

      // Recovery pass: mark any previously active tasks as interrupted (NEVER auto-replay!).
      const now = Date.now();
      const staleRows = this.db
        .prepare(
          `SELECT * FROM jarvis_tasks WHERE state IN ('queued','starting','running','waiting_for_approval','cancelling')`
        )
        .all();

      for (const row of staleRows) {
        const rec = rowToTask(row);
        const interruptedMsg = rec.idempotent
          ? 'Interrupted by server restart. Re-run manually if still needed.'
          : 'Interrupted by server restart. Non-idempotent action was NOT auto-replayed.';
        rec.state = 'failed';
        rec.paused = false;
        rec.stage = 'Interrupted by restart';
        rec.errorMessage = interruptedMsg;
        rec.interruptedByRestart = true;
        rec.updatedAtMs = now;
        rec.completedAtMs = now;
        this.persistTask(rec);
        this.tasks.set(rec.id, rec);
        this.interruptedOnLastInit += 1;
      }

      // Load recent history into memory cache
      const recentRows = this.db
        .prepare(`SELECT * FROM jarvis_tasks ORDER BY updated_at_ms DESC LIMIT ?`)
        .all(MAX_IN_MEMORY_HISTORY);
      for (const row of recentRows) {
        const rec = rowToTask(row);
        if (!this.tasks.has(rec.id)) {
          this.tasks.set(rec.id, rec);
        }
      }

      this.pruneHistory();
    }

    this.initialized = true;
    return {
      interruptedCount: this.interruptedOnLastInit,
      persistenceMode: this.db ? 'sqlite' : 'memory',
    };
  }

  getRestartRecoverySummary(): {
    initialized: boolean;
    persistenceMode: 'sqlite' | 'memory';
    interruptedCount: number;
  } {
    return {
      initialized: this.initialized,
      persistenceMode: this.db ? 'sqlite' : 'memory',
      interruptedCount: this.interruptedOnLastInit,
    };
  }

  private persistTask(task: JarvisTaskRecord): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT INTO jarvis_tasks (
            id, owner_id, name, module, capability_id, state, stage, progress_pct,
            paused, cancellable, idempotent, requires_external_ack, external_ref_id,
            source, started_at_ms, updated_at_ms, completed_at_ms, cancel_requested_at_ms,
            cancel_reason, error_message, result_summary, interrupted_by_restart,
            quarantined, approval_prompt, metadata_json
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?
          )
          ON CONFLICT(id) DO UPDATE SET
            state = excluded.state,
            stage = excluded.stage,
            progress_pct = excluded.progress_pct,
            paused = excluded.paused,
            cancellable = excluded.cancellable,
            requires_external_ack = excluded.requires_external_ack,
            external_ref_id = excluded.external_ref_id,
            updated_at_ms = excluded.updated_at_ms,
            completed_at_ms = excluded.completed_at_ms,
            cancel_requested_at_ms = excluded.cancel_requested_at_ms,
            cancel_reason = excluded.cancel_reason,
            error_message = excluded.error_message,
            result_summary = excluded.result_summary,
            interrupted_by_restart = excluded.interrupted_by_restart,
            quarantined = excluded.quarantined,
            approval_prompt = excluded.approval_prompt,
            metadata_json = excluded.metadata_json`
        )
        .run(
          task.id,
          task.ownerId,
          task.name.slice(0, 200),
          task.module,
          task.capabilityId ?? null,
          task.state,
          task.stage.slice(0, 300),
          clampProgress(task.progressPct),
          task.paused ? 1 : 0,
          task.cancellable ? 1 : 0,
          task.idempotent ? 1 : 0,
          task.requiresExternalAck ? 1 : 0,
          task.externalRefId ?? null,
          task.source,
          task.startedAtMs,
          task.updatedAtMs,
          task.completedAtMs ?? null,
          task.cancelRequestedAtMs ?? null,
          task.cancelReason ? task.cancelReason.slice(0, 400) : null,
          task.errorMessage ? task.errorMessage.slice(0, 600) : null,
          task.resultSummary ? task.resultSummary.slice(0, 600) : null,
          task.interruptedByRestart ? 1 : 0,
          task.quarantined ? 1 : 0,
          task.approvalPrompt ? task.approvalPrompt.slice(0, 400) : null,
          safeJsonStringify(task.metadata)
        );
    } catch {
      // Never crash task execution if persistence write fails; keep in-memory state honest.
    }
  }

  private trimMemory(): void {
    if (this.tasks.size <= MAX_IN_MEMORY_HISTORY) return;
    const sorted = Array.from(this.tasks.values()).sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    for (const item of sorted) {
      if (this.tasks.size <= MAX_IN_MEMORY_HISTORY) break;
      if (TERMINAL_TASK_STATES.has(item.state)) {
        this.tasks.delete(item.id);
        this.cancelHandlers.delete(item.id);
        this.abortControllers.delete(item.id);
      }
    }
  }

  pruneHistory(): number {
    if (!this.db) return 0;
    try {
      const cutoff = Date.now() - RETENTION_MS;
      const before = this.db.prepare(`SELECT COUNT(*) AS cnt FROM jarvis_tasks`).get();
      this.db
        .prepare(
          `DELETE FROM jarvis_tasks
           WHERE state IN ('cancelled','completed','failed','timed_out')
             AND updated_at_ms < ?`
        )
        .run(cutoff);
      // Enforce max row cap on terminal rows
      this.db
        .prepare(
          `DELETE FROM jarvis_tasks
           WHERE id IN (
             SELECT id FROM jarvis_tasks
             WHERE state IN ('cancelled','completed','failed','timed_out')
             ORDER BY updated_at_ms DESC
             LIMIT -1 OFFSET ?
           )`
        )
        .run(MAX_DB_ROWS);
      const after = this.db.prepare(`SELECT COUNT(*) AS cnt FROM jarvis_tasks`).get();
      return Math.max(0, Number(before?.cnt || 0) - Number(after?.cnt || 0));
    } catch {
      return 0;
    }
  }

  registerCancelHandler(taskId: string, handler: TaskCancelHandler): void {
    this.cancelHandlers.set(taskId, handler);
  }

  getAbortSignal(taskId: string): AbortSignal | undefined {
    return this.abortControllers.get(taskId)?.signal;
  }

  startTask(input: StartTaskInput): JarvisTaskRecord {
    const now = Date.now();
    const id = input.id && /^[a-zA-Z0-9_-]{4,80}$/.test(input.id) ? input.id : makeTaskId();
    const task: JarvisTaskRecord = {
      id,
      ownerId: input.ownerId || 'local',
      name: String(input.name || 'Task').trim().slice(0, 200) || 'Task',
      module: input.module,
      capabilityId: input.capabilityId,
      state: input.state || 'starting',
      stage: String(input.stage || 'Starting').trim().slice(0, 300),
      progressPct: clampProgress(input.progressPct),
      paused: false,
      cancellable: input.cancellable !== false,
      idempotent: Boolean(input.idempotent),
      requiresExternalAck: Boolean(input.requiresExternalAck),
      externalRefId: input.externalRefId,
      source: input.source || 'system',
      startedAtMs: now,
      updatedAtMs: now,
      interruptedByRestart: false,
      quarantined: false,
      approvalPrompt: input.approvalPrompt,
      metadata: input.metadata,
    };
    this.tasks.set(id, task);
    this.abortControllers.set(id, new AbortController());
    if (input.onCancel) {
      this.cancelHandlers.set(id, input.onCancel);
    }
    this.persistTask(task);
    this.trimMemory();
    return { ...task };
  }

  getTask(taskId: string, ownerId?: string): JarvisTaskRecord | null {
    let rec = this.tasks.get(taskId);
    if (!rec && this.db) {
      const row = this.db.prepare(`SELECT * FROM jarvis_tasks WHERE id = ?`).get(taskId);
      if (row) {
        rec = rowToTask(row);
        this.tasks.set(rec.id, rec);
      }
    }
    if (!rec) return null;
    if (ownerId && rec.ownerId !== ownerId) return null;
    return { ...rec };
  }

  getActiveTasks(ownerId?: string): JarvisTaskRecord[] {
    const list: JarvisTaskRecord[] = [];
    for (const rec of this.tasks.values()) {
      if (ownerId && rec.ownerId !== ownerId) continue;
      if (ACTIVE_TASK_STATES.has(rec.state) || rec.state === 'blocked') {
        list.push({ ...rec });
      }
    }
    return list.sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  getTaskHistory(ownerId?: string, limit = 40): JarvisTaskRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    if (this.db) {
      const rows = ownerId
        ? this.db
            .prepare(`SELECT * FROM jarvis_tasks WHERE owner_id = ? ORDER BY updated_at_ms DESC LIMIT ?`)
            .all(ownerId, safeLimit)
        : this.db
            .prepare(`SELECT * FROM jarvis_tasks ORDER BY updated_at_ms DESC LIMIT ?`)
            .all(safeLimit);
      return rows.map(rowToTask);
    }
    const list = Array.from(this.tasks.values()).filter((t) => !ownerId || t.ownerId === ownerId);
    list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, safeLimit).map((t) => ({ ...t }));
  }

  updateTaskProgress(
    taskId: string,
    patch: {
      state?: 'queued' | 'starting' | 'running' | 'waiting_for_approval' | 'blocked';
      stage?: string;
      progressPct?: number;
      externalRefId?: string;
      approvalPrompt?: string | null;
      quarantined?: boolean;
      metadata?: Record<string, unknown>;
    },
    ownerId?: string
  ): JarvisTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec) return null;
    if (ownerId && rec.ownerId !== ownerId) return null;
    if (TERMINAL_TASK_STATES.has(rec.state)) return { ...rec };

    // Do not regress a `cancelling` task back to `running` silently.
    if (patch.state && rec.state !== 'cancelling') {
      rec.state = patch.state;
      if (patch.state === 'running') rec.paused = false;
    }
    if (patch.stage !== undefined) rec.stage = String(patch.stage).slice(0, 300);
    if (patch.progressPct !== undefined) rec.progressPct = clampProgress(patch.progressPct);
    if (patch.externalRefId !== undefined) rec.externalRefId = patch.externalRefId;
    if (patch.approvalPrompt !== undefined) {
      rec.approvalPrompt = patch.approvalPrompt === null ? undefined : String(patch.approvalPrompt).slice(0, 400);
    }
    if (patch.quarantined !== undefined) rec.quarantined = Boolean(patch.quarantined);
    if (patch.metadata) {
      rec.metadata = { ...(rec.metadata || {}), ...patch.metadata };
    }
    rec.updatedAtMs = Date.now();
    this.persistTask(rec);
    return { ...rec };
  }

  pauseTask(taskId: string, ownerId?: string, reason = 'Paused by user.'): CancelTaskResult {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) {
      return { ok: false, message: 'Task not found.', task: null };
    }
    if (TERMINAL_TASK_STATES.has(rec.state)) {
      return {
        ok: false,
        alreadyTerminal: true,
        message: `Task "${rec.name}" already ended (${rec.state}).`,
        task: { ...rec },
      };
    }
    if (rec.state === 'cancelling') {
      return {
        ok: false,
        alreadyCancelling: true,
        message: `Task "${rec.name}" is already cancelling and cannot be paused.`,
        task: { ...rec },
      };
    }
    rec.paused = true;
    rec.stage = reason.slice(0, 200);
    rec.updatedAtMs = Date.now();
    this.persistTask(rec);
    return {
      ok: true,
      pendingConfirmation: rec.requiresExternalAck,
      message: rec.requiresExternalAck
        ? `Pause requested for "${rec.name}". Waiting for executor confirmation.`
        : `Paused "${rec.name}".`,
      task: { ...rec },
    };
  }

  resumeTask(taskId: string, ownerId?: string): CancelTaskResult {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) {
      return { ok: false, message: 'Task not found.', task: null };
    }
    if (TERMINAL_TASK_STATES.has(rec.state)) {
      return {
        ok: false,
        alreadyTerminal: true,
        message: `Task "${rec.name}" already ended (${rec.state}) and cannot be resumed.`,
        task: { ...rec },
      };
    }
    if (rec.state === 'cancelling') {
      return {
        ok: false,
        alreadyCancelling: true,
        message: `Task "${rec.name}" is cancelling and cannot be resumed.`,
        task: { ...rec },
      };
    }
    if (rec.quarantined) {
      return {
        ok: false,
        message: `Task "${rec.name}" is quarantined after a timeout and cannot be resumed safely.`,
        task: { ...rec },
      };
    }
    rec.paused = false;
    if (rec.state === 'blocked') {
      rec.state = 'running';
    }
    rec.stage = 'Resumed';
    rec.updatedAtMs = Date.now();
    this.persistTask(rec);
    return {
      ok: true,
      pendingConfirmation: rec.requiresExternalAck,
      message: rec.requiresExternalAck
        ? `Resume requested for "${rec.name}". Waiting for executor confirmation.`
        : `Resumed "${rec.name}".`,
      task: { ...rec },
    };
  }

  async cancelTask(
    taskId: string,
    ownerId?: string,
    reason = 'Cancelled by user.'
  ): Promise<CancelTaskResult> {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) {
      return { ok: false, message: 'Task not found.', task: null };
    }
    if (TERMINAL_TASK_STATES.has(rec.state)) {
      return {
        ok: true,
        alreadyTerminal: true,
        message: `Task "${rec.name}" already finished (${rec.state}).`,
        task: { ...rec },
      };
    }
    if (rec.state === 'cancelling') {
      return {
        ok: true,
        alreadyCancelling: true,
        pendingConfirmation: true,
        message: `Cancellation already in progress for "${rec.name}". Waiting for confirmation.`,
        task: { ...rec },
      };
    }
    if (!rec.cancellable) {
      return {
        ok: false,
        message: `Task "${rec.name}" cannot be cancelled in its current step.`,
        task: { ...rec },
      };
    }

    const now = Date.now();
    rec.state = 'cancelling';
    rec.paused = false;
    rec.cancelRequestedAtMs = now;
    rec.cancelReason = String(reason || 'Cancelled by user.').slice(0, 400);
    rec.stage = rec.requiresExternalAck ? 'Waiting for executor cancel confirmation' : 'Cancelling';
    rec.updatedAtMs = now;
    this.persistTask(rec);

    // Trigger abort signal for cooperative backend executors
    const ctrl = this.abortControllers.get(taskId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(new Error(rec.cancelReason));
    }

    const handler = this.cancelHandlers.get(taskId);
    if (handler) {
      try {
        const outcome = await handler({ ...rec }, rec.cancelReason);
        if (outcome.alreadyTerminal && outcome.terminalState) {
          this.finalizeTask(rec, outcome.terminalState, outcome.message);
          return { ok: true, alreadyTerminal: true, message: outcome.message, task: { ...rec } };
        }
        if (outcome.confirmed && !outcome.pending) {
          this.finalizeTask(rec, 'cancelled', outcome.message || rec.cancelReason);
          return { ok: true, message: outcome.message || `Cancelled "${rec.name}".`, task: { ...rec } };
        }
        // Still waiting for safe cancellation confirmation
        rec.stage = outcome.message ? outcome.message.slice(0, 300) : rec.stage;
        rec.updatedAtMs = Date.now();
        this.persistTask(rec);
        return {
          ok: true,
          pendingConfirmation: true,
          message: outcome.message || `Cancellation requested for "${rec.name}". Waiting for confirmation.`,
          task: { ...rec },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Cancel handler failed.';
        rec.errorMessage = msg;
        rec.stage = `Cancel failed: ${msg}`.slice(0, 300);
        rec.updatedAtMs = Date.now();
        this.persistTask(rec);
        // HONEST: never mark cancelled when the cancel handler threw!
        return {
          ok: false,
          pendingConfirmation: true,
          message: `Failed to confirm cancellation for "${rec.name}": ${msg}`,
          task: { ...rec },
        };
      }
    }

    if (rec.requiresExternalAck) {
      // Honest: remain in `cancelling` until the owning client/bridge confirms terminal state.
      return {
        ok: true,
        pendingConfirmation: true,
        message: `Cancellation requested for "${rec.name}". Waiting for executor confirmation.`,
        task: { ...rec },
      };
    }

    this.finalizeTask(rec, 'cancelled', rec.cancelReason);
    return {
      ok: true,
      message: `Cancelled "${rec.name}".`,
      task: { ...rec },
    };
  }

  async cancelAllTasks(
    ownerId?: string,
    reason = 'Emergency stop requested by user.'
  ): Promise<{
    results: CancelTaskResult[];
    cancelledCount: number;
    pendingCount: number;
    failedCount: number;
    alreadyTerminalCount: number;
  }> {
    const active = this.getActiveTasks(ownerId);
    const results: CancelTaskResult[] = [];
    let cancelledCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    let alreadyTerminalCount = 0;

    for (const task of active) {
      const r = await this.cancelTask(task.id, ownerId, reason);
      results.push(r);
      if (r.alreadyTerminal) alreadyTerminalCount += 1;
      else if (!r.ok) failedCount += 1;
      else if (r.pendingConfirmation) pendingCount += 1;
      else if (r.task?.state === 'cancelled') cancelledCount += 1;
    }

    return { results, cancelledCount, pendingCount, failedCount, alreadyTerminalCount };
  }

  confirmTaskCancelled(taskId: string, ownerId?: string, message = 'Cancellation confirmed.'): JarvisTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) return null;
    if (TERMINAL_TASK_STATES.has(rec.state)) return { ...rec };
    this.finalizeTask(rec, 'cancelled', message);
    return { ...rec };
  }

  completeTask(taskId: string, ownerId?: string, resultSummary = 'Completed'): JarvisTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) return null;
    if (TERMINAL_TASK_STATES.has(rec.state)) return { ...rec };
    rec.progressPct = 100;
    this.finalizeTask(rec, 'completed', resultSummary);
    return { ...rec };
  }

  failTask(
    taskId: string,
    ownerId?: string,
    errorMessage = 'Task failed.',
    opts?: { quarantined?: boolean }
  ): JarvisTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) return null;
    if (TERMINAL_TASK_STATES.has(rec.state)) return { ...rec };
    if (opts?.quarantined) rec.quarantined = true;
    rec.errorMessage = String(errorMessage).slice(0, 600);
    this.finalizeTask(rec, 'failed', errorMessage);
    return { ...rec };
  }

  markTaskTimedOut(
    taskId: string,
    ownerId?: string,
    message = 'Task timed out.',
    opts?: { quarantined?: boolean }
  ): JarvisTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || (ownerId && rec.ownerId !== ownerId)) return null;
    if (TERMINAL_TASK_STATES.has(rec.state)) return { ...rec };
    rec.quarantined = opts?.quarantined !== false;
    rec.errorMessage = String(message).slice(0, 600);
    this.finalizeTask(rec, 'timed_out', message);
    return { ...rec };
  }

  private finalizeTask(
    rec: JarvisTaskRecord,
    finalState: 'cancelled' | 'completed' | 'failed' | 'timed_out',
    summary: string
  ): void {
    const now = Date.now();
    rec.state = finalState;
    rec.paused = false;
    rec.stage = finalState === 'completed'
      ? 'Completed'
      : finalState === 'cancelled'
        ? 'Cancelled'
        : finalState === 'timed_out'
          ? 'Timed out'
          : 'Failed';
    if (finalState === 'completed' || finalState === 'cancelled') {
      rec.resultSummary = String(summary).slice(0, 600);
    } else if (!rec.errorMessage) {
      rec.errorMessage = String(summary).slice(0, 600);
    }
    rec.updatedAtMs = now;
    rec.completedAtMs = now;
    this.cancelHandlers.delete(rec.id);
    this.abortControllers.delete(rec.id);
    this.persistTask(rec);
  }

  purgeOwnerTasks(ownerId: string): { cancelledActive: number; deletedRows: number } {
    const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!cleanOwner.startsWith('fb:') || cleanOwner.length <= 3) {
      return { cancelledActive: 0, deletedRows: 0 };
    }
    let cancelledActive = 0;
    for (const [id, rec] of Array.from(this.tasks.entries())) {
      if (rec.ownerId !== cleanOwner) continue;
      if (!TERMINAL_TASK_STATES.has(rec.state)) {
        const ac = this.abortControllers.get(id);
        if (ac) {
          try {
            ac.abort('Account deleted');
          } catch {
            // ignore
          }
        }
        const handler = this.cancelHandlers.get(id);
        if (handler) {
          try {
            void Promise.resolve(handler({ ...rec }, 'Account deleted')).catch(() => {});
          } catch {
            // ignore
          }
        }
        cancelledActive += 1;
      }
      this.cancelHandlers.delete(id);
      this.abortControllers.delete(id);
      this.tasks.delete(id);
    }
    let deletedRows = 0;
    if (this.db) {
      const res = this.db.prepare('DELETE FROM jarvis_tasks WHERE owner_id = ?').run(cleanOwner);
      deletedRows = Number((res as { changes?: number })?.changes || 0);
    }
    return { cancelledActive, deletedRows };
  }
}

export const taskSupervisor = new TaskSupervisor();
