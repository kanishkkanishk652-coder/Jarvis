/**
 * J.A.R.V.I.S. 2.0 — Intelligent Model Router, Bounded Recovery & Live Telemetry Engine
 */

import fs from 'fs';
import path from 'path';
import {
  AiProviderError,
  createProviderAdapter,
  detectModelCapabilities,
  type AdapterConfig,
  type AdapterProviderId,
  type AiErrorKind,
  type GenerateResponse,
} from './server-ai-providers.ts';

export type TaskRouteCategory =
  | 'simple_local'
  | 'greeting'
  | 'conversation'
  | 'desktop_planning'
  | 'complex_reasoning'
  | 'saved_workflow'
  | 'workflow_recovery'
  | 'vision'
  | 'structured_json'
  | 'web_search';

export type CostPreference = 'free_first' | 'balanced' | 'quality_first';

export interface ProviderCircuitState {
  provider: AdapterProviderId;
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  openedAt: number | null;
  cooldownUntil: number | null;
  lastFailureKind: AiErrorKind | null;
  lastFailureMessage: string | null;
}

export interface StructuredAiError {
  code: string;
  kind: AiErrorKind;
  retryable: boolean;
  provider: AdapterProviderId;
  model: string;
  returnedModel?: string;
  httpStatus: number;
  message: string;
  retryAfterMs?: number;
}

export interface ProviderDiagnosticsSnapshot {
  provider: AdapterProviderId;
  model: string;
  lastSuccessfulTest: number | null;
  lastTestOk: boolean | null;
  lastError: string | null;
  lastErrorKind: AiErrorKind | null;
  lastErrorAt: number | null;
  avgResponseMs: number;
  lastLatencyMs: number;
  lastTtftMs: number | null;
  totalRequests: number;
  failedRequests: number;
  emptyResponses: number;
  rateLimitEvents: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  actualTokenRequests: number;
  estimatedTokenRequests: number;
  lastReturnedModel: string | null;
  lastReturnedProvider: string | null;
}

export interface TelemetrySummary {
  activeProvider: AdapterProviderId | null;
  activeModel: string | null;
  session: {
    startedAt: number;
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    actualUsageRequests: number;
    estimatedUsageRequests: number;
    avgLatencyMs: number;
    lastTtftMs: number | null;
    failedRequests: number;
    emptyResponses: number;
    rateLimitEvents: number;
    providerSwitches: number;
    desktopTaskRuns: number;
    totalAiCallsForDesktop: number;
    avgAiCallsPerDesktopTask: number;
    estimatedTokensSaved: number;
  };
  historical: {
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    failedRequests: number;
    emptyResponses: number;
    rateLimitEvents: number;
    providerSwitches: number;
    desktopTaskRuns: number;
    totalAiCallsForDesktop: number;
    updatedAt: number;
  };
  providers: ProviderDiagnosticsSnapshot[];
  recentEvents: Array<{
    ts: number;
    kind: 'ok' | 'retry' | 'switch' | 'error' | 'empty' | 'rate_limit';
    provider: AdapterProviderId;
    model: string;
    detail: string;
    latencyMs?: number;
  }>;
}

interface InternalProviderStats extends ProviderDiagnosticsSnapshot {
  latencySamples: number[];
}

const TELEMETRY_FILE = path.resolve(process.cwd(), 'data', 'jarvis_ai_telemetry.json');
const ALL_PROVIDERS: AdapterProviderId[] = ['gemini', 'openrouter', 'groq', 'openai', 'anthropic', 'ollama'];

// Per-provider circuit breaker protects against repeated failing calls
export const PROVIDER_CB_FAILURE_THRESHOLD = 3;
export const PROVIDER_CB_COOLDOWN_MS = 60_000;

interface InternalCircuitEntry {
  consecutiveFailures: number;
  openedAt: number | null;
  cooldownUntil: number | null;
  lastFailureKind: AiErrorKind | null;
  lastFailureMessage: string | null;
}

const MAX_TELEMETRY_OWNERS = 64;

const circuitMap = new Map<AdapterProviderId, InternalCircuitEntry>();
const ownerCircuitMaps = new Map<string, Map<AdapterProviderId, InternalCircuitEntry>>();

