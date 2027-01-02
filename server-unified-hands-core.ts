/**
 * Stage 10.4: Unified High-Performance Hands Engine
 *
 * Coordinates Windows Desktop Hands and Android Hands over a single shared execution core:
 * - Reuses existing SQLite skill registry & matcher (`server-hands-engine.ts`)
 * - Reuses existing perception cache & event policy (`server-perception-engine.ts`)
 * - Enforces owner isolation, cancellation, precondition checks, bounded recovery,
 *   and strict non-idempotent action protection across platforms.
 *
 * Does NOT create a duplicate skill database, task supervisor, AI router, or device registry.
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  HYBRID_PARALLEL_SAFE_ACTIONS,
  buildSkillCompoundBatch,
  classifyHybridStepSafety,
  routeIntent,
  type CompiledSkillRecord,
  type EngineCapabilities,
} from './server-hands-engine.ts';
import {
  sharedPerceptionEngine,
  isSensitiveContext,
  type ObservationSourceChoice,
} from './server-perception-engine.ts';

export type HandsPlatform = 'windows' | 'android';

export type HandsExecutionTier =
  | 'skill'
  | 'deterministic_native'
  | 'partial_workflow'
  | 'ai_fallback';

export type AdaptiveObservationLevel =
  | 'cached'
  | 'event'
  | 'targeted'
  | 'full'
  | 'visual_fallback';

export interface UnifiedHandsActionStep {
  id: string;
  mode: 'system' | 'browser' | 'uia' | 'vision' | 'accessibility';
  action: string;
  targetLabel?: string;
  title?: string;
  selector?: string;
  text?: string;
  url?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  precondition?: {
    expectedAppContext?: string;
    expectedWindowOrTabId?: string;
    requireUnchangedEpoch?: number;
  };
  parallelSafe?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
}

export interface UnifiedHandsStepResult {
  stepId: string;
  action: string;
  ok: boolean;
  elapsedMs: number;
  retriesUsed: number;
  screenChanged?: boolean;
  newPerceptionEpoch?: number;
  error?: string;
  blockedByApproval?: boolean;
  blockedBySafety?: boolean;
  cancelled?: boolean;
}

export interface HandsPlatformCapabilities {
  platform: HandsPlatform;
  system: boolean;
  browser: boolean;
  uia: boolean;
  accessibility: boolean;
  vision: boolean;
  visualConsentGranted: boolean;
}

export interface HandsPlatformAdapter {
  readonly platform: HandsPlatform;
  getCapabilities(): HandsPlatformCapabilities;
  executeStep(
    step: UnifiedHandsActionStep,
    ctx: { ownerId: string; taskId: string; signal?: AbortSignal }
  ): Promise<{
    ok: boolean;
    screenChanged?: boolean;
    activeContext?: string;
    error?: string;
    transient?: boolean;
    simulated?: boolean;
  }>;
  refreshObservation(
    level: AdaptiveObservationLevel,
    ctx: { ownerId: string; taskId: string; target?: string; signal?: AbortSignal }
  ): Promise<{
    ok: boolean;
    epoch: number;
    activeContext?: string;
    sensitive?: boolean;
    simulated?: boolean;
  }>;
}

export interface UnifiedRouteDecision {
  tier: HandsExecutionTier;
  aiCallsRequired: number;
  matchedSkill?: CompiledSkillRecord;
  extractedVariables?: Record<string, string>;
  deterministicAction?: UnifiedHandsActionStep;
  reason: string;
  routeLatencyMs: number;
  platform: HandsPlatform;
}

export interface UnifiedBatchExecutionResult {
  ok: boolean;
  taskId: string;
  platform: HandsPlatform;
  ownerId: string;
  tier: HandsExecutionTier;
  aiCalls: number;
  stepsTotal: number;
  stepsCompleted: number;
  results: UnifiedHandsStepResult[];
  cancelled: boolean;
  pausedForApproval: boolean;
  cacheInvalidations: number;
  recoveryAttempts: number;
  totalElapsedMs: number;
  simulated: boolean;
  observationLevelsUsed: AdaptiveObservationLevel[];
  error?: string;
}

export interface PlatformTelemetryBucket {
  platform: HandsPlatform;
  runs: number;
  zeroAiRuns: number;
  aiFallbackRuns: number;
  stepsExecuted: number;
  recoveryAttempts: number;
  cacheHits: number;
  cacheInvalidations: number;
  latenciesMs: number[];
  simulatedRuns: number;
  lastUpdatedMs: number;
}

export const NON_IDEMPOTENT_ACTIONS = new Set<string>([
  'send',
  'send_message',
  'send_email',
  'publish',
  'post',
  'delete',
  'remove',
  'pay',
  'purchase',
  'order',
  'checkout',
  'transfer',
  'wire',
  'submit',
  'approve',
  'confirm_payment',
  'place_order',
]);

const NON_IDEMPOTENT_LABEL_RE =
  /\b(pay|payment|purchase|buy\s+now|checkout|place\s+order|transfer|wire|send\s+money|delete\s+permanently|remove\s+account|publish|submit\s+order|confirm\s+transfer)\b/i;

export function isNonIdempotentAction(step: { action: string; targetLabel?: string; text?: string }): boolean {
  const act = String(step.action || '').trim().toLowerCase();
  if (NON_IDEMPOTENT_ACTIONS.has(act)) return true;
  if (NON_IDEMPOTENT_LABEL_RE.test(`${step.targetLabel || ''} ${step.text || ''}`)) return true;
  return false;
}

export function canAutoRetryStep(
  step: { action: string; targetLabel?: string; text?: string },
  opts?: { transient?: boolean; attemptsSoFar?: number; maxRetries?: number }
): boolean {
  if (isNonIdempotentAction(step)) return false;
  if (opts?.transient === false) return false;
  const max = Math.max(0, Math.min(2, opts?.maxRetries ?? 1));
  return (opts?.attemptsSoFar ?? 0) < max;
}

export function isParallelSafeStep(step: UnifiedHandsActionStep): boolean {
  if (step.parallelSafe === false) return false;
  if (isNonIdempotentAction(step)) return false;
  if (step.precondition) return false;
  return Boolean(step.parallelSafe) || HYBRID_PARALLEL_SAFE_ACTIONS.has(step.action);
}

// Per-owner, per-platform perception epoch and telemetry
const ownerPerceptionEpochs = new Map<string, number>();
const ownerTelemetry = new Map<string, Record<HandsPlatform, PlatformTelemetryBucket>>();
const ownerLastContext = new Map<string, string>();

function epochKey(ownerId: string, platform: HandsPlatform): string {
  return `${ownerId}::${platform}`;
}

export function getPerceptionEpoch(ownerId: string, platform: HandsPlatform): number {
  return ownerPerceptionEpochs.get(epochKey(ownerId, platform)) ?? 0;
}

export function invalidatePerceptionEpoch(ownerId: string, platform: HandsPlatform): number {
  const k = epochKey(ownerId, platform);
  const next = (ownerPerceptionEpochs.get(k) ?? 0) + 1;
  ownerPerceptionEpochs.set(k, next);
  const bucket = ensureTelemetryBucket(ownerId, platform);
  bucket.cacheInvalidations += 1;
  bucket.lastUpdatedMs = Date.now();
  return next;
}

function ensureTelemetryBucket(ownerId: string, platform: HandsPlatform): PlatformTelemetryBucket {
  if (!ownerId || !ownerId.trim()) {
    throw new Error('Authenticated ownerId is required for unified hands telemetry.');
  }
  let entry = ownerTelemetry.get(ownerId);
  if (!entry) {
    entry = {
      windows: createEmptyBucket('windows'),
      android: createEmptyBucket('android'),
    };
    ownerTelemetry.set(ownerId, entry);
  }
  return entry[platform];
}

function createEmptyBucket(platform: HandsPlatform): PlatformTelemetryBucket {
  return {
    platform,
    runs: 0,
    zeroAiRuns: 0,
    aiFallbackRuns: 0,
    stepsExecuted: 0,
    recoveryAttempts: 0,
    cacheHits: 0,
    cacheInvalidations: 0,
    latenciesMs: [],
    simulatedRuns: 0,
    lastUpdatedMs: Date.now(),
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function getUnifiedHandsTelemetry(ownerId: string) {
  if (!ownerId || !ownerId.trim()) {
    throw new Error('Authenticated ownerId is required.');
  }
  const win = ensureTelemetryBucket(ownerId, 'windows');
  const andr = ensureTelemetryBucket(ownerId, 'android');
  const summarize = (b: PlatformTelemetryBucket) => ({
    platform: b.platform,
    runs: b.runs,
    zeroAiRuns: b.zeroAiRuns,
    aiFallbackRuns: b.aiFallbackRuns,
    stepsExecuted: b.stepsExecuted,
    recoveryAttempts: b.recoveryAttempts,
    cacheHits: b.cacheHits,
    cacheInvalidations: b.cacheInvalidations,
    simulatedRuns: b.simulatedRuns,
    avgLatencyMs:
      b.latenciesMs.length > 0
        ? Number((b.latenciesMs.reduce((s, v) => s + v, 0) / b.latenciesMs.length).toFixed(2))
        : 0,
    p95LatencyMs: percentile(b.latenciesMs, 95),
    lastUpdatedMs: b.lastUpdatedMs,
  });
  return {
    windows: summarize(win),
    android: summarize(andr),
    totalZeroAiRatio:
      win.runs + andr.runs > 0
        ? Number(((win.zeroAiRuns + andr.zeroAiRuns) / (win.runs + andr.runs)).toFixed(3))
        : 1,
  };
}

export function resetUnifiedHandsForOwner(ownerId: string): void {
  ownerTelemetry.delete(ownerId);
  ownerPerceptionEpochs.delete(epochKey(ownerId, 'windows'));
  ownerPerceptionEpochs.delete(epochKey(ownerId, 'android'));
  ownerLastContext.delete(epochKey(ownerId, 'windows'));
  ownerLastContext.delete(epochKey(ownerId, 'android'));
}

/**
 * Deterministic native intent parser for trivial 0-AI actions on Windows & Android.
 */
