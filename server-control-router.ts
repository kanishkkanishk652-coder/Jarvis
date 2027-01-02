/**
 * Jarvis High-Priority Command & Interrupt Router (Phase 1C)
 *
 * Deterministic zero-AI intent classifier and capability registrar connecting
 * voice, chat, and UI control commands directly to the Central Capability
 * Registry and Universal Task Supervisor.
 *
 * Runs BEFORE ordinary LLM planning so stop/cancel/pause/resume/status queries
 * execute immediately with 0 AI calls.
 */

import {
  capabilityRegistry,
  type CapabilityExecutionContext,
  type CapabilityRegistry,
} from './server-capability-registry.ts';
import {
  taskSupervisor,
  type JarvisTaskRecord,
  type TaskSupervisor,
} from './server-task-supervisor.ts';
import { listSkillsSync, listExecutionHistorySync } from './server-hands-engine.ts';
import { listJobsForOwner, cancelPublishingJob } from './server-publishing-engine.ts';

export type ControlIntent =
  | 'stop_all_tasks'
  | 'stop_desktop_task'
  | 'pause_desktop_task'
  | 'resume_desktop_task'
  | 'stop_current_task'
  | 'list_active_tasks'
  | 'get_task_status';

export interface ClassifiedControlIntent {
  intent: ControlIntent;
  confidence: 'high' | 'medium';
  matchedPhrase: string;
}

export interface ControlDispatchResult {
  handled: boolean;
  aiCalls: 0;
  intent: ControlIntent | null;
  reply: string;
  actions: Array<{ name: string; args: Record<string, unknown> }>;
  tasks: JarvisTaskRecord[];
  cancelledCount: number;
  pendingCancelCount: number;
  errors: string[];
}

export interface ControlPlaneModuleHooks {
  listActiveStudioJobs?: (ownerId: string) => Array<{
    genJobId: string;
    sceneId: string;
    provider: string;
    status: string;
  }>;
  cancelStudioJob?: (
    ownerId: string,
    genJobId: string,
    reason: string
  ) => { ok: boolean; alreadyTerminal?: boolean; message: string };
  listActiveMediaJobs?: (ownerId: string) => Array<{ jobId: string; sourceFileName: string }>;
  cancelMediaJob?: (
    ownerId: string,
    jobId: string,
    reason: string
  ) => { ok: boolean; message: string };
}

const STOP_ALL_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(stop|cancel|abort|halt|kill|end)\s+(everything|all\s+tasks?|all\s+jobs?|all\s+operations?|all\s+automations?|all)\b/i,
  /\bemergency\s+stop\b/i,
  /\bfreeze\s+everything\b/i,
  /\bstop\s+all\s+right\s+now\b/i,
];

const STOP_DESKTOP_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(stop|cancel|abort|halt|kill)\s+(the\s+|my\s+)?(desktop\s+task|desktop\s+hands|desktop\s+automation|computer\s+control|screen\s+control|automation|workflow)\b/i,
  /\bstop\s+controlling\s+(my\s+)?(computer|pc|screen|desktop)\b/i,
  /\bhands\s+off\b/i,
];

const PAUSE_DESKTOP_PATTERNS: ReadonlyArray<RegExp> = [
  /\bpause\s+(the\s+|my\s+)?(desktop\s+task|desktop\s+hands|desktop\s+automation|automation|workflow|current\s+task|task)\b/i,
  /^(?:please\s+|jarvis[,\s]+)?pause(?:\s+(?:it|that|now|please))?[.!]*$/i,
];

const RESUME_DESKTOP_PATTERNS: ReadonlyArray<RegExp> = [
  /\bresume\s+(the\s+|my\s+)?(desktop\s+task|desktop\s+hands|desktop\s+automation|automation|workflow|current\s+task|task)\b/i,
  /\bcontinue\s+(the\s+|my\s+)?(desktop\s+task|desktop\s+hands|automation|workflow)\b/i,
  /^(?:please\s+|jarvis[,\s]+)?resume(?:\s+(?:it|that|now|please))?[.!]*$/i,
];