const SECRET_ERROR_RE =
  /\b(AIza[0-9A-Za-z\-_]{16,}|sk-[A-Za-z0-9_\-]{12,}|gsk_[A-Za-z0-9_\-]{12,}|xai-[A-Za-z0-9_\-]{12,}|ghp_[A-Za-z0-9]{16,}|tvly-[A-Za-z0-9_\-]{12,}|Bearer\s+[A-Za-z0-9._\-]{12,}|api[_-]?key\s*[:=]\s*['"]?[A-Za-z0-9._\-]{12,}['"]?)/gi;

export function redactErrorSecrets(message: string, maxLen = 280): string {
  return String(message || '')
    .replace(SECRET_ERROR_RE, '[REDACTED]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function resolveCircuitMap(ownerId: string | undefined, create: boolean): Map<AdapterProviderId, InternalCircuitEntry> | undefined {
  if (!ownerId) return circuitMap;
  const clean = ownerId.trim();
  if (!clean) return undefined;
  let map = ownerCircuitMaps.get(clean);
  if (map) {
    ownerCircuitMaps.delete(clean);
    ownerCircuitMaps.set(clean, map);
    return map;
  }
  if (!create) return undefined;
  if (ownerCircuitMaps.size >= MAX_TELEMETRY_OWNERS) {
    const oldest = ownerCircuitMaps.keys().next().value;
    if (oldest) ownerCircuitMaps.delete(oldest);
  }
  map = new Map<AdapterProviderId, InternalCircuitEntry>();
  ownerCircuitMaps.set(clean, map);
  return map;
}

function getOrCreateCircuit(provider: AdapterProviderId, ownerId?: string): InternalCircuitEntry {
  const map = resolveCircuitMap(ownerId, true)!;
  let entry = map.get(provider);
  if (!entry) {
    entry = {
      consecutiveFailures: 0,
      openedAt: null,
      cooldownUntil: null,
      lastFailureKind: null,
      lastFailureMessage: null,
    };
    map.set(provider, entry);
  }
  return entry;
}

export function isProviderCircuitOpen(provider: AdapterProviderId, now = Date.now(), ownerId?: string): boolean {
  const map = resolveCircuitMap(ownerId, false);
  const entry = map?.get(provider);
  if (!entry || !entry.cooldownUntil) return false;
  return now < entry.cooldownUntil;
}

export function recordCircuitSuccess(provider: AdapterProviderId, ownerId?: string): void {
  const entry = getOrCreateCircuit(provider, ownerId);
  entry.consecutiveFailures = 0;
  entry.openedAt = null;
  entry.cooldownUntil = null;
  entry.lastFailureKind = null;
  entry.lastFailureMessage = null;
}

export function recordCircuitFailure(
  provider: AdapterProviderId,
  kind: AiErrorKind,
  message: string,
  opts?: { retryAfterMs?: number; now?: number; ownerId?: string }
): ProviderCircuitState {
  const now = opts?.now ?? Date.now();
  const entry = getOrCreateCircuit(provider, opts?.ownerId);
  const tripsImmediately = kind === 'auth' || kind === 'permission' || kind === 'payment';
  const countsTowardBreak =
    tripsImmediately ||
    kind === 'rate_limit' ||
    kind === 'timeout' ||
    kind === 'server' ||
    kind === 'network';

  if (countsTowardBreak) {
    entry.consecutiveFailures += 1;
    entry.lastFailureKind = kind;
    entry.lastFailureMessage = redactErrorSecrets(message, 180);
    if (tripsImmediately || entry.consecutiveFailures >= PROVIDER_CB_FAILURE_THRESHOLD) {
      const baseCooldown =
        kind === 'rate_limit' && opts?.retryAfterMs
          ? Math.max(PROVIDER_CB_COOLDOWN_MS, Math.min(5 * 60_000, opts.retryAfterMs))
          : PROVIDER_CB_COOLDOWN_MS;
      entry.openedAt = now;
      entry.cooldownUntil = now + baseCooldown;
    }
  }
  return getProviderCircuitState(provider, now, opts?.ownerId);
}

export function getProviderCircuitState(provider: AdapterProviderId, now = Date.now(), ownerId?: string): ProviderCircuitState {
  const map = resolveCircuitMap(ownerId, false);
  const entry = map?.get(provider);
  if (!entry || entry.consecutiveFailures === 0) {
    return {
      provider,
      state: 'closed',
      consecutiveFailures: 0,
      openedAt: null,
      cooldownUntil: null,
      lastFailureKind: null,
      lastFailureMessage: null,
    };
  }
  if (entry.cooldownUntil && now < entry.cooldownUntil) {
    return {
      provider,
      state: 'open',
      consecutiveFailures: entry.consecutiveFailures,
      openedAt: entry.openedAt,
      cooldownUntil: entry.cooldownUntil,
      lastFailureKind: entry.lastFailureKind,
      lastFailureMessage: entry.lastFailureMessage,
    };
  }
  return {
    provider,
    state: entry.cooldownUntil ? 'half_open' : 'closed',
    consecutiveFailures: entry.consecutiveFailures,
    openedAt: entry.openedAt,
    cooldownUntil: entry.cooldownUntil,
    lastFailureKind: entry.lastFailureKind,
    lastFailureMessage: entry.lastFailureMessage,
  };
}

export function getCircuitBreakerSnapshot(now = Date.now(), ownerId?: string): ProviderCircuitState[] {
  if (ownerId !== undefined) {
    const clean = ownerId.trim();
    if (!clean) return [];
    const map = ownerCircuitMaps.get(clean);
    if (!map) return ALL_PROVIDERS.map((p) => getProviderCircuitState(p, now, clean));
  }
  return ALL_PROVIDERS.map((p) => getProviderCircuitState(p, now, ownerId));
}

export function hasOwnerCircuitActivity(ownerId: string): boolean {
  const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!clean) return false;
  const map = ownerCircuitMaps.get(clean);
  return Boolean(map && map.size > 0);
}

export function resetProviderCircuitBreakers(ownerId?: string): void {
  if (ownerId !== undefined) {
    const clean = ownerId.trim();
    if (clean) ownerCircuitMaps.delete(clean);
    return;
  }
  circuitMap.clear();
  ownerCircuitMaps.clear();
}

export function purgeOwnerAiState(ownerId: string): void {
  const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!clean.startsWith('fb:') || clean.length <= 3) return;
  ownerCircuitMaps.delete(clean);
  ownerTelemetryBuckets.delete(clean);
}

export function formatStructuredAiError(err: unknown, fallbackProvider: AdapterProviderId = 'gemini', fallbackModel = 'unknown'): StructuredAiError {
  if (err instanceof AiProviderError) {
    return {
      code: `AI_${err.kind.toUpperCase()}`,
      kind: err.kind,
      retryable: Boolean(err.retryable),
      provider: err.provider,
      model: err.model,
      ...(err.returnedModel ? { returnedModel: err.returnedModel } : {}),
      httpStatus: err.httpStatus >= 400 && err.httpStatus <= 599 ? err.httpStatus : 502,
      message: redactErrorSecrets(err.message || 'AI provider error.'),
      ...(err.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}),
    };
  }
  const rawMessage = err instanceof Error ? err.message : 'Unable to reach AI provider.';
  const statusMatch = rawMessage.match(/\b(400|401|402|403|404|408|413|429|500|502|503|504)\b/);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : 500;
  return {
    code: 'AI_INTERNAL_ERROR',
    kind: 'network',
    retryable: httpStatus === 408 || httpStatus === 429 || httpStatus >= 500,
    provider: fallbackProvider,
    model: fallbackModel,
    httpStatus,
    message: redactErrorSecrets(rawMessage),
  };
}

function emptyProviderStats(provider: AdapterProviderId): InternalProviderStats {
  return {
    provider,
    model: '',
    lastSuccessfulTest: null,
    lastTestOk: null,
    lastError: null,
    lastErrorKind: null,
    lastErrorAt: null,
    avgResponseMs: 0,
    lastLatencyMs: 0,
    lastTtftMs: null,
    totalRequests: 0,
    failedRequests: 0,
    emptyResponses: 0,
    rateLimitEvents: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    actualTokenRequests: 0,
    estimatedTokenRequests: 0,
    lastReturnedModel: null,
    lastReturnedProvider: null,
    latencySamples: [],
  };
}

interface SessionCountersState {
  startedAt: number;
  totalRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  actualUsageRequests: number;
  estimatedUsageRequests: number;
  latencySamples: number[];
  lastTtftMs: number | null;
  failedRequests: number;
  emptyResponses: number;
  rateLimitEvents: number;
  providerSwitches: number;
  desktopTaskRuns: number;
  totalAiCallsForDesktop: number;
  estimatedTokensSaved: number;
}

function createEmptySessionCounters(): SessionCountersState {
  return {
    startedAt: Date.now(),
    totalRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    actualUsageRequests: 0,
    estimatedUsageRequests: 0,
    latencySamples: [],
    lastTtftMs: null,
    failedRequests: 0,
    emptyResponses: 0,
    rateLimitEvents: 0,
    providerSwitches: 0,
    desktopTaskRuns: 0,
    totalAiCallsForDesktop: 0,
    estimatedTokensSaved: 0,
  };
}

interface OwnerTelemetryBucket {
  activeProviderSnapshot: AdapterProviderId | null;
  activeModelSnapshot: string | null;
  providerStatsMap: Map<AdapterProviderId, InternalProviderStats>;
  sessionCounters: SessionCountersState;
  recentEvents: TelemetrySummary['recentEvents'];
}

function createOwnerTelemetryBucket(): OwnerTelemetryBucket {
  const providerStatsMap = new Map<AdapterProviderId, InternalProviderStats>();
  for (const p of ALL_PROVIDERS) providerStatsMap.set(p, emptyProviderStats(p));
  return {
    activeProviderSnapshot: null,
    activeModelSnapshot: null,
    providerStatsMap,
    sessionCounters: createEmptySessionCounters(),
    recentEvents: [],
  };
}

let activeProviderSnapshot: AdapterProviderId | null = null;
let activeModelSnapshot: string | null = null;

const providerStatsMap = new Map<AdapterProviderId, InternalProviderStats>();
for (const p of ALL_PROVIDERS) providerStatsMap.set(p, emptyProviderStats(p));

const sessionCounters: SessionCountersState = createEmptySessionCounters();

let historicalCounters = {
  totalRequests: 0,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  failedRequests: 0,
  emptyResponses: 0,
  rateLimitEvents: 0,
  providerSwitches: 0,
  desktopTaskRuns: 0,
  totalAiCallsForDesktop: 0,
  updatedAt: Date.now(),
};