function matchDeterministicNativeAction(
  goal: string,
  platform: HandsPlatform
): UnifiedHandsActionStep | null {
  const g = goal.trim().toLowerCase();
  if (!g) return null;

  if (platform === 'android') {
    if (/^(go\s+)?back$/.test(g)) {
      return { id: 'det_back', mode: 'accessibility', action: 'navigate_back', targetLabel: 'System Back' };
    }
    if (/^(go\s+)?home$/.test(g)) {
      return { id: 'det_home', mode: 'accessibility', action: 'navigate_home', targetLabel: 'System Home' };
    }
    if (/^(open\s+)?recents?$/.test(g)) {
      return { id: 'det_recents', mode: 'accessibility', action: 'navigate_recents', targetLabel: 'Recent Apps' };
    }
    if (/^scroll\s+(down|up|left|right)$/.test(g)) {
      const dir = g.split(/\s+/)[1] as 'up' | 'down' | 'left' | 'right';
      return { id: `det_scroll_${dir}`, mode: 'accessibility', action: 'scroll', direction: dir, targetLabel: `Scroll ${dir}` };
    }
    const tapMatch = goal.trim().match(/^(?:tap|press|click)\s+(?:on\s+)?["']?([^"']{1,64})["']?$/i);
    if (tapMatch) {
      return { id: 'det_tap', mode: 'accessibility', action: 'tap', targetLabel: tapMatch[1].trim() };
    }
  } else {
    const winMatch = goal.trim().match(/^(?:focus|switch\s+to|find\s+window)\s+["']?([^"']{1,80})["']?$/i);
    if (winMatch) {
      return { id: 'det_focus', mode: 'system', action: 'find_window', title: winMatch[1].trim(), targetLabel: winMatch[1].trim() };
    }
    if (/^scroll\s+(down|up)$/.test(g)) {
      const dir = g.split(/\s+/)[1] as 'up' | 'down';
      return { id: `det_win_scroll_${dir}`, mode: 'uia', action: 'scroll', direction: dir, targetLabel: `Scroll ${dir}` };
    }
  }
  return null;
}