const LIST_ACTIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bwhat\s+(are\s+you|is\s+jarvis)\s+(currently\s+)?doing\b/i,
  /\b(show|list|get)\s+(all\s+|me\s+)?(active|running|current)\s+(tasks?|jobs?|operations?)\b/i,
  /\bwhat\s+(tasks?|jobs?)\s+(are\s+)?(running|active)\b/i,
  /\bwhat(?:'s|\s+is)\s+running\b/i,
  /^(?:active|running)\s+tasks?[.?!]*$/i,
];

const TASK_STATUS_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:jarvis[,\s]+)?(?:what(?:'s|\s+is)\s+(?:the\s+)?)?(?:current\s+)?task\s+status[.?!]*$/i,
  /\bstatus\s+of\s+(the\s+|my\s+)?(current\s+|last\s+|desktop\s+)?(task|job|automation|workflow|video|export|publish)\b/i,
  /\bdid\s+(it|the\s+task|that|the\s+automation)\s+(stop|cancel|finish)\b/i,
  /\bis\s+(the\s+)?(task|automation|video|export)\s+(done|finished|stopped|still\s+running)\b/i,
];

const STOP_CURRENT_EXACT_RE =
  /^(?:hey\s+|ok\s+|please\s+|jarvis[,\s]+)*(?:stop|cancel|abort|halt|never\s*mind\s+stop|stop\s+it|stop\s+that|cancel\s+it|cancel\s+that|abort\s+that|stop\s+now|cancel\s+now|stop\s+the\s+current\s+task|cancel\s+the\s+current\s+task|stop\s+current\s+task|cancel\s+current\s+task|stop\s+what\s+you(?:'re|\s+are)\s+doing)(?:\s+please|\s+now|\s+right\s+now)*[.!]*$/i;

const STOP_MODULE_TASK_RE =
  /\b(stop|cancel|abort)\s+(the\s+|my\s+)?(current\s+)?(video\s+(?:generation|export|render|job)|media\s+(?:job|export|conversion)|ffmpeg|publishing\s+job|publish\s+job)\b/i;

// Guard against normal conversational requests that merely contain the word "stop" or "cancel"
const NON_CONTROL_GUARD_RE =
  /\b(how\s+do\s+i|how\s+to|write\s+a|explain|story\s+about|song\s+about|define|translate|meaning\s+of|why\s+did|stop\s+smoking|stop\s+motion|bus\s+stop|cancel\s+(?:a\s+)?(?:flight|subscription|order|reservation|meeting|appointment|email))\b/i;

export function classifyControlIntent(message: string): ClassifiedControlIntent | null {
  const cleaned = String(message || '').trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > 220) return null;

  if (NON_CONTROL_GUARD_RE.test(cleaned)) return null;

  for (const re of STOP_ALL_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'stop_all_tasks', confidence: 'high', matchedPhrase: m[0] };
  }
  for (const re of STOP_DESKTOP_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'stop_desktop_task', confidence: 'high', matchedPhrase: m[0] };
  }
  for (const re of PAUSE_DESKTOP_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'pause_desktop_task', confidence: 'high', matchedPhrase: m[0] };
  }
  for (const re of RESUME_DESKTOP_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'resume_desktop_task', confidence: 'high', matchedPhrase: m[0] };
  }
  for (const re of LIST_ACTIVE_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'list_active_tasks', confidence: 'high', matchedPhrase: m[0] };
  }
  for (const re of TASK_STATUS_PATTERNS) {
    const m = cleaned.match(re);
    if (m) return { intent: 'get_task_status', confidence: 'high', matchedPhrase: m[0] };
  }
  if (STOP_CURRENT_EXACT_RE.test(cleaned)) {
    return { intent: 'stop_current_task', confidence: 'high', matchedPhrase: cleaned };
  }
  const modMatch = cleaned.match(STOP_MODULE_TASK_RE);
  if (modMatch) {
    return { intent: 'stop_current_task', confidence: 'medium', matchedPhrase: modMatch[0] };
  }
  return null;
}