const recentEvents: TelemetrySummary['recentEvents'] = [];
const ownerTelemetryBuckets = new Map<string, OwnerTelemetryBucket>();

function getOwnerTelemetryBucket(ownerId: string, create = false): OwnerTelemetryBucket | undefined {
  const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!clean) return undefined;
  let bucket = ownerTelemetryBuckets.get(clean);
  if (bucket) {
    ownerTelemetryBuckets.delete(clean);
    ownerTelemetryBuckets.set(clean, bucket);
    return bucket;
  }
  if (!create) return undefined;
  if (ownerTelemetryBuckets.size >= MAX_TELEMETRY_OWNERS) {
    const oldest = ownerTelemetryBuckets.keys().next().value;
    if (oldest) ownerTelemetryBuckets.delete(oldest);
  }
  bucket = createOwnerTelemetryBucket();
  ownerTelemetryBuckets.set(clean, bucket);
  return bucket;
}

export function hasOwnerTelemetryActivity(ownerId: string): boolean {
  const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!clean) return false;
  const bucket = ownerTelemetryBuckets.get(clean);
  if (!bucket) return false;
  return (
    bucket.sessionCounters.totalRequests > 0 ||
    bucket.sessionCounters.providerSwitches > 0 ||
    bucket.sessionCounters.desktopTaskRuns > 0 ||
    bucket.recentEvents.length > 0
  );
}

let telemetryLoaded = false;
function ensureTelemetryLoaded() {
  if (telemetryLoaded) return;
  telemetryLoaded = true;
  try {
    if (!fs.existsSync(TELEMETRY_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TELEMETRY_FILE, 'utf8'));
    if (raw?.historical && typeof raw.historical === 'object') {
      historicalCounters = { ...historicalCounters, ...raw.historical };
    }
    if (raw?.providers && typeof raw.providers === 'object') {
      for (const p of ALL_PROVIDERS) {
        const saved = raw.providers[p];
        if (saved && typeof saved === 'object') {
          providerStatsMap.set(p, { ...emptyProviderStats(p), ...saved, latencySamples: [] });
        }
      }
    }
  } catch {
    // non-fatal
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersist() {
  if (process.env.JARVIS_DISABLE_TELEMETRY_PERSIST === 'true') return;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const dir = path.dirname(TELEMETRY_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const providersObj: Record<string, ProviderDiagnosticsSnapshot> = {};
      for (const [k, v] of providerStatsMap) {
        const { latencySamples: _drop, ...rest } = v;
        void _drop;
        providersObj[k] = rest;
      }
      historicalCounters.updatedAt = Date.now();
      fs.writeFileSync(
        TELEMETRY_FILE,
        JSON.stringify({ historical: historicalCounters, providers: providersObj }),
        'utf8'
      );
    } catch {
      // non-fatal
    }
  }, 1500);
}

function pushEvent(ev: TelemetrySummary['recentEvents'][number], ownerId?: string) {
  if (ownerId) {
    const bucket = getOwnerTelemetryBucket(ownerId, true);
    if (!bucket) return;
    bucket.recentEvents.unshift(ev);
    if (bucket.recentEvents.length > 40) bucket.recentEvents.length = 40;
    return;
  }
  recentEvents.unshift(ev);
  if (recentEvents.length > 40) recentEvents.length = 40;
}

export function recordProviderTestDiagnostic(opts: {
  provider: AdapterProviderId;
  model: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
  errorKind?: AiErrorKind;
  returnedModel?: string;
  returnedProvider?: string;
  ownerId?: string;
}): void {
  if (opts.ownerId) {
    const bucket = getOwnerTelemetryBucket(opts.ownerId, true);
    if (!bucket) return;
    const s = bucket.providerStatsMap.get(opts.provider) ?? emptyProviderStats(opts.provider);
    s.model = opts.model;
    s.lastTestOk = opts.ok;
    s.lastLatencyMs = opts.latencyMs;
    if (opts.ok) {
      s.lastSuccessfulTest = Date.now();
      s.lastError = null;
      s.lastErrorKind = null;
      if (opts.returnedModel) s.lastReturnedModel = opts.returnedModel;
      if (opts.returnedProvider) s.lastReturnedProvider = opts.returnedProvider;
      pushEvent({ ts: Date.now(), kind: 'ok', provider: opts.provider, model: opts.returnedModel || opts.model, detail: 'Connection test verified', latencyMs: opts.latencyMs }, opts.ownerId);
    } else {
      s.lastError = redactErrorSecrets(opts.error || 'Connection test failed', 220);
      s.lastErrorKind = opts.errorKind ?? 'network';
      s.lastErrorAt = Date.now();
      pushEvent({ ts: Date.now(), kind: opts.errorKind === 'rate_limit' ? 'rate_limit' : 'error', provider: opts.provider, model: opts.model, detail: s.lastError, latencyMs: opts.latencyMs }, opts.ownerId);
    }
    bucket.providerStatsMap.set(opts.provider, s);
    return;
  }

  ensureTelemetryLoaded();
  const s = providerStatsMap.get(opts.provider) ?? emptyProviderStats(opts.provider);
  s.model = opts.model;
  s.lastTestOk = opts.ok;
  s.lastLatencyMs = opts.latencyMs;
  if (opts.ok) {
    s.lastSuccessfulTest = Date.now();
    s.lastError = null;
    s.lastErrorKind = null;
    if (opts.returnedModel) s.lastReturnedModel = opts.returnedModel;
    if (opts.returnedProvider) s.lastReturnedProvider = opts.returnedProvider;
    pushEvent({ ts: Date.now(), kind: 'ok', provider: opts.provider, model: opts.returnedModel || opts.model, detail: 'Connection test verified', latencyMs: opts.latencyMs });
  } else {
    s.lastError = redactErrorSecrets(opts.error || 'Connection test failed', 220);
    s.lastErrorKind = opts.errorKind ?? 'network';
    s.lastErrorAt = Date.now();
    pushEvent({ ts: Date.now(), kind: opts.errorKind === 'rate_limit' ? 'rate_limit' : 'error', provider: opts.provider, model: opts.model, detail: s.lastError, latencyMs: opts.latencyMs });
  }
  providerStatsMap.set(opts.provider, s);
  schedulePersist();
}