/**
 * Zero-Unnecessary-AI Router:
 *   1. Validated saved skill (`skill`, 0 AI calls)
 *   2. Native deterministic action (`deterministic_native`, 0 AI calls)
 *   3. Partial workflow match (`partial_workflow`, 1 planning call for delta)
 *   4. Full AI fallback (`ai_fallback`, 1+ planning calls)
 */
export function routeUnifiedHandsIntent(
  goal: string,
  ownerId: string,
  platform: HandsPlatform,
  opts?: { capabilities?: Partial<EngineCapabilities>; variables?: Record<string, string> }
): UnifiedRouteDecision {
  if (!ownerId || !ownerId.trim()) {
    throw new Error('Authenticated ownerId is required for unified hands routing.');
  }
  const t0 = performance.now();

  // 1. Existing SQLite skill matcher (strictly owner-scoped)
  const routeRes = routeIntent(goal, opts?.variables, { ownerId });
  if (routeRes.skill && (routeRes.routeType === 'learned_skill' || routeRes.routeType === 'fast_path' || routeRes.confidence >= 0.7)) {
    return {
      tier: 'skill',
      aiCallsRequired: 0,
      matchedSkill: routeRes.skill,
      extractedVariables: { ...(routeRes.extractedVariables || {}), ...(opts?.variables || {}) },
      reason: `Matched validated owner skill "${routeRes.skill.name}" (${routeRes.routeType}) with 0 AI calls.`,
      routeLatencyMs: Number((performance.now() - t0).toFixed(2)),
      platform,
    };
  }

  // 2. Native deterministic shortcut
  const det = matchDeterministicNativeAction(goal, platform);
  if (det) {
    return {
      tier: 'deterministic_native',
      aiCallsRequired: 0,
      deterministicAction: det,
      reason: `Matched deterministic native ${platform} action "${det.action}" with 0 AI calls.`,
      routeLatencyMs: Number((performance.now() - t0).toFixed(2)),
      platform,
    };
  }

  // 3. Partial skill overlap -> reuse steps, only plan the delta
  if (routeRes.skill && routeRes.confidence >= 0.4) {
    return {
      tier: 'partial_workflow',
      aiCallsRequired: 1,
      matchedSkill: routeRes.skill,
      extractedVariables: opts?.variables,
      reason: `Partial match (${routeRes.confidence.toFixed(2)}) on skill "${routeRes.skill.name}"; AI plans only missing steps.`,
      routeLatencyMs: Number((performance.now() - t0).toFixed(2)),
      platform,
    };
  }

  // 4. AI fallback required
  return {
    tier: 'ai_fallback',
    aiCallsRequired: 1,
    reason: 'No matching skill or deterministic native action found; requires AI planning.',
    routeLatencyMs: Number((performance.now() - t0).toFixed(2)),
    platform,
  };
}

