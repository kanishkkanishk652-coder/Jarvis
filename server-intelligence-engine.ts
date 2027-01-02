/**
 * J.A.R.V.I.S. — Stage 8: Unified AI Intelligence Engine
 *
 * Single orchestration layer shared across Web mode, Windows Desktop mode,
 * and future Android clients. Reuses existing modules without duplicating
 * routers, task engines, or databases:
 *   - server-ai-router.ts      (routing, ranking, circuit breaker, telemetry)
 *   - server-ai-context.ts     (context compression, memory retrieval, safety)
 *   - server-ai-providers.ts   (provider adapters & capabilities)
 *   - server-control-router.ts (zero-AI priority interrupt/status commands)
 *   - server-hands-engine.ts   (read-only learned skill matching on SQLite DB)
 *   - server-capability-registry.ts (validated tool discovery & execution)
 *   - server-task-supervisor.ts     (lifecycle, progress, timeouts, cancel)
 */

import {
  buildContextBundle,
  retrieveRelevantMemories,
  sanitizeUntrustedContent,
  selectRelevantTools,
  validateSafeContextUpdate,
  type ContextBundle,
  type MinimalToolDef,
} from './server-ai-context.ts';
import type { AdapterConfig } from './server-ai-providers.ts';
import {
  classifyTaskRoute,
  formatStructuredAiError,
  getCircuitBreakerSnapshot,
  getTelemetrySummary,
  redactErrorSecrets,
  selectRankedCandidates,
  tryLocalInstantReply,
  type CostPreference,
  type ProviderCircuitState,
  type StructuredAiError,
  type TaskRouteCategory,
} from './server-ai-router.ts';
import {
  capabilityRegistry,
  type CapabilityExecutionResult,
} from './server-capability-registry.ts';
import { tryHandlePriorityControlMessage } from './server-control-router.ts';
import {
  ensureHandsRegistryReady,
  routeIntent as routeLearnedSkillIntent,
} from './server-hands-engine.ts';
import { taskSupervisor } from './server-task-supervisor.ts';

export type IntelligenceClientSource = 'chat' | 'voice' | 'api' | 'windows' | 'android';

export type ExecutionPlanKind =
  | 'direct_response'
  | 'learned_skill'
  | 'browser_action'
  | 'windows_desktop_action'
  | 'multi_step_task'
  | 'ai_assisted_task';

export type ExecutionComplexity = 'trivial' | 'low' | 'medium' | 'high';

export interface ExecutionPlan {
  planKind: ExecutionPlanKind;
  taskRoute: TaskRouteCategory;
  complexity: ExecutionComplexity;
  preferLocal: boolean;
  aiRequired: boolean;
  confidence: number;
  reason: string;
  matchedSkill?: {
    id: string;
    name: string;
    version: number;
    confidence: number;
    matchTier?: string;
    extractedVariables: Record<string, string>;
  };
  suggestedCapabilityIds: string[];
  requiresApproval: boolean;
}

export interface UntrustedContentBlock {
  source: 'web_page' | 'document' | 'tool_output' | 'search_result' | 'screen_text' | string;
  content: string;
  maxLen?: number;
}

export interface UnifiedContextOptions {
  message: string;
  ownerId?: string;
  source?: IntelligenceClientSource;
  history?: Array<{ role?: string; text?: string; timestamp?: string }>;
  existingSummary?: string;
  coreInstructions: string;
  personalityDirectives?: string;
  groundingBlock?: string;
  preGroundedBlock?: string;
  untrustedBlocks?: UntrustedContentBlock[];
  workspaceContext?: unknown;
  taskRoute?: TaskRouteCategory;
  maxContextTokens?: number;
  maxActiveTasks?: number;
  maxCapabilities?: number;
  includeCapabilities?: boolean;
  includeActiveTasks?: boolean;
}