export function recordAiCallSuccess(resp: GenerateResponse, tokensSavedEstimate = 0, ownerId?: string): void {
  if (ownerId) {
    const bucket = getOwnerTelemetryBucket(ownerId, true);
    if (!bucket) return;
    bucket.activeProviderSnapshot = resp.provider;
    bucket.activeModelSnapshot = resp.returnedModel || resp.requestedModel;

    const s = bucket.providerStatsMap.get(resp.provider) ?? emptyProviderStats(resp.provider);
    s.model = resp.requestedModel;
    s.lastReturnedModel = resp.returnedModel;
    s.lastReturnedProvider = resp.returnedProvider ?? null;
    s.lastLatencyMs = resp.latencyMs;
    if (typeof resp.ttftMs === 'number') {
      s.lastTtftMs = resp.ttftMs;
      bucket.sessionCounters.lastTtftMs = resp.ttftMs;
    }
    s.latencySamples.push(resp.latencyMs);
    if (s.latencySamples.length > 30) s.latencySamples.shift();
    s.avgResponseMs = Math.round(s.latencySamples.reduce((a, b) => a + b, 0) / s.latencySamples.length);
    s.totalRequests += 1;
    const cachedTok = Number((resp.usage as { cachedTokens?: number }).cachedTokens || 0);
    s.inputTokens += resp.usage.inputTokens;
    s.outputTokens += resp.usage.outputTokens;
    s.reasoningTokens += resp.usage.reasoningTokens;
    s.cachedTokens += cachedTok;
    if (resp.usage.usageSource === 'actual') {
      s.actualTokenRequests += 1;
      bucket.sessionCounters.actualUsageRequests += 1;
    } else {
      s.estimatedTokenRequests += 1;
      bucket.sessionCounters.estimatedUsageRequests += 1;
    }
    s.lastError = null;
    s.lastErrorKind = null;
    bucket.providerStatsMap.set(resp.provider, s);

    bucket.sessionCounters.totalRequests += 1;
    bucket.sessionCounters.inputTokens += resp.usage.inputTokens;
    bucket.sessionCounters.outputTokens += resp.usage.outputTokens;
    bucket.sessionCounters.reasoningTokens += resp.usage.reasoningTokens;
    bucket.sessionCounters.cachedTokens += cachedTok;
    bucket.sessionCounters.latencySamples.push(resp.latencyMs);
    if (bucket.sessionCounters.latencySamples.length > 40) bucket.sessionCounters.latencySamples.shift();
    if (tokensSavedEstimate > 0) bucket.sessionCounters.estimatedTokensSaved += Math.round(tokensSavedEstimate);

    pushEvent(
      {
        ts: Date.now(),
        kind: 'ok',
        provider: resp.provider,
        model: resp.returnedModel,
        detail: `${resp.usage.totalTokens} tok (${resp.usage.usageSource})`,
        latencyMs: resp.latencyMs,
      },
      ownerId
    );
    return;
  }

  ensureTelemetryLoaded();
  activeProviderSnapshot = resp.provider;
  activeModelSnapshot = resp.returnedModel || resp.requestedModel;

  const s = providerStatsMap.get(resp.provider) ?? emptyProviderStats(resp.provider);
  s.model = resp.requestedModel;
  s.lastReturnedModel = resp.returnedModel;
  s.lastReturnedProvider = resp.returnedProvider ?? null;
  s.lastLatencyMs = resp.latencyMs;
  if (typeof resp.ttftMs === 'number') {
    s.lastTtftMs = resp.ttftMs;
    sessionCounters.lastTtftMs = resp.ttftMs;
  }
  s.latencySamples.push(resp.latencyMs);
  if (s.latencySamples.length > 30) s.latencySamples.shift();
  s.avgResponseMs = Math.round(s.latencySamples.reduce((a, b) => a + b, 0) / s.latencySamples.length);
  s.totalRequests += 1;
  const cachedTok = Number((resp.usage as { cachedTokens?: number }).cachedTokens || 0);
  s.inputTokens += resp.usage.inputTokens;
  s.outputTokens += resp.usage.outputTokens;
  s.reasoningTokens += resp.usage.reasoningTokens;
  s.cachedTokens += cachedTok;
  if (resp.usage.usageSource === 'actual') {
    s.actualTokenRequests += 1;
    sessionCounters.actualUsageRequests += 1;
  } else {
    s.estimatedTokenRequests += 1;
    sessionCounters.estimatedUsageRequests += 1;
  }
  s.lastError = null;
  s.lastErrorKind = null;
  providerStatsMap.set(resp.provider, s);

  sessionCounters.totalRequests += 1;
  sessionCounters.inputTokens += resp.usage.inputTokens;
  sessionCounters.outputTokens += resp.usage.outputTokens;
  sessionCounters.reasoningTokens += resp.usage.reasoningTokens;
  sessionCounters.cachedTokens += cachedTok;
  sessionCounters.latencySamples.push(resp.latencyMs);
  if (sessionCounters.latencySamples.length > 40) sessionCounters.latencySamples.shift();
  if (tokensSavedEstimate > 0) sessionCounters.estimatedTokensSaved += Math.round(tokensSavedEstimate);

  historicalCounters.totalRequests += 1;
  historicalCounters.inputTokens += resp.usage.inputTokens;
  historicalCounters.outputTokens += resp.usage.outputTokens;
  historicalCounters.reasoningTokens += resp.usage.reasoningTokens;
  historicalCounters.cachedTokens += cachedTok;

  pushEvent({
    ts: Date.now(),
    kind: 'ok',
    provider: resp.provider,
    model: resp.returnedModel,
    detail: `${resp.usage.totalTokens} tok (${resp.usage.usageSource})`,
    latencyMs: resp.latencyMs,
  });
  schedulePersist();
}

export function recordAiCallFailure(err: AiProviderError, ownerId?: string): void {
  if (ownerId) {
    const bucket = getOwnerTelemetryBucket(ownerId, true);
    if (!bucket) return;
    const s = bucket.providerStatsMap.get(err.provider) ?? emptyProviderStats(err.provider);
    s.model = err.model;
    s.totalRequests += 1;
    s.failedRequests += 1;
    s.lastError = redactErrorSecrets(err.message, 220);
    s.lastErrorKind = err.kind;
    s.lastErrorAt = Date.now();
    if (err.kind === 'empty_response' || err.kind === 'reasoning_exhausted') {
      s.emptyResponses += 1;
      bucket.sessionCounters.emptyResponses += 1;
    }
    if (err.kind === 'rate_limit') {
      s.rateLimitEvents += 1;
      bucket.sessionCounters.rateLimitEvents += 1;
    }
    bucket.providerStatsMap.set(err.provider, s);
    bucket.sessionCounters.totalRequests += 1;
    bucket.sessionCounters.failedRequests += 1;
    pushEvent(
      {
        ts: Date.now(),
        kind: err.kind === 'rate_limit' ? 'rate_limit' : err.kind === 'empty_response' || err.kind === 'reasoning_exhausted' ? 'empty' : 'error',
        provider: err.provider,
        model: err.model,
        detail: s.lastError,
      },
      ownerId
    );
    return;
  }

  ensureTelemetryLoaded();
  const s = providerStatsMap.get(err.provider) ?? emptyProviderStats(err.provider);
  s.model = err.model;
  s.totalRequests += 1;
  s.failedRequests += 1;
  s.lastError = redactErrorSecrets(err.message, 220);
  s.lastErrorKind = err.kind;
  s.lastErrorAt = Date.now();
  if (err.kind === 'empty_response' || err.kind === 'reasoning_exhausted') {
    s.emptyResponses += 1;
    sessionCounters.emptyResponses += 1;
    historicalCounters.emptyResponses += 1;
  }
  if (err.kind === 'rate_limit') {
    s.rateLimitEvents += 1;
    sessionCounters.rateLimitEvents += 1;
    historicalCounters.rateLimitEvents += 1;
  }
  providerStatsMap.set(err.provider, s);

  sessionCounters.totalRequests += 1;
  sessionCounters.failedRequests += 1;
  historicalCounters.totalRequests += 1;
  historicalCounters.failedRequests += 1;

  pushEvent({
    ts: Date.now(),
    kind: err.kind === 'rate_limit' ? 'rate_limit' : err.kind === 'empty_response' || err.kind === 'reasoning_exhausted' ? 'empty' : 'error',
    provider: err.provider,
    model: err.model,
    detail: s.lastError,
  });
  schedulePersist();
}