/**
 * Selects the cheapest valid observation level using existing perception engine policy:
 * cached -> event -> targeted -> full -> visual_fallback
 */
export function selectAdaptiveObservationLevel(opts: {
  ownerId: string;
  platform: HandsPlatform;
  appContext?: string;
  windowOrTabId?: string;
  target?: string;
  expectedEpoch?: number;
  screenChangedRecently?: boolean;
  visualConsentGranted?: boolean;
  sensitiveContext?: boolean;
}): { level: AdaptiveObservationLevel; sourceChoice: ObservationSourceChoice; cacheValid: boolean; reason: string } {
  const currentEpoch = getPerceptionEpoch(opts.ownerId, opts.platform);
  const lastCtx = ownerLastContext.get(epochKey(opts.ownerId, opts.platform));
  const contextChanged = Boolean(opts.appContext && lastCtx && opts.appContext !== lastCtx);
  const epochStale = typeof opts.expectedEpoch === 'number' && opts.expectedEpoch !== currentEpoch;
  const sensitive = Boolean(opts.sensitiveContext || isSensitiveContext(opts.appContext) || isSensitiveContext(opts.target));

  if (sensitive) {
    return {
      level: 'event',
      sourceChoice: 'recent_event',
      cacheValid: false,
      reason: 'Sensitive window or field detected; visual capture blocked, using privacy-filtered events only.',
    };
  }

  if (!opts.screenChangedRecently && !contextChanged && !epochStale) {
    const bucket = ensureTelemetryBucket(opts.ownerId, opts.platform);
    bucket.cacheHits += 1;
    bucket.lastUpdatedMs = Date.now();
    return {
      level: 'cached',
      sourceChoice: 'cached_uia',
      cacheValid: true,
      reason: 'Perception epoch and active context unchanged; reusing cached state.',
    };
  }

  if (opts.screenChangedRecently || contextChanged) {
    invalidatePerceptionEpoch(opts.ownerId, opts.platform);
  }

  const decision = sharedPerceptionEngine.decideObservationStrategy({
    ownerId: opts.ownerId,
    scope: 'window',
    identity: opts.windowOrTabId || opts.appContext,
    targetElement: opts.target,
    cdpConnected: opts.platform === 'windows',
    uiaAvailable: opts.platform === 'windows',
    sensitiveWindow: sensitive,
  });

  if (opts.target) {
    return {
      level: 'targeted',
      sourceChoice: decision.source,
      cacheValid: false,
      reason: `Cache invalidated; performing targeted refresh for "${opts.target}".`,
    };
  }
  if (opts.platform === 'windows' && (decision.source === 'targeted_uia' || decision.source === 'cached_uia' || decision.source === 'browser_ax_tree')) {
    return {
      level: 'full',
      sourceChoice: decision.source,
      cacheValid: false,
      reason: 'Refreshing UI Automation hierarchy after state change.',
    };
  }
  if (opts.platform === 'android') {
    return {
      level: 'full',
      sourceChoice: 'recent_event',
      cacheValid: false,
      reason: 'Refreshing Android Accessibility tree after state change.',
    };
  }
  if (opts.visualConsentGranted) {
    return {
      level: 'visual_fallback',
      sourceChoice: 'targeted_screenshot',
      cacheValid: false,
      reason: 'Structured tree unavailable; falling back to explicitly authorized visual capture.',
    };
  }
  return {
    level: 'event',
    sourceChoice: decision.source,
    cacheValid: false,
    reason: 'Visual capture not authorized; relying on structured events.',
  };
}