export interface SupervisedCapabilityParams {
  capabilityId: string;
  args: unknown;
  ownerId: string;
  source: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  approvalVerified?: boolean;
  grantedPermissions?: ReadonlySet<string>;
  bridgeConnected?: boolean;
  timeoutMs?: number;
  taskName?: string;
  metadata?: Record<string, unknown>;
}

export interface SupervisedCapabilityOutcome {
  taskId: string;
  capabilityId: string;
  ok: boolean;
  status: 'completed' | 'pending_external' | 'cancelling' | 'blocked' | 'failed' | 'timed_out' | 'cancelled';
  message: string;
  data?: unknown;
  clientActions?: Array<{ name: string; args: Record<string, unknown> }>;
  errorCode?: string;
  retryable: boolean;
  quarantined: boolean;
  elapsedMs: number;
}

export interface PrepareUnifiedTurnParams {
  message: string;
  ownerId?: string;
  source: IntelligenceClientSource;
  timezone?: string;
  bridgeConnected?: boolean;
  hasImage?: boolean;
  wantsJson?: boolean;
  checkControl?: boolean;
  checkLocalReply?: boolean;
  checkLearnedSkills?: boolean;
  skillContext?: { activeApp?: string; activeWindowTitle?: string; ownerId?: string };
  candidates?: AdapterConfig[];
  freeOnly?: boolean;
  costPreference?: CostPreference;
  allTools?: MinimalToolDef[];
  webSearchEnabled?: boolean;
  searchTool?: MinimalToolDef;
  hasSavedWorkflows?: boolean;
  maxContextTokens?: number;
}

export interface PrepareUnifiedTurnResult {
  shortCircuit?: {
    kind: 'control_router' | 'local_instant';
    reply: string;
    actions: Array<{ name: string; args: Record<string, unknown> }>;
    model: 'local-control-router' | 'local-instant';
    controlIntent?: unknown;
    tasks?: unknown;
  };
  plan: ExecutionPlan;
  rankedCandidates: AdapterConfig[];
  provisionalTools: MinimalToolDef[];
}

export interface IntelligenceStatusSnapshot {
  ok: true;
  activeTasksCount: number;
  capabilityStats: { total: number; byModule: Record<string, number> };
  circuitBreakers: ProviderCircuitState[];
  routing: {
    activeProvider: string | null;
    activeModel: string | null;
    sessionRequests: number;
    sessionFailures: number;
    providerSwitches: number;
    estimatedTokensSaved: number;
    avgLatencyMs: number;
  };
}

const DEFAULT_MAX_CONTEXT_TOKENS_BY_SOURCE: Record<IntelligenceClientSource, number> = {
  voice: 1800,
  android: 2200,
  chat: 3200,
  windows: 3200,
  api: 3200,
};

const BROWSER_ACTION_RE =
  /\b(browser|chrome|edge|brave|firefox|tab|tabs|webpage|website|url|navigate\s+to|reload\s+page|go\s+back|open\s+https?:|cdp|dom|selector|bookmark|youtube\.com|google\.com)\b/i;

const WINDOWS_DESKTOP_RE =
  /\b(desktop|window|windows|taskbar|notepad|explorer|file\s+explorer|calculator|vs\s*code|vscode|screenshot|screen|mouse|keyboard|click|double\s*click|right\s*click|scroll|type\s+|hotkey|shortcut|press\s+|alt\+tab|win\+|minimize|maximize|close\s+(window|app)|launch\s+|open\s+(app|notepad|calculator|paint|word|excel|folder|settings|terminal))\b/i;

const MULTI_STEP_RE =
  /\b(and\s+then|then\s+(open|click|type|write|send|save|search|create|build|reply|run)|after\s+that|step\s+by\s+step|first\s+.+\s+then|followed\s+by|both\s+.+\s+and\s+(open|send|create|save|update|schedule))\b/i;