function formatActiveTasksReply(tasks: JarvisTaskRecord[]): string {
  if (tasks.length === 0) {
    return 'There are no active tasks running right now.';
  }
  const lines = tasks.slice(0, 6).map((t) => {
    const stateLabel = t.paused ? 'paused' : t.state.replace(/_/g, ' ');
    const pct = t.progressPct > 0 ? ` (${t.progressPct}%)` : '';
    const stage = t.stage ? ` — ${t.stage}` : '';
    return `• ${t.name} [${t.module}] · ${stateLabel}${pct}${stage}`;
  });
  const suffix = tasks.length > 6 ? `\n…and ${tasks.length - 6} more.` : '';
  return `Active tasks (${tasks.length}):\n${lines.join('\n')}${suffix}`;
}

export function registerDefaultCapabilities(
  registry: CapabilityRegistry = capabilityRegistry,
  supervisor: TaskSupervisor = taskSupervisor,
  hooks: ControlPlaneModuleHooks = {}
): void {
  // 1. Task Control capabilities (bypassActionPermission = true so stopping is ALWAYS allowed)
  registry.register({
    id: 'stop_desktop_task',
    module: 'desktop-hands',
    executorKind: 'desktop-bridge',
    name: 'Stop Desktop Task',
    description: 'Request immediate cancellation of the active Desktop Hands automation task.',
    keywords: ['stop', 'cancel', 'abort', 'halt', 'desktop', 'hands', 'automation'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      taskId: { type: 'string', description: 'Optional specific task ID to stop.', maxLength: 80 },
      reason: { type: 'string', description: 'Reason for stopping the task.', maxLength: 300 },
    },
    async handler(args, ctx) {
      const reason = String(args.reason || 'Stopped by user.');
      const taskId = args.taskId ? String(args.taskId) : undefined;
      const targets = taskId
        ? [supervisor.getTask(taskId, ctx.ownerId)].filter((t): t is JarvisTaskRecord => Boolean(t))
        : supervisor.getActiveTasks(ctx.ownerId).filter((t) => t.module === 'desktop-hands');

      const clientActions: Array<{ name: string; args: Record<string, unknown> }> = [];
      if (targets.length === 0) {
        if (ctx.bridgeConnected === false) {
          return {
            ok: false,
            status: 'blocked',
            message: 'No active Desktop Hands task is tracked and the local bridge is disconnected.',
          };
        }
        // Still dispatch safe client stop signal in case a local bridge run started before sync
        clientActions.push({ name: 'stop_desktop_task', args: { reason } });
        return {
          ok: true,
          status: 'pending_external',
          message:
            'No active Desktop Hands task was tracked on the server. Sent a stop signal to the local Desktop Hands client.',
          clientActions,
        };
      }

      const results = [];
      for (const t of targets) {
        results.push(await supervisor.cancelTask(t.id, ctx.ownerId, reason));
        clientActions.push({
          name: 'stop_desktop_task',
          args: { taskId: t.id, runId: t.externalRefId, reason },
        });
      }
      const pending = results.some((r) => r.pendingConfirmation);
      const anyFailed = results.some((r) => !r.ok);
      const summary = results.map((r) => r.message).join(' ');
      if (ctx.bridgeConnected === false) {
        return {
          ok: false,
          status: 'cancelling',
          message: `${summary} Desktop Hands bridge is currently disconnected, so cancellation cannot be confirmed yet.`,
          data: { tasks: results.map((r) => r.task).filter(Boolean) },
          clientActions,
        };
      }
      return {
        ok: !anyFailed,
        status: pending ? 'cancelling' : anyFailed ? 'failed' : 'completed',
        message: summary,
        data: { tasks: results.map((r) => r.task).filter(Boolean) },
        clientActions,
      };
    },
  });

  registry.register({
    id: 'pause_desktop_task',
    module: 'desktop-hands',
    executorKind: 'desktop-bridge',
    name: 'Pause Desktop Task',
    description: 'Pause the active Desktop Hands task at the next safe checkpoint.',
    keywords: ['pause', 'hold', 'desktop', 'hands', 'automation'],
    riskLevel: 'low',
    cancellable: true,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      taskId: { type: 'string', description: 'Optional specific task ID to pause.', maxLength: 80 },
      reason: { type: 'string', description: 'Optional pause reason.', maxLength: 300 },
    },
    handler(args, ctx) {
      const reason = String(args.reason || 'Paused by user.');
      const taskId = args.taskId ? String(args.taskId) : undefined;
      const target = taskId
        ? supervisor.getTask(taskId, ctx.ownerId)
        : supervisor.getActiveTasks(ctx.ownerId).find((t) => t.module === 'desktop-hands') ?? null;

      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          message: 'No active Desktop Hands task is currently running to pause.',
        };
      }
      const res = supervisor.pauseTask(target.id, ctx.ownerId, reason);
      return {
        ok: res.ok,
        status: res.ok ? (res.pendingConfirmation ? 'pending_external' : 'completed') : 'failed',
        message: res.message,
        data: { task: res.task },
        clientActions: res.ok
          ? [{ name: 'pause_desktop_task', args: { taskId: target.id, runId: target.externalRefId, reason } }]
          : [],
      };
    },
  });

  registry.register({
    id: 'resume_desktop_task',
    module: 'desktop-hands',
    executorKind: 'desktop-bridge',
    name: 'Resume Desktop Task',
    description: 'Resume a paused Desktop Hands task if it is not cancelled or quarantined.',
    keywords: ['resume', 'continue', 'unpause', 'desktop', 'hands', 'automation'],
    riskLevel: 'low',
    cancellable: true,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      taskId: { type: 'string', description: 'Optional specific task ID to resume.', maxLength: 80 },
    },
    handler(args, ctx) {
      const taskId = args.taskId ? String(args.taskId) : undefined;
      const target = taskId
        ? supervisor.getTask(taskId, ctx.ownerId)
        : supervisor.getActiveTasks(ctx.ownerId).find((t) => t.module === 'desktop-hands' && t.paused) ?? null;

      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          message: 'No paused Desktop Hands task was found to resume.',
        };
      }
      const res = supervisor.resumeTask(target.id, ctx.ownerId);
      return {
        ok: res.ok,
        status: res.ok ? (res.pendingConfirmation ? 'pending_external' : 'completed') : 'failed',
        message: res.message,
        data: { task: res.task },
        clientActions: res.ok
          ? [{ name: 'resume_desktop_task', args: { taskId: target.id, runId: target.externalRefId } }]
          : [],
      };
    },
  });

  registry.register({
    id: 'stop_current_task',
    module: 'task-control',
    executorKind: 'builtin',
    name: 'Stop Current Task',
    description: 'Stop the most recent active task across any Jarvis module.',
    keywords: ['stop', 'cancel', 'abort', 'current', 'task'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      taskId: { type: 'string', description: 'Optional exact task ID.', maxLength: 80 },
      reason: { type: 'string', description: 'Optional cancellation reason.', maxLength: 300 },
    },
    async handler(args, ctx) {
      const reason = String(args.reason || 'Stopped by user.');
      const taskId = args.taskId ? String(args.taskId) : undefined;
      const target = taskId
        ? supervisor.getTask(taskId, ctx.ownerId)
        : supervisor.getActiveTasks(ctx.ownerId)[0] ?? null;

      if (!target) {
        // Also check active backend media/studio jobs registered directly in engines
        const media = hooks.listActiveMediaJobs?.(ctx.ownerId) ?? [];
        const studio = hooks.listActiveStudioJobs?.(ctx.ownerId) ?? [];
        if (media.length > 0 && hooks.cancelMediaJob) {
          const r = hooks.cancelMediaJob(ctx.ownerId, media[0].jobId, reason);
          return { ok: r.ok, status: r.ok ? 'completed' : 'failed', message: r.message };
        }
        if (studio.length > 0 && hooks.cancelStudioJob) {
          const r = hooks.cancelStudioJob(ctx.ownerId, studio[0].genJobId, reason);
          return { ok: r.ok, status: r.ok ? 'completed' : 'failed', message: r.message };
        }
        return {
          ok: true,
          status: 'completed',
          message: 'No active task is currently running to stop.',
          data: { tasks: [] },
        };
      }

      const res = await supervisor.cancelTask(target.id, ctx.ownerId, reason);
      const clientActions: Array<{ name: string; args: Record<string, unknown> }> = [];
      if (target.module === 'desktop-hands') {
        clientActions.push({
          name: 'stop_desktop_task',
          args: { taskId: target.id, runId: target.externalRefId, reason },
        });
      }
      return {
        ok: res.ok,
        status: res.pendingConfirmation ? 'cancelling' : res.ok ? 'completed' : 'failed',
        message: res.message,
        data: { task: res.task },
        clientActions,
      };
    },
  });

  registry.register({
    id: 'stop_all_tasks',
    module: 'task-control',
    executorKind: 'builtin',
    name: 'Stop All Tasks',
    description:
      'Emergency stop all active tasks across Desktop Hands, Video Studio, Media Engine, and queued operations without deleting data or revoking integrations.',
    keywords: ['stop', 'all', 'everything', 'emergency', 'abort', 'halt'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      reason: { type: 'string', description: 'Optional stop reason.', maxLength: 300 },
    },
    async handler(args, ctx) {
      const reason = String(args.reason || 'Stop all tasks requested by user.');
      const outcome = await supervisor.cancelAllTasks(ctx.ownerId, reason);
      const clientActions: Array<{ name: string; args: Record<string, unknown> }> = [];
      const extraMsgs: string[] = [];

      // Also cancel any tracked active FFmpeg media jobs and Studio generation polling jobs
      if (hooks.listActiveMediaJobs && hooks.cancelMediaJob) {
        for (const m of hooks.listActiveMediaJobs(ctx.ownerId)) {
          const r = hooks.cancelMediaJob(ctx.ownerId, m.jobId, reason);
          if (r.ok) outcome.cancelledCount += 1;
          else extraMsgs.push(r.message);
        }
      }
      if (hooks.listActiveStudioJobs && hooks.cancelStudioJob) {
        for (const s of hooks.listActiveStudioJobs(ctx.ownerId)) {
          const r = hooks.cancelStudioJob(ctx.ownerId, s.genJobId, reason);
          if (r.ok && !r.alreadyTerminal) outcome.cancelledCount += 1;
          else if (!r.ok) extraMsgs.push(r.message);
        }
      }

      const desktopTasks = outcome.results
        .map((r) => r.task)
        .filter((t): t is JarvisTaskRecord => Boolean(t && t.module === 'desktop-hands'));
      if (desktopTasks.length > 0 || ctx.bridgeConnected) {
        clientActions.push({
          name: 'stop_all_tasks',
          args: {
            taskIds: desktopTasks.map((t) => t.id),
            reason,
          },
        });
      }

      const parts: string[] = [];
      if (outcome.cancelledCount > 0) parts.push(`cancelled ${outcome.cancelledCount} task(s)`);
      if (outcome.pendingCount > 0)
        parts.push(`awaiting confirmation for ${outcome.pendingCount} task(s)`);
      if (outcome.failedCount > 0) parts.push(`failed to cancel ${outcome.failedCount} task(s)`);
      if (extraMsgs.length > 0) parts.push(extraMsgs.join(' '));

      const message =
        parts.length === 0
          ? 'No active tasks were running. No data or integrations were changed.'
          : `Stop-all complete: ${parts.join(', ')}. No data or integrations were changed.`;

      return {
        ok: outcome.failedCount === 0,
        status: outcome.pendingCount > 0 ? 'cancelling' : outcome.failedCount > 0 ? 'failed' : 'completed',
        message,
        data: {
          cancelledCount: outcome.cancelledCount,
          pendingCount: outcome.pendingCount,
          failedCount: outcome.failedCount,
          tasks: outcome.results.map((r) => r.task).filter(Boolean),
        },
        clientActions,
      };
    },
  });

  registry.register({
    id: 'get_task_status',
    module: 'task-control',
    executorKind: 'builtin',
    name: 'Get Task Status',
    description: 'Inspect the current lifecycle state, progress, and stage of a specific or most recent task.',
    keywords: ['status', 'progress', 'task', 'state', 'check'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      taskId: { type: 'string', description: 'Optional exact task ID.', maxLength: 80 },
    },
    handler(args, ctx) {
      const taskId = args.taskId ? String(args.taskId) : undefined;
      if (taskId) {
        const task = supervisor.getTask(taskId, ctx.ownerId);
        if (!task) {
          return { ok: false, status: 'failed', errorCode: 'NOT_FOUND', message: 'Task not found.' };
        }
        const label = task.paused ? 'paused' : task.state.replace(/_/g, ' ');
        return {
          ok: true,
          status: 'completed',
          message: `"${task.name}" [${task.module}] is ${label} (${task.progressPct}%)${task.stage ? ` — ${task.stage}` : ''}.`,
          data: { task },
        };
      }
      const active = supervisor.getActiveTasks(ctx.ownerId);
      if (active.length > 0) {
        return {
          ok: true,
          status: 'completed',
          message: formatActiveTasksReply(active),
          data: { tasks: active },
        };
      }
      const recent = supervisor.getTaskHistory(ctx.ownerId, 1);
      if (recent.length === 0) {
        return {
          ok: true,
          status: 'completed',
          message: 'No active or recent tasks are recorded yet.',
          data: { tasks: [] },
        };
      }
      const last = recent[0];
      return {
        ok: true,
        status: 'completed',
        message: `No active tasks. Last task: "${last.name}" [${last.module}] ended with status "${last.state}"${last.stage ? ` (${last.stage})` : ''}.`,
        data: { task: last, tasks: [] },
      };
    },
  });

  registry.register({
    id: 'list_active_tasks',
    module: 'task-control',
    executorKind: 'builtin',
    name: 'List Active Tasks',
    description: 'List all currently active, paused, waiting-for-approval, or cancelling Jarvis tasks.',
    keywords: ['list', 'active', 'running', 'tasks', 'what', 'doing'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {},
    handler(_args, ctx) {
      const active = supervisor.getActiveTasks(ctx.ownerId);
      return {
        ok: true,
        status: 'completed',
        message: formatActiveTasksReply(active),
        data: { tasks: active },
      };
    },
  });

  // 2. Real Skills Registry capabilities (read-only discovery via server-hands-engine.ts)
  registry.register({
    id: 'skills.list',
    module: 'skills',
    executorKind: 'skill-engine',
    name: 'List Compiled Desktop Skills',
    description: 'List saved reusable Desktop Hands skills in the SQLite skill registry.',
    keywords: ['skills', 'workflows', 'list', 'desktop', 'registry'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    parameters: {
      limit: { type: 'number', description: 'Max skills to return.', min: 1, max: 100 },
    },
    handler(args, ctx) {
      const limit = typeof args.limit === 'number' ? Math.round(args.limit) : 25;
      if (!ctx.ownerId) {
        return { ok: false, status: 'failed', errorCode: 'UNAUTHORIZED', message: 'Owner identity required to list skills.' };
      }
      const skills = listSkillsSync(undefined, ctx.ownerId).slice(0, limit).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        strategy: s.strategy,
        runCount: s.runCount,
        successCount: s.successCount,
      }));
      return {
        ok: true,
        status: 'completed',
        message: `Found ${skills.length} compiled skill(s).`,
        data: { skills },
      };
    },
  });

  registry.register({
    id: 'skills.history',
    module: 'skills',
    executorKind: 'skill-engine',
    name: 'List Skill Execution History',
    description: 'Read recent execution history records from the Desktop Hands skill registry.',
    keywords: ['skills', 'history', 'runs', 'desktop'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    parameters: {
      limit: { type: 'number', description: 'Max history entries.', min: 1, max: 50 },
    },
    handler(args, ctx) {
      const limit = typeof args.limit === 'number' ? Math.round(args.limit) : 15;
      if (!ctx.ownerId) {
        return { ok: false, status: 'failed', errorCode: 'UNAUTHORIZED', message: 'Owner identity required to read skill history.' };
      }
      const history = listExecutionHistorySync(undefined, limit, ctx.ownerId);
      return {
        ok: true,
        status: 'completed',
        message: `Loaded ${history.length} recent skill execution record(s).`,
        data: { history },
      };
    },
  });

  // 3. Real Desktop Hands dispatch capability (requires approval/client execution; future native Windows slots plug here)
  registry.register({
    id: 'desktop.dispatch_goal',
    module: 'desktop-hands',
    executorKind: 'desktop-bridge',
    name: 'Dispatch Desktop Task',
    description:
      'Dispatch a desktop automation goal to the user-local Desktop Hands client (subject to bridge approval & sensitive-window guards).',
    keywords: ['desktop', 'hands', 'computer', 'open', 'click', 'type', 'automate'],
    riskLevel: 'high',
    cancellable: true,
    idempotent: false,
    requiresApproval: true,
    requiresOwner: true,
    parameters: {
      goal: { type: 'string', required: true, minLength: 2, maxLength: 600, description: 'User desktop task goal.' },
    },
    checkAvailability(ctx) {
      if (ctx?.bridgeConnected === false) {
        return { available: false, reason: 'Local Desktop Hands bridge is not connected.' };
      }
      return { available: true };
    },
    handler(args) {
      const goal = String(args.goal || '').trim();
      return {
        ok: true,
        status: 'pending_external',
        message: `Dispatched desktop task "${goal.slice(0, 80)}" to Desktop Hands.`,
        clientActions: [{ name: 'run_desktop_task', args: { goal } }],
      };
    },
  });

  // 4. Real Media Engine cancellation capability
  registry.register({
    id: 'media.cancel_job',
    module: 'media-engine',
    executorKind: 'media',
    name: 'Cancel Media Processing Job',
    description: 'Terminate an active server-side FFmpeg media processing job owned by the current user.',
    keywords: ['media', 'ffmpeg', 'video', 'convert', 'cancel', 'stop'],
    riskLevel: 'medium',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      jobId: { type: 'string', required: true, minLength: 4, maxLength: 80, description: 'Media job ID.' },
      reason: { type: 'string', description: 'Optional reason.', maxLength: 300 },
    },
    checkAvailability() {
      return hooks.cancelMediaJob
        ? { available: true }
        : { available: false, reason: 'Media engine cancel hook is not registered.' };
    },
    handler(args, ctx) {
      const jobId = String(args.jobId);
      const reason = String(args.reason || 'Cancelled by user.');
      const res = hooks.cancelMediaJob!(ctx.ownerId, jobId, reason);
      return {
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        message: res.message,
      };
    },
  });

  // 5. Real Video Studio cancellation capability
  registry.register({
    id: 'studio.cancel_generation',
    module: 'video-studio',
    executorKind: 'studio',
    name: 'Cancel Video Studio Generation',
    description:
      'Stop tracking/polling an active Video Studio generation job owned by the current user.',
    keywords: ['studio', 'video', 'generation', 'cancel', 'stop'],
    riskLevel: 'medium',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      genJobId: { type: 'string', required: true, minLength: 4, maxLength: 80, description: 'Studio generation job ID.' },
      reason: { type: 'string', description: 'Optional reason.', maxLength: 300 },
    },
    checkAvailability() {
      return hooks.cancelStudioJob
        ? { available: true }
        : { available: false, reason: 'Studio cancel hook is not registered.' };
    },
    handler(args, ctx) {
      const genJobId = String(args.genJobId);
      const reason = String(args.reason || 'Cancelled by user.');
      const res = hooks.cancelStudioJob!(ctx.ownerId, genJobId, reason);
      return {
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        message: res.message,
      };
    },
  });

  // 6. Real Publishing Engine capabilities (owner-verified SQLite queue)
  registry.register({
    id: 'publishing.list_jobs',
    module: 'publishing-engine',
    executorKind: 'publishing',
    name: 'List Publishing Jobs',
    description: 'List scheduled, queued, published, or failed social publishing jobs owned by the user.',
    keywords: ['publishing', 'social', 'jobs', 'schedule', 'list'],
    riskLevel: 'low',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    parameters: {
      status: {
        type: 'string',
        description: 'Optional status filter.',
        enumValues: ['queued', 'scheduled', 'publishing', 'published', 'failed', 'cancelled'],
      },
    },
    handler(args, ctx) {
      const allJobs = listJobsForOwner(ctx.ownerId);
      const jobs = args.status
        ? allJobs.filter((j) => j.status === String(args.status))
        : allJobs;
      return {
        ok: true,
        status: 'completed',
        message: `Found ${jobs.length} publishing job(s).`,
        data: { jobs: jobs.slice(0, 25) },
      };
    },
  });

  registry.register({
    id: 'publishing.cancel_job',
    module: 'publishing-engine',
    executorKind: 'publishing',
    name: 'Cancel Publishing Job',
    description: 'Cancel a queued or scheduled social publishing job before publication.',
    keywords: ['publishing', 'social', 'cancel', 'stop', 'unschedule'],
    riskLevel: 'medium',
    cancellable: false,
    idempotent: true,
    requiresApproval: false,
    requiresOwner: true,
    bypassActionPermission: true,
    parameters: {
      jobId: { type: 'string', required: true, minLength: 4, maxLength: 80, description: 'Publishing job ID.' },
      reason: { type: 'string', description: 'Optional reason.', maxLength: 300 },
    },
    handler(args, ctx) {
      const job = cancelPublishingJob(ctx.ownerId, String(args.jobId), args.reason ? String(args.reason) : undefined);
      if (!job) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'NOT_FOUND',
          message: 'Publishing job not found for this account.',
        };
      }
      return {
        ok: true,
        status: 'completed',
        message:
          job.status === 'published'
            ? 'Job was already published and could not be cancelled.'
            : `Publishing job "${job.id}" is ${job.status}.`,
        data: { job },
      };
    },
  });
}