/**
 * Validates step ordering and groups consecutive parallel-safe steps.
 */
export function groupStepsForBatchExecution(steps: UnifiedHandsActionStep[]): UnifiedHandsActionStep[][] {
  const groups: UnifiedHandsActionStep[][] = [];
  let currentParallel: UnifiedHandsActionStep[] = [];

  for (const step of steps) {
    if (isParallelSafeStep(step)) {
      currentParallel.push(step);
    } else {
      if (currentParallel.length > 0) {
        groups.push(currentParallel);
        currentParallel = [];
      }
      groups.push([step]);
    }
  }
  if (currentParallel.length > 0) {
    groups.push(currentParallel);
  }
  return groups;
}

/**
 * Executes a validated batch over any HandsPlatformAdapter (Windows or Android)
 * with ordering, preconditions, cancellation, adaptive observation, approval gates,
 * and bounded non-idempotent-safe recovery.
 */
export async function executeUnifiedHandsBatch(opts: {
  ownerId: string;
  adapter: HandsPlatformAdapter;
  steps: UnifiedHandsActionStep[];
  tier?: HandsExecutionTier;
  aiCalls?: number;
  approvedStepIds?: Set<string>;
  signal?: AbortSignal;
  maxRetriesPerStep?: number;
  taskId?: string;
}): Promise<UnifiedBatchExecutionResult> {
  if (!opts.ownerId || !opts.ownerId.trim()) {
    throw new Error('Authenticated ownerId is required for unified hands execution.');
  }

  const t0 = performance.now();
  const taskId = opts.taskId || `uh_${crypto.randomBytes(5).toString('hex')}_${Date.now()}`;
  const platform = opts.adapter.platform;
  const caps = opts.adapter.getCapabilities();
  const tier: HandsExecutionTier = opts.tier || 'skill';
  const aiCalls = opts.aiCalls ?? (tier === 'skill' || tier === 'deterministic_native' ? 0 : 1);

  const results: UnifiedHandsStepResult[] = [];
  const obsLevelsUsed: AdaptiveObservationLevel[] = [];
  let cancelled = false;
  let pausedForApproval = false;
  let cacheInvalidations = 0;
  let recoveryAttempts = 0;
  let anySimulated = false;
  let fatalError: string | undefined;

  const groups = groupStepsForBatchExecution(opts.steps);

  const runSingleStep = async (step: UnifiedHandsActionStep): Promise<UnifiedHandsStepResult> => {
    const s0 = performance.now();

    if (opts.signal?.aborted) {
      cancelled = true;
      return {
        stepId: step.id,
        action: step.action,
        ok: false,
        elapsedMs: 0,
        retriesUsed: 0,
        cancelled: true,
        error: 'Cancelled before execution.',
      };
    }

    // Platform capability check: never execute Windows-only mode on Android or vice versa
    if (platform === 'android' && step.mode === 'uia') {
      return {
        stepId: step.id,
        action: step.action,
        ok: false,
        elapsedMs: 0,
        retriesUsed: 0,
        blockedBySafety: true,
        error: 'Windows UI Automation step is incompatible with Android adapter.',
      };
    }
    if (platform === 'windows' && step.mode === 'accessibility') {
      return {
        stepId: step.id,
        action: step.action,
        ok: false,
        elapsedMs: 0,
        retriesUsed: 0,
        blockedBySafety: true,
        error: 'Android Accessibility step is incompatible with Windows adapter.',
      };
    }

    // Sensitive / visual consent gate
    if (step.mode === 'vision' && !caps.visualConsentGranted) {
      return {
        stepId: step.id,
        action: step.action,
        ok: false,
        elapsedMs: 0,
        retriesUsed: 0,
        blockedBySafety: true,
        error: 'Visual perception/action requires explicit active capture consent.',
      };
    }

    // Reuse existing safety classifier + non-idempotent approval check
    const safety = classifyHybridStepSafety({
      mode: step.mode === 'accessibility' ? 'uia' : step.mode,
      action: step.action,
      targetLabel: step.targetLabel,
      text: step.text,
      url: step.url,
    });
    const needsApproval = Boolean(step.requiresConfirmation || safety.requiresConfirmation || isNonIdempotentAction(step));
    if (needsApproval && !opts.approvedStepIds?.has(step.id)) {
      pausedForApproval = true;
      return {
        stepId: step.id,
        action: step.action,
        ok: false,
        elapsedMs: 0,
        retriesUsed: 0,
        blockedByApproval: true,
        error: safety.safetyReason || step.safetyReason || `Explicit confirmation required for "${step.action}".`,
      };
    }

    // Precondition check
    if (step.precondition) {
      const currentEpoch = getPerceptionEpoch(opts.ownerId, platform);
      const currentCtx = ownerLastContext.get(epochKey(opts.ownerId, platform));
      const epochMismatch =
        typeof step.precondition.requireUnchangedEpoch === 'number' &&
        step.precondition.requireUnchangedEpoch !== currentEpoch;
      const ctxMismatch =
        Boolean(step.precondition.expectedAppContext) &&
        Boolean(currentCtx) &&
        step.precondition.expectedAppContext !== currentCtx;

      if (epochMismatch || ctxMismatch) {
        const obs = selectAdaptiveObservationLevel({
          ownerId: opts.ownerId,
          platform,
          appContext: currentCtx,
          target: step.targetLabel,
          expectedEpoch: step.precondition.requireUnchangedEpoch,
          screenChangedRecently: true,
          visualConsentGranted: caps.visualConsentGranted,
        });
        obsLevelsUsed.push(obs.level);
        cacheInvalidations++;
        await opts.adapter.refreshObservation(obs.level, {
          ownerId: opts.ownerId,
          taskId,
          target: step.targetLabel,
          signal: opts.signal,
        });
        return {
          stepId: step.id,
          action: step.action,
          ok: false,
          elapsedMs: Number((performance.now() - s0).toFixed(2)),
          retriesUsed: 0,
          screenChanged: true,
          newPerceptionEpoch: getPerceptionEpoch(opts.ownerId, platform),
          error: 'Precondition failed: screen state changed since plan was built.',
        };
      }
    }

    // Execute with bounded recovery (strictly blocking auto-retry on non-idempotent actions)
    const maxRetries = Math.max(0, Math.min(2, opts.maxRetriesPerStep ?? 1));
    let attempts = 0;
    let lastErr: string | undefined;
    let screenChanged = false;

    while (attempts <= maxRetries) {
      if (opts.signal?.aborted) {
        cancelled = true;
        return {
          stepId: step.id,
          action: step.action,
          ok: false,
          elapsedMs: Number((performance.now() - s0).toFixed(2)),
          retriesUsed: attempts,
          cancelled: true,
          error: 'Cancelled mid-step.',
        };
      }

      const execRes = await opts.adapter.executeStep(step, {
        ownerId: opts.ownerId,
        taskId,
        signal: opts.signal,
      });
      if (execRes.simulated) anySimulated = true;
      if (execRes.activeContext) {
        ownerLastContext.set(epochKey(opts.ownerId, platform), execRes.activeContext);
      }

      if (execRes.ok) {
        if (execRes.screenChanged) {
          screenChanged = true;
          invalidatePerceptionEpoch(opts.ownerId, platform);
          cacheInvalidations++;
        }
        return {
          stepId: step.id,
          action: step.action,
          ok: true,
          elapsedMs: Number((performance.now() - s0).toFixed(2)),
          retriesUsed: attempts,
          screenChanged,
          newPerceptionEpoch: getPerceptionEpoch(opts.ownerId, platform),
        };
      }

      lastErr = execRes.error || 'Step execution failed.';
      if (execRes.screenChanged) {
        invalidatePerceptionEpoch(opts.ownerId, platform);
        cacheInvalidations++;
        const obs = selectAdaptiveObservationLevel({
          ownerId: opts.ownerId,
          platform,
          appContext: execRes.activeContext,
          target: step.targetLabel,
          screenChangedRecently: true,
          visualConsentGranted: caps.visualConsentGranted,
        });
        obsLevelsUsed.push(obs.level);
        await opts.adapter.refreshObservation(obs.level, {
          ownerId: opts.ownerId,
          taskId,
          target: step.targetLabel,
          signal: opts.signal,
        });
      }

      if (!canAutoRetryStep(step, { transient: execRes.transient, attemptsSoFar: attempts, maxRetries })) {
        break;
      }

      attempts++;
      recoveryAttempts++;
    }

    return {
      stepId: step.id,
      action: step.action,
      ok: false,
      elapsedMs: Number((performance.now() - s0).toFixed(2)),
      retriesUsed: attempts,
      screenChanged,
      newPerceptionEpoch: getPerceptionEpoch(opts.ownerId, platform),
      error: lastErr,
    };
  };

  for (const group of groups) {
    if (opts.signal?.aborted) {
      cancelled = true;
      break;
    }

    if (group.length === 1) {
      const r = await runSingleStep(group[0]);
      results.push(r);
      if (!r.ok) {
        fatalError = r.error;
        break;
      }
    } else {
      const groupResults = await Promise.all(group.map((s) => runSingleStep(s)));
      results.push(...groupResults);
      const failedInGroup = groupResults.find((r) => !r.ok);
      if (failedInGroup) {
        fatalError = failedInGroup.error;
        break;
      }
    }
  }

  const totalElapsedMs = Number((performance.now() - t0).toFixed(2));
  const stepsCompleted = results.filter((r) => r.ok).length;
  const ok = !cancelled && !pausedForApproval && stepsCompleted === opts.steps.length;

  // Record per-owner, per-platform telemetry
  const bucket = ensureTelemetryBucket(opts.ownerId, platform);
  bucket.runs += 1;
  if (aiCalls === 0) bucket.zeroAiRuns += 1;
  else bucket.aiFallbackRuns += 1;
  bucket.stepsExecuted += stepsCompleted;
  bucket.recoveryAttempts += recoveryAttempts;
  if (anySimulated) bucket.simulatedRuns += 1;
  bucket.latenciesMs.push(totalElapsedMs);
  if (bucket.latenciesMs.length > 200) bucket.latenciesMs.shift();
  bucket.lastUpdatedMs = Date.now();

  return {
    ok,
    taskId,
    platform,
    ownerId: opts.ownerId,
    tier,
    aiCalls,
    stepsTotal: opts.steps.length,
    stepsCompleted,
    results,
    cancelled,
    pausedForApproval,
    cacheInvalidations,
    recoveryAttempts,
    totalElapsedMs,
    simulated: anySimulated,
    observationLevelsUsed: obsLevelsUsed,
    error: fatalError,
  };
}