const HIGH_RISK_APPROVAL_RE =
  /\b(delete|remove|wipe|format|uninstall|shutdown|restart|reboot|transfer|pay|payment|purchase|buy|send\s+(the\s+)?email|submit\s+form|password|credential|token|registry|admin)\b/i;

const COMPLEX_AI_RE =
  /\b(analyze|architecture|debug|proof|compare.*in\s+detail|deep\s+dive|algorithm|optimize|refactor|write\s+a\s+full|strategy|roadmap|design\s+a|audit|review)\b/i;

const TRIVIAL_GREETING_RE =
  /^(hi|hello|hey|yo|namaste|good\s+(morning|afternoon|evening)|thanks?|thank\s+you|ok|okay|cool|nice|got\s+it|bye)[!?. ]*$/i;

function computeComplexity(message: string, planKind: ExecutionPlanKind, taskRoute: TaskRouteCategory): ExecutionComplexity {
  if (planKind === 'direct_response') return 'trivial';
  if (planKind === 'learned_skill') return 'low';
  if (taskRoute === 'greeting' || TRIVIAL_GREETING_RE.test(message)) return 'trivial';
  if (planKind === 'multi_step_task' || taskRoute === 'complex_reasoning' || COMPLEX_AI_RE.test(message)) {
    return 'high';
  }
  if (
    planKind === 'browser_action' ||
    planKind === 'windows_desktop_action' ||
    taskRoute === 'desktop_planning' ||
    taskRoute === 'web_search' ||
    message.length > 220
  ) {
    return 'medium';
  }
  return 'low';
}

function discoverSuggestedCapabilityIds(message: string, maxItems = 4): string[] {
  try {
    return capabilityRegistry
      .discover({ query: message, limit: maxItems })
      .map((c) => c.id);
  } catch {
    return [];
  }
}

/**
 * Classifies an incoming request into one of the 6 unified execution plans:
 *   1. direct_response        (zero AI: trivial greeting/time/date/control)
 *   2. learned_skill          (zero/minimal AI: matches validated SQLite skill)
 *   3. browser_action         (browser CDP / tab / webpage navigation)
 *   4. windows_desktop_action (Win32 / UIA / local OS action)
 *   5. multi_step_task        (chained compound task)
 *   6. ai_assisted_task       (general reasoning, search, drafting, chat)
 *
 * Always prefers deterministic local execution when a validated skill or local
 * answer can safely handle the request without bypassing approvals.
 */