export async function dispatchControlIntent(params: {
  intent: ControlIntent;
  ownerId: string;
  source: 'chat' | 'voice' | 'api' | 'ui';
  taskId?: string;
  reason?: string;
  bridgeConnected?: boolean;
  registry?: CapabilityRegistry;
  supervisor?: TaskSupervisor;
}): Promise<ControlDispatchResult> {
  const registry = params.registry || capabilityRegistry;
  const supervisor = params.supervisor || taskSupervisor;
  const ctx: CapabilityExecutionContext = {
    ownerId: params.ownerId,
    source: params.source,
    bridgeConnected: params.bridgeConnected,
  };

  const args: Record<string, unknown> = {};
  if (params.taskId) args.taskId = params.taskId;
  if (params.reason) args.reason = params.reason;

  const execRes = await registry.execute(params.intent, args, ctx);
  const activeTasks = supervisor.getActiveTasks(params.ownerId);
  const data = (execRes.data && typeof execRes.data === 'object' ? execRes.data : {}) as Record<string, unknown>;

  return {
    handled: true,
    aiCalls: 0,
    intent: params.intent,
    reply: execRes.message,
    actions: execRes.clientActions || [],
    tasks: Array.isArray(data.tasks) ? (data.tasks as JarvisTaskRecord[]) : activeTasks,
    cancelledCount: typeof data.cancelledCount === 'number' ? data.cancelledCount : 0,
    pendingCancelCount:
      typeof data.pendingCount === 'number'
        ? data.pendingCount
        : execRes.status === 'cancelling' || execRes.status === 'pending_external'
          ? 1
          : 0,
    errors: execRes.ok ? [] : [execRes.message],
  };
}

export async function tryHandlePriorityControlMessage(params: {
  message: string;
  ownerId: string;
  source: 'chat' | 'voice' | 'api' | 'ui';
  bridgeConnected?: boolean;
  registry?: CapabilityRegistry;
  supervisor?: TaskSupervisor;
}): Promise<ControlDispatchResult | null> {
  const classified = classifyControlIntent(params.message);
  if (!classified) return null;
  return await dispatchControlIntent({
    intent: classified.intent,
    ownerId: params.ownerId,
    source: params.source,
    reason: params.message.slice(0, 200),
    bridgeConnected: params.bridgeConnected,
    registry: params.registry,
    supervisor: params.supervisor,
  });
}