export function recordProviderSwitch(
  fromProvider: AdapterProviderId,
  toProvider: AdapterProviderId,
  toModel: string,
  reason: string,
  ownerId?: string
): void {
  if (ownerId) {
    const bucket = getOwnerTelemetryBucket(ownerId, true);
    if (!bucket) return;
    bucket.sessionCounters.providerSwitches += 1;
    pushEvent(
      {
        ts: Date.now(),
        kind: 'switch',
        provider: toProvider,
        model: toModel,
        detail: `Switched from ${fromProvider}: ${reason}`.slice(0, 180),
      },
      ownerId
    );
    return;
  }

  ensureTelemetryLoaded();
  sessionCounters.providerSwitches += 1;
  historicalCounters.providerSwitches += 1;
  pushEvent({
    ts: Date.now(),
    kind: 'switch',
    provider: toProvider,
    model: toModel,
    detail: `Switched from ${fromProvider}: ${reason}`.slice(0, 180),
  });
  schedulePersist();
}

export function recordDesktopTaskAiUsage(aiCalls: number, ownerId?: string): void {
  const safeCalls = Math.max(0, Math.round(aiCalls));
  if (ownerId) {
    const bucket = getOwnerTelemetryBucket(ownerId, true);
    if (!bucket) return;
    bucket.sessionCounters.desktopTaskRuns += 1;
    bucket.sessionCounters.totalAiCallsForDesktop += safeCalls;
    return;
  }

  ensureTelemetryLoaded();
  sessionCounters.desktopTaskRuns += 1;
  sessionCounters.totalAiCallsForDesktop += safeCalls;
  historicalCounters.desktopTaskRuns += 1;
  historicalCounters.totalAiCallsForDesktop += safeCalls;
  schedulePersist();
}

export function resetSessionTelemetry(ownerId?: string): void {
  if (ownerId !== undefined) {
    const clean = ownerId.trim();
    if (!clean) return;
    const bucket = ownerTelemetryBuckets.get(clean);
    if (!bucket) return;
    bucket.sessionCounters = createEmptySessionCounters();
    bucket.recentEvents.length = 0;
    return;
  }

  sessionCounters.startedAt = Date.now();
  sessionCounters.totalRequests = 0;
  sessionCounters.inputTokens = 0;
  sessionCounters.outputTokens = 0;
  sessionCounters.reasoningTokens = 0;
  sessionCounters.cachedTokens = 0;
  sessionCounters.actualUsageRequests = 0;
  sessionCounters.estimatedUsageRequests = 0;
  sessionCounters.latencySamples = [];
  sessionCounters.lastTtftMs = null;
  sessionCounters.failedRequests = 0;
  sessionCounters.emptyResponses = 0;
  sessionCounters.rateLimitEvents = 0;
  sessionCounters.providerSwitches = 0;
  sessionCounters.desktopTaskRuns = 0;
  sessionCounters.totalAiCallsForDesktop = 0;
  sessionCounters.estimatedTokensSaved = 0;
  recentEvents.length = 0;
}

export function getTelemetrySummary(ownerId?: string): TelemetrySummary {
  if (ownerId !== undefined) {
    const clean = ownerId.trim();
    const bucket = clean ? getOwnerTelemetryBucket(clean, false) : undefined;
    if (!bucket) {
      return {
        activeProvider: null,
        activeModel: null,
        session: {
          startedAt: 0,
          totalRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          actualUsageRequests: 0,
          estimatedUsageRequests: 0,
          avgLatencyMs: 0,
          lastTtftMs: null,
          failedRequests: 0,
          emptyResponses: 0,
          rateLimitEvents: 0,
          providerSwitches: 0,
          desktopTaskRuns: 0,
          totalAiCallsForDesktop: 0,
          avgAiCallsPerDesktopTask: 0,
          estimatedTokensSaved: 0,
        },
        historical: {
          totalRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          failedRequests: 0,
          emptyResponses: 0,
          rateLimitEvents: 0,
          providerSwitches: 0,
          desktopTaskRuns: 0,
          totalAiCallsForDesktop: 0,
          updatedAt: 0,
        },
        providers: ALL_PROVIDERS.map((p) => {
          const { latencySamples: _drop, ...rest } = emptyProviderStats(p);
          void _drop;
          return rest;
        }),
        recentEvents: [],
      };
    }
    const sc = bucket.sessionCounters;
    const avgLatencyMs =
      sc.latencySamples.length > 0
        ? Math.round(sc.latencySamples.reduce((a, b) => a + b, 0) / sc.latencySamples.length)
        : 0;
    const providers: ProviderDiagnosticsSnapshot[] = ALL_PROVIDERS.map((p) => {
      const { latencySamples: _drop, ...rest } = bucket.providerStatsMap.get(p) ?? emptyProviderStats(p);
      void _drop;
      return rest;
    });
    return {
      activeProvider: bucket.activeProviderSnapshot,
      activeModel: bucket.activeModelSnapshot,
      session: {
        startedAt: sc.startedAt,
        totalRequests: sc.totalRequests,
        inputTokens: sc.inputTokens,
        outputTokens: sc.outputTokens,
        reasoningTokens: sc.reasoningTokens,
        cachedTokens: sc.cachedTokens,
        actualUsageRequests: sc.actualUsageRequests,
        estimatedUsageRequests: sc.estimatedUsageRequests,
        avgLatencyMs,
        lastTtftMs: sc.lastTtftMs,
        failedRequests: sc.failedRequests,
        emptyResponses: sc.emptyResponses,
        rateLimitEvents: sc.rateLimitEvents,
        providerSwitches: sc.providerSwitches,
        desktopTaskRuns: sc.desktopTaskRuns,
        totalAiCallsForDesktop: sc.totalAiCallsForDesktop,
        avgAiCallsPerDesktopTask:
          sc.desktopTaskRuns > 0 ? Number((sc.totalAiCallsForDesktop / sc.desktopTaskRuns).toFixed(2)) : 0,
        estimatedTokensSaved: sc.estimatedTokensSaved,
      },
      // Workspace users never see platform-wide historical disk counters
      historical: {
        totalRequests: sc.totalRequests,
        inputTokens: sc.inputTokens,
        outputTokens: sc.outputTokens,
        reasoningTokens: sc.reasoningTokens,
        cachedTokens: sc.cachedTokens,
        failedRequests: sc.failedRequests,
        emptyResponses: sc.emptyResponses,
        rateLimitEvents: sc.rateLimitEvents,
        providerSwitches: sc.providerSwitches,
        desktopTaskRuns: sc.desktopTaskRuns,
        totalAiCallsForDesktop: sc.totalAiCallsForDesktop,
        updatedAt: Date.now(),
      },
      providers,
      recentEvents: bucket.recentEvents.slice(0, 25),
    };
  }

  ensureTelemetryLoaded();
  const avgLatencyMs =
    sessionCounters.latencySamples.length > 0
      ? Math.round(sessionCounters.latencySamples.reduce((a, b) => a + b, 0) / sessionCounters.latencySamples.length)
      : 0;
  const providers: ProviderDiagnosticsSnapshot[] = ALL_PROVIDERS.map((p) => {
    const { latencySamples: _drop, ...rest } = providerStatsMap.get(p) ?? emptyProviderStats(p);
    void _drop;
    return rest;
  });
  return {
    activeProvider: activeProviderSnapshot,
    activeModel: activeModelSnapshot,
    session: {
      startedAt: sessionCounters.startedAt,
      totalRequests: sessionCounters.totalRequests,
      inputTokens: sessionCounters.inputTokens,
      outputTokens: sessionCounters.outputTokens,
      reasoningTokens: sessionCounters.reasoningTokens,
      cachedTokens: sessionCounters.cachedTokens,
      actualUsageRequests: sessionCounters.actualUsageRequests,
      estimatedUsageRequests: sessionCounters.estimatedUsageRequests,
      avgLatencyMs,
      lastTtftMs: sessionCounters.lastTtftMs,
      failedRequests: sessionCounters.failedRequests,
      emptyResponses: sessionCounters.emptyResponses,
      rateLimitEvents: sessionCounters.rateLimitEvents,
      providerSwitches: sessionCounters.providerSwitches,
      desktopTaskRuns: sessionCounters.desktopTaskRuns,
      totalAiCallsForDesktop: sessionCounters.totalAiCallsForDesktop,
      avgAiCallsPerDesktopTask:
        sessionCounters.desktopTaskRuns > 0
          ? Number((sessionCounters.totalAiCallsForDesktop / sessionCounters.desktopTaskRuns).toFixed(2))
          : 0,
      estimatedTokensSaved: sessionCounters.estimatedTokensSaved,
    },
    historical: { ...historicalCounters },
    providers,
    recentEvents: recentEvents.slice(0, 25),
  };
}