export function classifyExecutionPlan(opts: {
  message: string;
  hasImage?: boolean;
  wantsJson?: boolean;
  isRecovery?: boolean;
  timezone?: string;
  checkLearnedSkills?: boolean;
  skillContext?: { activeApp?: string; activeWindowTitle?: string; ownerId?: string };
}): ExecutionPlan {
  const clean = String(opts.message || '').trim();
  const taskRoute = classifyTaskRoute(clean, {
    hasImage: opts.hasImage,
    wantsJson: opts.wantsJson,
    isRecovery: opts.isRecovery,
  });
  const requiresApproval = HIGH_RISK_APPROVAL_RE.test(clean);
  const suggestedCapabilityIds = discoverSuggestedCapabilityIds(clean, 4);

  // 1. Direct local response (time/date — zero AI calls)
  if (tryLocalInstantReply(clean, opts.timezone || 'UTC')) {
    return {
      planKind: 'direct_response',
      taskRoute: 'simple_local',
      complexity: 'trivial',
      preferLocal: true,
      aiRequired: false,
      confidence: 1,
      reason: 'Deterministic local instant reply available.',
      suggestedCapabilityIds: [],
      requiresApproval: false,
    };
  }

  // 2. Existing learned skill fast path (read-only lookup on existing SQLite DB)
  if (opts.checkLearnedSkills !== false && clean.length >= 3 && !opts.hasImage && !opts.wantsJson) {
    try {
      const skillRoute = routeLearnedSkillIntent(clean, undefined, opts.skillContext);
      if (
        (skillRoute.routeType === 'learned_skill' ||
          skillRoute.routeType === 'skill_with_variables' ||
          skillRoute.routeType === 'fast_path') &&
        skillRoute.skill &&
        skillRoute.confidence >= 0.72
      ) {
        return {
          planKind: 'learned_skill',
          taskRoute: 'saved_workflow',
          complexity: 'low',
          preferLocal: true,
          aiRequired: false,
          confidence: Number(skillRoute.confidence.toFixed(3)),
          reason: skillRoute.reason || `Matched validated skill "${skillRoute.skill.name}".`,
          matchedSkill: {
            id: skillRoute.skill.id,
            name: skillRoute.skill.name,
            version: skillRoute.skill.version,
            confidence: Number(skillRoute.confidence.toFixed(3)),
            matchTier: skillRoute.matchTier,
            extractedVariables: skillRoute.extractedVariables || {},
          },
          suggestedCapabilityIds,
          requiresApproval,
        };
      }
    } catch {
      // Fall through cleanly if skill registry is unavailable
    }
  }

  const isMultiStep = MULTI_STEP_RE.test(clean) || (clean.split(/\b(?:and then|then|also)\b/i).length >= 3 && clean.length > 35);
  const isBrowser = BROWSER_ACTION_RE.test(clean);
  const isDesktop = WINDOWS_DESKTOP_RE.test(clean);

  // 3. Multi-step compound task
  if (isMultiStep && (isBrowser || isDesktop || /\b(task|email|draft|workflow|skill|file|folder|report|post|video|website)\b/i.test(clean))) {
    return {
      planKind: 'multi_step_task',
      taskRoute: isDesktop || isBrowser ? 'desktop_planning' : taskRoute,
      complexity: 'high',
      preferLocal: false,
      aiRequired: true,
      confidence: 0.84,
      reason: 'Compound multi-step request detected; requires orchestrated execution and verification.',
      suggestedCapabilityIds,
      requiresApproval,
    };
  }

  // 4. Browser action (CDP / tab / URL)
  if (isBrowser) {
    return {
      planKind: 'browser_action',
      taskRoute: 'desktop_planning',
      complexity: computeComplexity(clean, 'browser_action', taskRoute),
      preferLocal: true,
      aiRequired: true,
      confidence: 0.82,
      reason: 'Browser navigation/interaction detected; prefer allow-listed Browser CDP capability.',
      suggestedCapabilityIds,
      requiresApproval,
    };
  }

  // 5. Windows desktop action (UIA / Win32 / OS control)
  if (isDesktop) {
    return {
      planKind: 'windows_desktop_action',
      taskRoute: 'desktop_planning',
      complexity: computeComplexity(clean, 'windows_desktop_action', taskRoute),
      preferLocal: true,
      aiRequired: true,
      confidence: 0.8,
      reason: 'Windows desktop automation detected; route through Desktop Execution Engine with approvals intact.',
      suggestedCapabilityIds,
      requiresApproval,
    };
  }

  // 6. Direct lightweight response for trivial greetings
  if (taskRoute === 'greeting' && clean.length <= 32) {
    return {
      planKind: 'direct_response',
      taskRoute: 'greeting',
      complexity: 'trivial',
      preferLocal: true,
      aiRequired: true,
      confidence: 0.92,
      reason: 'Short greeting; use fastest low-cost model with minimal context.',
      suggestedCapabilityIds: [],
      requiresApproval: false,
    };
  }

  // 7. General AI-assisted task
  return {
    planKind: 'ai_assisted_task',
    taskRoute,
    complexity: computeComplexity(clean, 'ai_assisted_task', taskRoute),
    preferLocal: false,
    aiRequired: true,
    confidence: 0.75,
    reason: `General ${taskRoute} request routed to unified AI provider pipeline.`,
    suggestedCapabilityIds,
    requiresApproval,
  };
}

/**
 * Formats active supervised tasks into compact prompt-safe lines for context injection.
 */