/**
 * Convenience helper to convert a matched skill into unified batch steps via existing `buildSkillCompoundBatch`.
 */
export function buildUnifiedStepsFromSkill(
  skill: CompiledSkillRecord,
  variables: Record<string, string>,
  caps: EngineCapabilities
): { ok: boolean; steps: UnifiedHandsActionStep[]; error?: string } {
  const built = buildSkillCompoundBatch(skill, variables, caps);
  if (!built.ok) {
    return {
      ok: false,
      steps: [],
      error: built.error || built.missingRequired?.join(', ') || 'Skill batch build failed.',
    };
  }
  const steps: UnifiedHandsActionStep[] = built.steps.map((s, idx) => ({
    id: String((s as Record<string, unknown>).id || `step_${idx + 1}`),
    mode: (String((s as Record<string, unknown>).mode || 'system') as UnifiedHandsActionStep['mode']),
    action: String((s as Record<string, unknown>).action || 'click'),
    targetLabel: typeof (s as Record<string, unknown>).targetLabel === 'string' ? String((s as Record<string, unknown>).targetLabel) : undefined,
    title: typeof (s as Record<string, unknown>).title === 'string' ? String((s as Record<string, unknown>).title) : undefined,
    text: typeof (s as Record<string, unknown>).text === 'string' ? String((s as Record<string, unknown>).text) : undefined,
    url: typeof (s as Record<string, unknown>).url === 'string' ? String((s as Record<string, unknown>).url) : undefined,
    requiresConfirmation: Boolean((s as Record<string, unknown>).requiresConfirmation),
    safetyReason: typeof (s as Record<string, unknown>).safetyReason === 'string' ? String((s as Record<string, unknown>).safetyReason) : undefined,
  }));
  return { ok: true, steps };
}