/** Classifies a user turn into a routing task category. */
export function classifyTaskRoute(message: string, opts?: { hasImage?: boolean; wantsJson?: boolean; isRecovery?: boolean }): TaskRouteCategory {
  if (opts?.isRecovery) return 'workflow_recovery';
  if (opts?.hasImage) return 'vision';
  if (opts?.wantsJson) return 'structured_json';
  const text = message.trim();
  if (/^(hi|hello|hey|yo|namaste|good\s+(morning|afternoon|evening)|thanks?|thank\s+you|ok|okay|bye)[!?. ]*$/i.test(text)) {
    return 'greeting';
  }
  if (/^(what(?:'s| is) the time|current time|what day is it|today'?s date)[?!. ]*$/i.test(text)) {
    return 'simple_local';
  }
  if (/\b(weather|temperature|forecast|cricket|ipl|match|score|news|headline|price|stock|crypto|gold\s+rate|today'?s)\b/i.test(text)) {
    return 'web_search';
  }
  if (/\b(analyze|architecture|debug|proof|compare.*in detail|deep\s+dive|algorithm|optimize|write\s+a\s+full|refactor)\b/i.test(text)) {
    return 'complex_reasoning';
  }
  if (/\b(open|launch|click|scroll|type|notepad|chrome|youtube|folder|workflow|desktop|screen)\b/i.test(text)) {
    return 'desktop_planning';
  }
  return 'conversation';
}

/** Filters & ranks candidate providers based on task complexity, capabilities, latency, availability, and cost preference. */
export function selectRankedCandidates(
  candidates: AdapterConfig[],
  task: TaskRouteCategory,
  opts: {
    freeOnly?: boolean;
    requireTools?: boolean;
    requireVision?: boolean;
    requireJson?: boolean;
    costPreference?: CostPreference;
    preferLowLatency?: boolean;
    skipOpenCircuits?: boolean;
    now?: number;
    ownerId?: string;
  } = {}
): AdapterConfig[] {
  const now = opts.now ?? Date.now();
  const skipOpen = opts.skipOpenCircuits !== false;
  const costPref: CostPreference = opts.costPreference ?? (opts.freeOnly ? 'free_first' : 'balanced');
  const activeStatsMap = opts.ownerId
    ? getOwnerTelemetryBucket(opts.ownerId, false)?.providerStatsMap
    : providerStatsMap;

  const evaluate = (respectCircuits: boolean): Array<{ cfg: AdapterConfig; score: number }> =>
    candidates
      .map((cfg, idx) => {
        const caps = detectModelCapabilities(cfg.provider, cfg.model);
        if (opts.freeOnly && !caps.isFree) return null;
        if (opts.requireVision && !caps.supportsVision) return null;

        const circuit = getProviderCircuitState(cfg.provider, now, opts.ownerId);
        if (respectCircuits && circuit.state === 'open') return null;

        let score = (candidates.length - idx) * 10; // preserve primary -> secondary -> tertiary priority
        if (opts.requireTools && caps.supportsTools) score += 8;
        if (opts.requireTools && !caps.supportsTools) score -= 25;
        if (opts.requireJson && caps.supportsJsonMode) score += 6;
        if (caps.isAutoRouter && (opts.requireTools || opts.requireJson || opts.requireVision)) score -= 20;

        // Cost preference scoring
        if (costPref === 'free_first') {
          if (caps.isFree) score += 7;
          else score -= 4;
        } else if (costPref === 'quality_first') {
          if (caps.reasoningTier === 'strong') score += 10;
        }

        // Complexity & task fit scoring
        if (task === 'greeting' || task === 'conversation' || task === 'simple_local') {
          if (caps.speedTier === 'fast') score += 5;
          if (caps.isFree) score += 2;
        } else if (task === 'complex_reasoning') {
          if (caps.reasoningTier === 'strong') score += 10;
        } else if (task === 'desktop_planning' || task === 'workflow_recovery') {
          if (caps.supportsTools && !caps.isAutoRouter) score += 10;
        }

        if (opts.preferLowLatency && caps.speedTier === 'fast') {
          score += 6;
        }

        // Availability & observed latency scoring
        if (circuit.state === 'half_open') {
          score -= 6;
        } else if (circuit.consecutiveFailures > 0) {
          score -= circuit.consecutiveFailures * 3;
        }

        const diag = activeStatsMap?.get(cfg.provider);
        if (diag && diag.avgResponseMs > 0) {
          if (diag.avgResponseMs < 1500) score += opts.preferLowLatency ? 6 : 3;
          else if (diag.avgResponseMs > 8000) score -= opts.preferLowLatency ? 8 : 4;
        }
        if (diag && diag.emptyResponses > 2 && diag.totalRequests > 0) {
          score -= 5;
        }

        return { cfg, score };
      })
      .filter((x): x is { cfg: AdapterConfig; score: number } => Boolean(x));

  let scored = evaluate(skipOpen);
  if (scored.length === 0 && skipOpen) {
    // If every compatible provider is currently in open circuit, still allow ordered fallback
    // so callers don't get stuck with zero candidates forever.
    scored = evaluate(false);
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.cfg);
}

/**
 * Answers trivial local-only queries with zero AI calls (time/date/greeting).
 * Returns null if AI or skill routing is needed.
 */
export function tryLocalInstantReply(message: string, timezone = 'Asia/Kolkata'): string | null {
  const clean = message.trim();
  if (/^(what(?:'s| is) the time|current time|time please)[?!. ]*$/i.test(clean)) {
    try {
      const formatted = new Intl.DateTimeFormat('en-IN', {
        timeZone: timezone || 'UTC',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date());
      return `It is ${formatted} (${timezone}).`;
    } catch {
      return `It is ${new Date().toLocaleTimeString()}.`;
    }
  }
  if (/^(what day is it|today'?s date|what is the date|date please)[?!. ]*$/i.test(clean)) {
    try {
      const formatted = new Intl.DateTimeFormat('en-IN', {
        timeZone: timezone || 'UTC',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }).format(new Date());
      return `Today is ${formatted}.`;
    } catch {
      return `Today is ${new Date().toDateString()}.`;
    }
  }
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Executes an AI call across ranked candidate adapters with:
 *   - Bounded exponential backoff for transient errors (429/408/5xx/empty_response)
 *   - Respects Retry-After (capped at 4s inside interactive requests)
 *   - Zero retries for 400/401/402/403/404/413/unsupported
 *   - Automatic fallback to compatible next provider preserving context
 *   - Cancellation via optional AbortSignal
 */
export async function executeWithRecovery<T extends { response: GenerateResponse } | GenerateResponse>(opts: {
  candidates: AdapterConfig[];
  maxRetriesPerProvider?: number;
  tokensSavedEstimate?: number;
  ownerId?: string;
  signal?: AbortSignal;
  onRateLimit?: (provider: AdapterProviderId, retryAfterMs: number | undefined, message: string) => void;
  onAuthError?: (provider: AdapterProviderId, message: string) => void;
  onSwitch?: (from: AdapterProviderId, to: AdapterProviderId, toModel: string, reason: string) => void;
  run: (adapter: ReturnType<typeof createProviderAdapter>, candidate: AdapterConfig) => Promise<T>;
}): Promise<{ result: T; candidateUsed: AdapterConfig; attempts: number; switchedProvider: boolean; warnings: string[] }> {
  if (opts.candidates.length === 0) {
    throw new AiProviderError({
      provider: 'gemini',
      model: 'none',
      httpStatus: 503,
      kind: 'unsupported',
      retryable: false,
      message: 'No compatible AI provider is configured for this request.',
    });
  }

  const maxRetries = Math.max(0, Math.min(2, opts.maxRetriesPerProvider ?? 1));
  const warnings: string[] = [];
  let lastError: AiProviderError | null = null;
  let attempts = 0;
  let switchedProvider = false;
  let firstProvider = opts.candidates[0].provider;

  for (let cIdx = 0; cIdx < opts.candidates.length; cIdx++) {
    if (opts.signal?.aborted) {
      throw new AiProviderError({
        provider: firstProvider,
        model: opts.candidates[0].model,
        httpStatus: 499,
        kind: 'timeout',
        retryable: false,
        message: 'Request cancelled by client.',
      });
    }
    const candidate = opts.candidates[cIdx];
    const adapter = createProviderAdapter(candidate);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (opts.signal?.aborted) {
        throw new AiProviderError({
          provider: candidate.provider,
          model: candidate.model,
          httpStatus: 499,
          kind: 'timeout',
          retryable: false,
          message: 'Request cancelled by client.',
        });
      }
      attempts += 1;
      try {
        const result = await opts.run(adapter, candidate);
        const resp: GenerateResponse =
          result && typeof result === 'object' && 'response' in result
            ? (result as { response: GenerateResponse }).response
            : (result as GenerateResponse);
        recordAiCallSuccess(resp, opts.tokensSavedEstimate ?? 0, opts.ownerId);
        recordCircuitSuccess(candidate.provider, opts.ownerId);
        if (cIdx > 0) {
          switchedProvider = true;
          warnings.push(`Recovered by switching from ${firstProvider} to ${candidate.provider} (${resp.returnedModel}).`);
        }
        return { result, candidateUsed: candidate, attempts, switchedProvider, warnings };
      } catch (rawErr) {
        const aiErr =
          rawErr instanceof AiProviderError
            ? rawErr
            : new AiProviderError({
                provider: candidate.provider,
                model: candidate.model,
                httpStatus: 500,
                kind: 'network',
                retryable: false,
                message: redactErrorSecrets(rawErr instanceof Error ? rawErr.message : 'AI provider call failed.'),
              });
        lastError = aiErr;
        recordAiCallFailure(aiErr, opts.ownerId);
        recordCircuitFailure(candidate.provider, aiErr.kind, aiErr.message, {
          retryAfterMs: aiErr.retryAfterMs,
          ownerId: opts.ownerId,
        });

        if (opts.signal?.aborted) {
          throw aiErr;
        }
        if (aiErr.kind === 'auth' || aiErr.kind === 'permission') {
          opts.onAuthError?.(candidate.provider, aiErr.message);
          break; // NEVER retry invalid credentials
        }
        if (aiErr.kind === 'rate_limit') {
          opts.onRateLimit?.(candidate.provider, aiErr.retryAfterMs, aiErr.message);
        }
        if (!aiErr.retryable || aiErr.kind === 'bad_request' || aiErr.kind === 'payment' || aiErr.kind === 'not_found' || aiErr.kind === 'too_large' || aiErr.kind === 'unsupported') {
          break; // Do not retry non-transient errors; try next compatible provider if any
        }
        if (attempt < maxRetries) {
          const baseDelay = Math.min(2500, 450 * Math.pow(2, attempt));
          const jitter = Math.floor(Math.random() * 180);
          const delayMs = aiErr.retryAfterMs ? Math.min(4000, aiErr.retryAfterMs) : baseDelay + jitter;
          pushEvent({
            ts: Date.now(),
            kind: 'retry',
            provider: candidate.provider,
            model: candidate.model,
            detail: `Retrying (${attempt + 1}/${maxRetries}) after ${aiErr.kind}: ${delayMs}ms`,
          }, opts.ownerId);
          await sleep(delayMs, opts.signal);
        }
      }
    }

    if (cIdx + 1 < opts.candidates.length) {
      const next = opts.candidates[cIdx + 1];
      recordProviderSwitch(candidate.provider, next.provider, next.model, lastError?.kind || 'failure', opts.ownerId);
      opts.onSwitch?.(candidate.provider, next.provider, next.model, lastError?.kind || 'failure');
    }
  }

  throw (
    lastError ??
    new AiProviderError({
      provider: firstProvider,
      model: opts.candidates[0].model,
      httpStatus: 503,
      kind: 'server',
      retryable: false,
      message: 'All configured AI providers failed for this request.',
    })
  );
}

// ============================================================================
// Stage 10.5 — Intelligent Request Classification, Context-Preserving Switching & Cache
// ============================================================================

export type IntelligentRequestClass =
  | 'deterministic'
  | 'simple'
  | 'complex_reasoning'
  | 'coding'
  | 'vision';

export interface RequestClassificationResult {
  classification: IntelligentRequestClass;
  aiCallsRequired: number;
  recommendedTier: 'none' | 'fast_low_cost' | 'reasoning' | 'coding' | 'vision';
  tokenBudget: {
    maxInputTokens: number;
    maxOutputTokens: number;
  };
  reason: string;
}

const DETERMINISTIC_ONLY_RE =
  /^(?:what\s+time(?:\s+is\s+it)?(?:\s+right\s+now)?|what(?:'s| is)\s+the\s+(?:time|date)|today(?:'s)?\s+date|hi|hello|hey|ping|status|go\s+back|go\s+home|scroll\s+(?:up|down))[\s!?.]*$/i;
const VISION_INTENT_RE =
  /\b(screenshot|image|photo|picture|look\s+at\s+(?:my|the)\s+screen|ocr|read\s+this\s+image|what(?:'s| is)\s+on\s+screen)\b/i;
const CODING_INTENT_RE =
  /\b(typescript|javascript|python|rust|kotlin|sql|refactor|debug|stack\s*trace|compile|unit\s+test|regex|api\s+route|function|class|bug\s+fix|implement\s+endpoint)\b/i;
const COMPLEX_REASONING_RE =
  /\b(compare|trade[- ]?off|architect|strategy|analy[sz]e|root\s+cause|multi[- ]?step|prove|optimize|plan\s+a\s+migration|security\s+audit)\b/i;

export function classifyIntelligentRequest(
  prompt: string,
  opts?: { hasImage?: boolean; hasMatchedSkill?: boolean }
): RequestClassificationResult {
  const text = String(prompt || '').trim();
  if (opts?.hasMatchedSkill || DETERMINISTIC_ONLY_RE.test(text)) {
    return {
      classification: 'deterministic',
      aiCallsRequired: 0,
      recommendedTier: 'none',
      tokenBudget: { maxInputTokens: 0, maxOutputTokens: 0 },
      reason: opts?.hasMatchedSkill
        ? 'Matched validated local skill; zero AI calls needed.'
        : 'Deterministic greeting/time/navigation command; zero AI calls needed.',
    };
  }
  if (opts?.hasImage || VISION_INTENT_RE.test(text)) {
    return {
      classification: 'vision',
      aiCallsRequired: 1,
      recommendedTier: 'vision',
      tokenBudget: { maxInputTokens: 2500, maxOutputTokens: 700 },
      reason: 'Image or visual screen understanding requested.',
    };
  }
  if (CODING_INTENT_RE.test(text)) {
    return {
      classification: 'coding',
      aiCallsRequired: 1,
      recommendedTier: 'coding',
      tokenBudget: { maxInputTokens: 6000, maxOutputTokens: 2048 },
      reason: 'Code generation, debugging, or technical implementation task.',
    };
  }
  if (text.length > 260 || COMPLEX_REASONING_RE.test(text)) {
    return {
      classification: 'complex_reasoning',
      aiCallsRequired: 1,
      recommendedTier: 'reasoning',
      tokenBudget: { maxInputTokens: 6000, maxOutputTokens: 1600 },
      reason: 'Multi-step reasoning, architecture, or deep analysis request.',
    };
  }
  return {
    classification: 'simple',
    aiCallsRequired: 1,
    recommendedTier: 'fast_low_cost',
    tokenBudget: { maxInputTokens: 1500, maxOutputTokens: 450 },
    reason: 'Concise factual or conversational prompt suited for an efficient low-cost model.',
  };
}

export interface CanonicalConversationTurn {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tsMs: number;
  toolName?: string;
}

export interface CanonicalConversationState {
  sessionId: string;
  ownerId: string;
  systemGoal: string;
  rollingSummary: string;
  turns: CanonicalConversationTurn[];
  activeTaskFacts: string[];
  updatedAtMs: number;
}

/**
 * Strips any internal reasoning/chain-of-thought tags before forwarding context
 * to another model or provider.
 */
function stripHiddenReasoning(text: string): string {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/<!--\s*cot[\s\S]*?-->/gi, '')
    .trim();
}

export function adaptConversationForProvider(
  state: CanonicalConversationState,
  targetProvider: AdapterProviderId,
  opts?: { maxTurns?: number; maxChars?: number }
): {
  provider: AdapterProviderId;
  systemPrompt: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  estimatedTokens: number;
  droppedTurns: number;
} {
  const maxTurns = Math.max(2, Math.min(24, opts?.maxTurns ?? 12));
  const maxChars = Math.max(500, Math.min(24000, opts?.maxChars ?? 8000));

  const systemParts: string[] = [];
  if (state.systemGoal.trim()) systemParts.push(state.systemGoal.trim());
  if (state.rollingSummary.trim()) systemParts.push(`Prior conversation summary:\n${stripHiddenReasoning(state.rollingSummary)}`);
  if (state.activeTaskFacts.length > 0) systemParts.push(`Active task facts:\n- ${state.activeTaskFacts.slice(0, 10).join('\n- ')}`);

  const eligible = state.turns.filter((t) => t.content && t.content.trim());
  const sliced = eligible.slice(-maxTurns);
  const droppedTurns = Math.max(0, eligible.length - sliced.length);

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let charCount = systemParts.join('\n').length;

  for (const turn of sliced) {
    const clean = stripHiddenReasoning(turn.content);
    if (!clean) continue;
    const role: 'user' | 'assistant' = turn.role === 'assistant' ? 'assistant' : 'user';
    const content = turn.role === 'tool' ? `[Tool result${turn.toolName ? `:${turn.toolName}` : ''}] ${clean}` : clean;
    if (charCount + content.length > maxChars && messages.length > 0) break;
    messages.push({ role, content });
    charCount += content.length;
  }

  // Ensure Anthropic/Gemini alternating-turn friendliness by merging consecutive same-role entries
  const normalized: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const msg of messages) {
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      normalized.push({ ...msg });
    }
  }

  return {
    provider: targetProvider,
    systemPrompt: systemParts.join('\n\n'),
    messages: normalized,
    estimatedTokens: Math.ceil(charCount / 4),
    droppedTurns,
  };
}

// Non-sensitive TTL result cache (strictly owner-scoped, skips secrets/PII-like inputs)
interface CachedResultEntry {
  value: string;
  expiresAtMs: number;
  estimatedTokensSaved: number;
}

const aiResultCache = new Map<string, CachedResultEntry>();
const MAX_RESULT_CACHE_ENTRIES = 200;
const SENSITIVE_CACHE_RE = /\b(password|otp|pin|cvv|secret|api[_-]?key|bearer\s+|sk-|AIza|bank|ssn|aadhaar)\b/i;

function makeResultCacheKey(ownerId: string, namespace: string, prompt: string): string | null {
  if (!ownerId || !prompt || prompt.length > 1000) return null;
  if (SENSITIVE_CACHE_RE.test(prompt)) return null;
  const norm = `${ownerId}::${namespace}::${prompt.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  return norm;
}

export function getCachedAiResult(ownerId: string, namespace: string, prompt: string, now = Date.now()): string | null {
  const key = makeResultCacheKey(ownerId, namespace, prompt);
  if (!key) return null;
  const entry = aiResultCache.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAtMs) {
    aiResultCache.delete(key);
    return null;
  }
  const bucket = getOwnerTelemetryBucket(ownerId, true);
  if (bucket) {
    bucket.sessionCounters.estimatedTokensSaved += entry.estimatedTokensSaved;
  }
  return entry.value;
}

export function setCachedAiResult(
  ownerId: string,
  namespace: string,
  prompt: string,
  value: string,
  opts?: { ttlMs?: number; estimatedTokensSaved?: number; now?: number }
): boolean {
  const key = makeResultCacheKey(ownerId, namespace, prompt);
  if (!key || !value || SENSITIVE_CACHE_RE.test(value)) return false;
  if (aiResultCache.size >= MAX_RESULT_CACHE_ENTRIES) {
    const oldest = aiResultCache.keys().next().value;
    if (oldest) aiResultCache.delete(oldest);
  }
  const ttlMs = Math.max(5_000, Math.min(30 * 60_000, opts?.ttlMs ?? 5 * 60_000));
  aiResultCache.set(key, {
    value,
    expiresAtMs: (opts?.now ?? Date.now()) + ttlMs,
    estimatedTokensSaved: Math.max(1, Math.round(opts?.estimatedTokensSaved ?? Math.ceil((prompt.length + value.length) / 4))),
  });
  return true;
}

export function clearAiResultCacheForOwner(ownerId: string): void {
  const prefix = `${ownerId}::`;
  for (const key of aiResultCache.keys()) {
    if (key.startsWith(prefix)) aiResultCache.delete(key);
  }
}