export function getActiveTaskSummaries(ownerId?: string, maxItems = 4): string[] {
  try {
    const active = taskSupervisor.getActiveTasks(ownerId).slice(0, Math.max(0, Math.min(8, maxItems)));
    return active.map((t) => {
      const pct = typeof t.progressPct === 'number' ? ` ${t.progressPct}%` : '';
      const q = t.quarantined ? ' [quarantined]' : '';
      return `${t.name} (${t.module}): ${t.state}${pct}${t.stage ? ` — ${t.stage}` : ''}${q}`;
    });
  } catch {
    return [];
  }
}

/**
 * Builds the shared Stage 8 ContextBundle with:
 *   - conversation history + rolling summary
 *   - scored relevant memory (reusing existing workspaceContext.memories array)
 *   - user-approved instructions/preferences
 *   - active supervised tasks from TaskSupervisor
 *   - compact relevant capabilities from CapabilityRegistry
 *   - sanitized untrusted external data blocks
 *   - strict token budget enforcement
 */
export function buildUnifiedIntelligenceContext(opts: UnifiedContextOptions): ContextBundle {
  const source = opts.source || 'chat';
  const taskRoute = opts.taskRoute || classifyTaskRoute(opts.message);
  const maxContextTokens =
    opts.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS_BY_SOURCE[source] ?? 3200;

  const activeTasksSummary =
    opts.includeActiveTasks === false || taskRoute === 'greeting'
      ? []
      : getActiveTaskSummaries(opts.ownerId, opts.maxActiveTasks ?? 4);

  let capabilitiesSummary = '';
  if (opts.includeCapabilities !== false && taskRoute !== 'greeting') {
    try {
      capabilitiesSummary = capabilityRegistry.getCompactForPrompt(
        opts.message,
        opts.maxCapabilities ?? 6
      );
    } catch {
      capabilitiesSummary = '';
    }
  }

  const sanitizedUntrusted = Array.isArray(opts.untrustedBlocks)
    ? opts.untrustedBlocks
        .map((blk) => sanitizeUntrustedContent(blk.content, blk.source, blk.maxLen ?? 1600))
        .filter(Boolean)
    : [];

  const mergedPreGrounded = [opts.preGroundedBlock ?? '', ...sanitizedUntrusted]
    .filter((s) => s.trim().length > 0)
    .join('\n\n');

  return buildContextBundle({
    currentMessage: opts.message,
    history: Array.isArray(opts.history) ? opts.history : [],
    existingSummary: typeof opts.existingSummary === 'string' ? opts.existingSummary : '',
    coreInstructions: opts.coreInstructions,
    personalityDirectives: opts.personalityDirectives,
    groundingBlock: opts.groundingBlock,
    preGroundedBlock: mergedPreGrounded,
    workspaceContext: opts.workspaceContext,
    activeTasksSummary,
    capabilitiesSummary,
    maxRecentTurns: taskRoute === 'greeting' ? 2 : source === 'voice' ? 4 : 6,
    maxMemories: taskRoute === 'greeting' ? 3 : source === 'voice' ? 5 : 8,
    maxMemoryChars: source === 'voice' ? 500 : 800,
    maxContextTokens,
  });
}

/**
 * Executes a registered capability under full TaskSupervisor lifecycle tracking:
 *   - enforces strict ownership & server-verified approval (never trusts caller args)
 *   - validates args through CapabilityRegistry
 *   - propagates AbortSignal for real cancellation
 *   - enforces bounded timeout and quarantines timed-out tasks
 *   - returns structured, secret-redacted outcome with retry hint
 */
export async function executeSupervisedCapability(
  params: SupervisedCapabilityParams
): Promise<SupervisedCapabilityOutcome> {
  const startedAt = Date.now();
  const def = capabilityRegistry.get(params.capabilityId);
  if (!def) {
    return {
      taskId: '',
      capabilityId: params.capabilityId,
      ok: false,
      status: 'failed',
      message: `Unknown capability "${params.capabilityId}".`,
      errorCode: 'UNKNOWN_CAPABILITY',
      retryable: false,
      quarantined: false,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const task = taskSupervisor.startTask({
    ownerId: params.ownerId,
    name: params.taskName || def.name,
    module: def.module,
    capabilityId: def.id,
    state: 'running',
    stage: `Executing ${def.name}`,
    progressPct: 10,
    cancellable: def.cancellable,
    idempotent: def.idempotent,
    source: params.source,
    metadata: params.metadata,
  });

  const controller = new AbortController();
  const supervisorSignal = taskSupervisor.getAbortSignal(task.id);
  const onSupervisorAbort = () => controller.abort();
  if (supervisorSignal) {
    if (supervisorSignal.aborted) {
      controller.abort();
    } else {
      supervisorSignal.addEventListener('abort', onSupervisorAbort, { once: true });
    }
  }

  const timeoutMs = Math.max(50, Math.min(120_000, params.timeoutMs ?? 20_000));
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    if (controller.signal.aborted) {
      taskSupervisor.confirmTaskCancelled(task.id, params.ownerId, 'Cancelled before execution started.');
      return {
        taskId: task.id,
        capabilityId: def.id,
        ok: false,
        status: 'cancelled',
        message: 'Task cancelled before execution started.',
        errorCode: 'CANCELLED',
        retryable: false,
        quarantined: false,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const execPromise: Promise<CapabilityExecutionResult> = capabilityRegistry.execute(
      def.id,
      params.args,
      {
        ownerId: params.ownerId,
        source: params.source,
        taskId: task.id,
        // Never allow untrusted callers to forge approval via args — only explicit server param
        approvalVerified: params.approvalVerified === true,
        grantedPermissions: params.grantedPermissions,
        bridgeConnected: params.bridgeConnected,
        signal: controller.signal,
      }
    );

    const timeoutPromise = new Promise<CapabilityExecutionResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({
          ok: false,
          status: 'failed',
          errorCode: 'TIMEOUT',
          message: `Capability "${def.id}" timed out after ${timeoutMs}ms.`,
        });
      }, timeoutMs);
    });

    const result = await Promise.race([execPromise, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    if (timedOut) {
      taskSupervisor.markTaskTimedOut(task.id, params.ownerId, result.message, { quarantined: true });
      return {
        taskId: task.id,
        capabilityId: def.id,
        ok: false,
        status: 'timed_out',
        message: redactErrorSecrets(result.message),
        errorCode: 'TIMEOUT',
        retryable: def.idempotent,
        quarantined: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (controller.signal.aborted) {
      taskSupervisor.confirmTaskCancelled(task.id, params.ownerId, 'Task cancelled during execution.');
      return {
        taskId: task.id,
        capabilityId: def.id,
        ok: false,
        status: 'cancelled',
        message: 'Task cancelled during execution.',
        errorCode: 'CANCELLED',
        retryable: false,
        quarantined: false,
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (result.ok) {
      if (result.status === 'pending_external') {
        taskSupervisor.updateTaskProgress(
          task.id,
          { state: 'running', stage: result.message, progressPct: 50 },
          params.ownerId
        );
      } else if (result.status === 'cancelling') {
        taskSupervisor.updateTaskProgress(
          task.id,
          { stage: result.message, progressPct: 80 },
          params.ownerId
        );
      } else {
        taskSupervisor.completeTask(task.id, params.ownerId, redactErrorSecrets(result.message, 220));
      }
      return {
        taskId: task.id,
        capabilityId: def.id,
        ok: true,
        status: result.status || 'completed',
        message: redactErrorSecrets(result.message, 400),
        data: result.data,
        clientActions: result.clientActions,
        retryable: false,
        quarantined: false,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const cleanMsg = redactErrorSecrets(result.message || `Capability "${def.id}" failed.`, 300);
    if (result.errorCode === 'APPROVAL_REQUIRED') {
      taskSupervisor.updateTaskProgress(
        task.id,
        { state: 'waiting_for_approval', approvalPrompt: cleanMsg, stage: 'Waiting for user approval' },
        params.ownerId
      );
    } else if (result.status === 'blocked') {
      taskSupervisor.updateTaskProgress(
        task.id,
        { state: 'blocked', stage: cleanMsg },
        params.ownerId
      );
    } else {
      taskSupervisor.failTask(task.id, params.ownerId, cleanMsg);
    }
    return {
      taskId: task.id,
      capabilityId: def.id,
      ok: false,
      status: result.status || 'failed',
      message: cleanMsg,
      errorCode: result.errorCode || 'HANDLER_ERROR',
      retryable: result.errorCode === 'HANDLER_ERROR' && def.idempotent,
      quarantined: false,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const cleanMsg = redactErrorSecrets(err instanceof Error ? err.message : 'Capability execution failed.', 300);
    taskSupervisor.failTask(task.id, params.ownerId, cleanMsg);
    return {
      taskId: task.id,
      capabilityId: def.id,
      ok: false,
      status: 'failed',
      message: cleanMsg,
      errorCode: 'HANDLER_EXCEPTION',
      retryable: def.idempotent,
      quarantined: false,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (supervisorSignal) {
      supervisorSignal.removeEventListener('abort', onSupervisorAbort);
    }
  }
}

/**
 * Unified turn preparation shared by /api/jarvis/chat, /api/jarvis/chat/stream,
 * and voice requests (source: 'voice').
 */
export async function prepareUnifiedTurn(
  params: PrepareUnifiedTurnParams
): Promise<PrepareUnifiedTurnResult> {
  const cleanMessage = String(params.message || '').trim();
  const controlSource: 'voice' | 'chat' = params.source === 'voice' ? 'voice' : 'chat';

  // 0. Priority deterministic control & interrupt router (0 AI calls)
  if (params.checkControl !== false && params.ownerId) {
    const controlResult = await tryHandlePriorityControlMessage({
      message: cleanMessage,
      ownerId: params.ownerId,
      source: controlSource,
      bridgeConnected: params.bridgeConnected,
    });
    if (controlResult) {
      return {
        shortCircuit: {
          kind: 'control_router',
          reply: controlResult.reply,
          actions: controlResult.actions,
          model: 'local-control-router',
          controlIntent: controlResult.intent,
          tasks: controlResult.tasks,
        },
        plan: {
          planKind: 'direct_response',
          taskRoute: 'simple_local',
          complexity: 'trivial',
          preferLocal: true,
          aiRequired: false,
          confidence: 1,
          reason: 'Handled deterministically by TaskSupervisor priority control router.',
          suggestedCapabilityIds: [],
          requiresApproval: false,
        },
        rankedCandidates: [],
        provisionalTools: [],
      };
    }
  }

  // 1. Local instant reply (time/date — 0 AI calls)
  if (params.checkLocalReply !== false) {
    const instantReply = tryLocalInstantReply(cleanMessage, params.timezone || 'UTC');
    if (instantReply) {
      return {
        shortCircuit: {
          kind: 'local_instant',
          reply: instantReply,
          actions: [],
          model: 'local-instant',
        },
        plan: {
          planKind: 'direct_response',
          taskRoute: 'simple_local',
          complexity: 'trivial',
          preferLocal: true,
          aiRequired: false,
          confidence: 1,
          reason: 'Deterministic local instant reply.',
          suggestedCapabilityIds: [],
          requiresApproval: false,
        },
        rankedCandidates: [],
        provisionalTools: [],
      };
    }
  }

  // Ensure existing SQLite skill registry is ready for read-only classification
  if (params.checkLearnedSkills !== false) {
    try {
      await ensureHandsRegistryReady();
    } catch {
      // Non-fatal: continue without learned skills
    }
  }

  // 2. Unified 6-way execution plan
  const plan = classifyExecutionPlan({
    message: cleanMessage,
    hasImage: params.hasImage,
    wantsJson: params.wantsJson,
    timezone: params.timezone,
    checkLearnedSkills: params.checkLearnedSkills,
    skillContext: {
      ...(params.skillContext ?? {}),
      ownerId: params.skillContext?.ownerId ?? params.ownerId,
    },
  });

  // 3. Tool filtering (minimal schema token footprint)
  const provisionalTools =
    Array.isArray(params.allTools) && params.allTools.length > 0
      ? selectRelevantTools(cleanMessage, params.allTools, {
          supportsTools: true,
          includeSearchTool: Boolean(params.webSearchEnabled),
          searchTool: params.searchTool,
          hasSavedWorkflows: Boolean(params.hasSavedWorkflows),
        })
      : [];

  // 4. Unified candidate ranking (complexity + capabilities + latency + availability + cost + circuit breaker)
  const rawCandidates = Array.isArray(params.candidates) ? params.candidates : [];
  const effectiveCostPref: CostPreference =
    params.costPreference ??
    (params.freeOnly
      ? 'free_first'
      : plan.complexity === 'high'
        ? 'quality_first'
        : plan.complexity === 'trivial' || plan.complexity === 'low'
          ? 'free_first'
          : 'balanced');

  const rankedCandidates =
    rawCandidates.length > 0
      ? selectRankedCandidates(rawCandidates, plan.taskRoute, {
          freeOnly: params.freeOnly,
          requireTools: provisionalTools.length > 0 && plan.taskRoute === 'desktop_planning',
          requireVision: Boolean(params.hasImage),
          requireJson: Boolean(params.wantsJson),
          costPreference: effectiveCostPref,
          preferLowLatency: params.source === 'voice' || plan.complexity === 'trivial',
          skipOpenCircuits: true,
          ownerId: params.ownerId,
        })
      : [];

  return {
    plan,
    rankedCandidates,
    provisionalTools,
  };
}

/**
 * Secret-free read-only diagnostic snapshot of the unified intelligence layer.
 */
export function getIntelligenceStatusSnapshot(
  ownerId?: string,
  opts?: { isPlatformOwner?: boolean }
): IntelligenceStatusSnapshot {
  const isPlatOwner = opts?.isPlatformOwner === true;
  const scopedOwner = !isPlatOwner && ownerId ? ownerId.trim() : undefined;
  const telemetry = scopedOwner ? getTelemetrySummary(scopedOwner) : getTelemetrySummary();
  const breakers = scopedOwner
    ? getCircuitBreakerSnapshot(Date.now(), scopedOwner)
    : getCircuitBreakerSnapshot();
  const activeTasksCount = scopedOwner
    ? taskSupervisor.getActiveTasks(scopedOwner).length
    : ownerId
      ? taskSupervisor.getActiveTasks(ownerId).length
      : taskSupervisor.getActiveTasks().length;
  return {
    ok: true,
    activeTasksCount,
    capabilityStats: capabilityRegistry.getStats(),
    circuitBreakers: breakers,
    routing: {
      activeProvider: telemetry.activeProvider,
      activeModel: telemetry.activeModel,
      sessionRequests: telemetry.session.totalRequests,
      sessionFailures: telemetry.session.failedRequests,
      providerSwitches: telemetry.session.providerSwitches,
      estimatedTokensSaved: telemetry.session.estimatedTokensSaved,
      avgLatencyMs: telemetry.session.avgLatencyMs,
    },
  };
}

// Re-export key Stage 8 primitives for single-module consumption across routes & tests
export {
  formatStructuredAiError,
  retrieveRelevantMemories,
  sanitizeUntrustedContent,
  validateSafeContextUpdate,
  type StructuredAiError,
};
