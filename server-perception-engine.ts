/**
 * Stage 5: Event-Driven Perception Engine & Continuous Desktop Observation
 *
 * Unifies Browser CDP events (Stage 4), Windows UIA events (Python bridge),
 * targeted UIA/AX refreshes, and human takeover monitoring behind one
 * bounded, privacy-safe perception model integrated with Phase 1C TaskSupervisor.
 *
 * Design invariants:
 * - Zero duplicate SQLite databases, UIA handle caches, or task supervisors.
 * - Never stores passwords, secrets, cookies, or raw sensitive screen text.
 * - Observed events (including webpage content) can NEVER authorize sensitive actions.
 * - User input attribution suppression avoids misclassifying Jarvis's own actions
 *   as human takeover.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { TaskSupervisor } from './server-task-supervisor.ts';
import type { BrowserConnectionManager, BrowserPerceptionEvent } from './server-browser-cdp.ts';

export type PerceptionEventType =
  | 'window_created'
  | 'window_closed'
  | 'window_focused'
  | 'window_title_changed'
  | 'uia_element_appeared'
  | 'uia_element_disappeared'
  | 'uia_element_changed'
  | 'browser_navigation_completed'
  | 'browser_tab_created'
  | 'browser_tab_closed'
  | 'browser_page_loaded'
  | 'browser_target_disconnected'
  | 'dialog_appeared'
  | 'active_app_changed'
  | 'user_input_detected'
  | 'screenshot_requested'
  | 'observation_invalidated';

export type PerceptionSource =
  | 'browser_cdp'
  | 'windows_uia'
  | 'bridge_input'
  | 'adaptive_engine'
  | 'vision_fallback'
  | 'system';

export type PerceptionCategory =
  | 'window'
  | 'element'
  | 'browser'
  | 'dialog'
  | 'input'
  | 'observation'
  | 'lifecycle';

export interface PerceptionEvent {
  id: string;
  timestamp: number;
  source: PerceptionSource;
  type: PerceptionEventType;
  category: PerceptionCategory;
  ownerId: string;
  appContext?: string;
  windowOrTabId?: string;
  target?: string;
  confidence: number;
  taskId?: string;
  synthetic?: boolean;
  sensitiveWindow?: boolean;
  metadata?: Record<string, string | number | boolean>;
}

export interface PerceptionCacheEntry {
  key: string;
  ownerId: string;
  scope: 'window' | 'tab';
  identity: string;
  title?: string;
  url?: string;
  appContext?: string;
  elementDescriptors: Array<{ role?: string; name?: string; automationId?: string }>;
  source: PerceptionSource;
  observedAtMs: number;
  expiresAtMs: number;
  valid: boolean;
  sensitiveWindow?: boolean;
}

export type ObservationSourceChoice =
  | 'recent_event'
  | 'cached_uia'
  | 'browser_ax_tree'
  | 'targeted_uia'
  | 'targeted_screenshot'
  | 'ai_vision';

export interface ObservationDecisionRequest {
  ownerId: string;
  scope: 'window' | 'tab';
  identity?: string;
  goal?: string;
  isBrowserTask?: boolean;
  cdpConnected?: boolean;
  uiaAvailable?: boolean;
  needsVisualLayout?: boolean;
  isCanvasOrUnlabeled?: boolean;
  unexpectedVisualChange?: boolean;
  sensitiveWindow?: boolean;
  maxEventAgeMs?: number;
  targetElement?: string;
}

export interface ObservationDecision {
  source: ObservationSourceChoice;
  requiresScreenshot: boolean;
  screenshotKind: 'none' | 'targeted' | 'full';
  requiresAiVision: boolean;
  confidence: number;
  reason: string;
  cacheHit: boolean;
  decisionMs: number;
}

export interface WaitForPerceptionOptions {
  ownerId: string;
  types: PerceptionEventType[];
  windowOrTabId?: string;
  targetContains?: string;
  taskId?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  fallbackPollMs?: number;
  fallbackCheck?: () => Promise<boolean>;
}

export interface PerceptionMetricsSnapshot {
  eventsReceived: number;
  eventsDeduped: number;
  eventsPerSecond: number;
  eventProcessP50Ms: number;
  eventProcessP95Ms: number;
  cacheEntries: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRate: number;
  cacheInvalidations: number;
  cacheInvalidateP50Ms: number;
  cacheInvalidateP95Ms: number;
  fullScreenshots: number;
  targetedScreenshots: number;
  ocrCalls: number;
  axTreeRefreshes: number;
  aiVisionCalls: number;
  takeoverDetections: number;
  takeoverLatencyP50Ms: number;
  takeoverLatencyP95Ms: number;
  cancelLatencyP50Ms: number;
  cancelLatencyP95Ms: number;
  uiaEventRegistrationMs: number;
}

const SENSITIVE_CONTENT_RE =
  /(\bsk-[a-zA-Z0-9_-]{16,}\b|\bAIza[0-9A-Za-z\-_]{24,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bBearer\s+[A-Za-z0-9\-._~+/=]{12,}\b|\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|\b(?:password|passcode|otp|pin|cvv|api[-_]?key|auth[-_]?token|session[-_]?id|secret)\s*[:=]\s*\S+)/i;

const SENSITIVE_WINDOW_RE =
  /\b(1password|bitwarden|keepass|lastpass|keychain|credential|password\s*manager|bank|paypal|checkout|incognito|inprivate)\b/i;

const DEFAULT_CACHE_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 128;
const MAX_EVENT_BUFFER = 256;
const DEDUP_WINDOW_MS = 180;
const MAX_METRIC_SAMPLES = 200;

function pct(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const s = [...samples].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))].toFixed(3));
}

function pushSample(arr: number[], value: number): void {
  arr.push(Number(Math.max(0, value).toFixed(3)));
  if (arr.length > MAX_METRIC_SAMPLES) arr.shift();
}

export function redactPerceptionText(raw: string | undefined, maxLen = 140): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const clipped = raw.replace(/\0/g, '').trim().slice(0, maxLen);
  if (SENSITIVE_CONTENT_RE.test(clipped)) {
    return '[REDACTED_SENSITIVE]';
  }
  return clipped;
}

export function isSensitiveContext(text: string | undefined): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  return SENSITIVE_WINDOW_RE.test(text);
}

function categoryForType(type: PerceptionEventType): PerceptionCategory {
  if (type.startsWith('window_') || type === 'active_app_changed') return 'window';
  if (type.startsWith('uia_')) return 'element';
  if (type.startsWith('browser_')) return 'browser';
  if (type === 'dialog_appeared') return 'dialog';
  if (type === 'user_input_detected') return 'input';
  if (type === 'screenshot_requested' || type === 'observation_invalidated') return 'observation';
  return 'lifecycle';
}

function sanitizeMetadata(
  raw: Record<string, unknown> | undefined
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/(password|passcode|secret|token|cookie|auth|credential|cvv|otp|pin)/i.test(k)) {
      out[k] = '[REDACTED]';
      continue;
    }
    if (typeof v === 'string') {
      out[k] = redactPerceptionText(v, 160) || '';
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Bounded, owner-isolated, TTL- and event-invalidated observation cache.
 * Complements (never replaces) the Python bridge's live UIA handle cache.
 */
export class PerceptionStateCache {
  private entries = new Map<string, PerceptionCacheEntry>();
  private maxEntries: number;
  private defaultTtlMs: number;
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private invalidateSamplesMs: number[] = [];

  constructor(opts?: { maxEntries?: number; defaultTtlMs?: number }) {
    this.maxEntries = opts?.maxEntries ?? MAX_CACHE_ENTRIES;
    this.defaultTtlMs = opts?.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private key(ownerId: string, scope: 'window' | 'tab', identity: string): string {
    return `${ownerId}::${scope}::${identity.toLowerCase().trim()}`;
  }

  put(input: {
    ownerId: string;
    scope: 'window' | 'tab';
    identity: string;
    title?: string;
    url?: string;
    appContext?: string;
    elementDescriptors?: Array<{ role?: string; name?: string; automationId?: string }>;
    source: PerceptionSource;
    ttlMs?: number;
    sensitiveWindow?: boolean;
  }): PerceptionCacheEntry {
    const k = this.key(input.ownerId, input.scope, input.identity);
    const now = Date.now();
    const sensitive = Boolean(input.sensitiveWindow || isSensitiveContext(input.title) || isSensitiveContext(input.appContext));
    // Never cache element descriptors for sensitive windows
    const safeElements = sensitive
      ? []
      : (input.elementDescriptors || []).slice(0, 40).map((el) => ({
          role: redactPerceptionText(el.role, 40),
          name: redactPerceptionText(el.name, 80),
          automationId: redactPerceptionText(el.automationId, 60),
        }));

    const entry: PerceptionCacheEntry = {
      key: k,
      ownerId: input.ownerId,
      scope: input.scope,
      identity: input.identity.slice(0, 120),
      title: sensitive ? '[SENSITIVE_WINDOW]' : redactPerceptionText(input.title, 140),
      url: sensitive ? undefined : redactPerceptionText(input.url, 200),
      appContext: redactPerceptionText(input.appContext, 80),
      elementDescriptors: safeElements,
      source: input.source,
      observedAtMs: now,
      expiresAtMs: now + Math.max(250, input.ttlMs ?? this.defaultTtlMs),
      valid: true,
      sensitiveWindow: sensitive,
    };

    if (!this.entries.has(k) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey) this.entries.delete(oldestKey);
    }
    this.entries.delete(k);
    this.entries.set(k, entry);
    return entry;
  }

  get(ownerId: string, scope: 'window' | 'tab', identity: string): PerceptionCacheEntry | null {
    const k = this.key(ownerId, scope, identity);
    const entry = this.entries.get(k);
    if (!entry || entry.ownerId !== ownerId) {
      this.misses += 1;
      return null;
    }
    if (!entry.valid || Date.now() > entry.expiresAtMs) {
      this.entries.delete(k);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return entry;
  }

  invalidate(ownerId: string, scope?: 'window' | 'tab', identity?: string): number {
    const t0 = performance.now();
    let removed = 0;
    if (scope && identity) {
      const k = this.key(ownerId, scope, identity);
      if (this.entries.delete(k)) removed += 1;
    } else {
      for (const [k, entry] of this.entries) {
        if (entry.ownerId !== ownerId) continue;
        if (scope && entry.scope !== scope) continue;
        this.entries.delete(k);
        removed += 1;
      }
    }
    this.invalidations += removed;
    pushSample(this.invalidateSamplesMs, performance.now() - t0);
    return removed;
  }

  invalidateAllForRestart(ownerId?: string): number {
    const t0 = performance.now();
    let removed = 0;
    if (!ownerId) {
      removed = this.entries.size;
      this.entries.clear();
    } else {
      for (const [k, entry] of this.entries) {
        if (entry.ownerId === ownerId) {
          this.entries.delete(k);
          removed += 1;
        }
      }
    }
    this.invalidations += removed;
    pushSample(this.invalidateSamplesMs, performance.now() - t0);
    return removed;
  }

  getLatestForOwner(ownerId: string, scope: 'window' | 'tab'): PerceptionCacheEntry | null {
    const now = Date.now();
    let latest: PerceptionCacheEntry | null = null;
    for (const entry of this.entries.values()) {
      if (entry.ownerId !== ownerId || entry.scope !== scope || !entry.valid || now > entry.expiresAtMs) continue;
      if (!latest || entry.observedAtMs > latest.observedAtMs) latest = entry;
    }
    return latest;
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
      invalidations: this.invalidations,
      invalidateP50Ms: pct(this.invalidateSamplesMs, 50),
      invalidateP95Ms: pct(this.invalidateSamplesMs, 95),
    };
  }
}

export interface MonitoredTaskContext {
  taskId: string;
  ownerId: string;
  expectedWindowContains?: string;
  expectedTabId?: string;
  expectedElement?: string;
  yieldOnTakeover?: boolean;
}

export interface PerceptionStatusSnapshot {
  streamState: 'active' | 'idle';
  lastObservationSource: ObservationSourceChoice | PerceptionSource | 'none';
  activeWindow?: string;
  activeBrowserTab?: string;
  lastObservationAtMs: number;
  taskObservationState: 'idle' | 'monitoring' | 'paused_takeover' | 'warning';
  visualFallbackRequired: boolean;
  userTakeoverPaused: boolean;
  takeoverReason?: string;
  pausedTaskId?: string;
  recentWarning?: string;
  metrics: PerceptionMetricsSnapshot;
}

interface OwnerPerceptionBucket {
  events: PerceptionEvent[];
  syntheticUntilMs: number;
  lastObservationSource: ObservationSourceChoice | PerceptionSource | 'none';
  activeWindow?: string;
  activeBrowserTab?: string;
  lastObservationAtMs: number;
  visualFallbackRequired: boolean;
  userTakeoverPaused: boolean;
  takeoverReason?: string;
  pausedTaskId?: string;
  recentWarning?: string;
  eventsReceived: number;
  eventsDeduped: number;
  eventProcessMs: number[];
  takeoverLatencyMs: number[];
  cancelLatencyMs: number[];
  fullScreenshots: number;
  targetedScreenshots: number;
  ocrCalls: number;
  axTreeRefreshes: number;
  aiVisionCalls: number;
  takeoverDetections: number;
}

const MAX_PERCEPTION_OWNERS = 64;
const MAX_OWNER_EVENT_BUFFER = 64;

function createOwnerBucket(): OwnerPerceptionBucket {
  return {
    events: [],
    syntheticUntilMs: 0,
    lastObservationSource: 'none',
    lastObservationAtMs: 0,
    visualFallbackRequired: false,
    userTakeoverPaused: false,
    eventsReceived: 0,
    eventsDeduped: 0,
    eventProcessMs: [],
    takeoverLatencyMs: [],
    cancelLatencyMs: [],
    fullScreenshots: 0,
    targetedScreenshots: 0,
    ocrCalls: 0,
    axTreeRefreshes: 0,
    aiVisionCalls: 0,
    takeoverDetections: 0,
  };
}

export class UnifiedPerceptionEngine {
  public readonly cache = new PerceptionStateCache();
  private emitter = new EventEmitter();
  private events: PerceptionEvent[] = [];
  private dedupMap = new Map<string, number>();
  private ownerBuckets = new Map<string, OwnerPerceptionBucket>();
  private syntheticUntilMs = 0;
  private supervisor: TaskSupervisor | null = null;
  private monitoredTasks = new Map<string, MonitoredTaskContext>();
  private startedAtMs = Date.now();
  private unsubscribeCdpByOwner = new Map<string, () => void>();

  // Legacy aggregate live UI status fields (used only when ownerId is omitted)
  private lastObservationSource: ObservationSourceChoice | PerceptionSource | 'none' = 'none';
  private activeWindow: string | undefined;
  private activeBrowserTab: string | undefined;
  private lastObservationAtMs = 0;
  private visualFallbackRequired = false;
  private userTakeoverPaused = false;
  private takeoverReason: string | undefined;
  private pausedTaskId: string | undefined;
  private recentWarning: string | undefined;

  // Aggregate metrics (platform-owner / direct unit tests only)
  private eventsReceived = 0;
  private eventsDeduped = 0;
  private eventProcessMs: number[] = [];
  private takeoverLatencyMs: number[] = [];
  private cancelLatencyMs: number[] = [];
  private fullScreenshots = 0;
  private targetedScreenshots = 0;
  private ocrCalls = 0;
  private axTreeRefreshes = 0;
  private aiVisionCalls = 0;
  private takeoverDetections = 0;
  private uiaEventRegistrationMs = 0;

  constructor() {
    this.emitter.setMaxListeners(40);
  }

  private getOwnerBucket(ownerId: string, create = false): OwnerPerceptionBucket | undefined {
    const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!clean) return undefined;
    const existing = this.ownerBuckets.get(clean);
    if (existing) {
      this.ownerBuckets.delete(clean);
      this.ownerBuckets.set(clean, existing);
      return existing;
    }
    if (!create) return undefined;
    if (this.ownerBuckets.size >= MAX_PERCEPTION_OWNERS) {
      const oldest = this.ownerBuckets.keys().next().value;
      if (oldest) this.ownerBuckets.delete(oldest);
    }
    const bucket = createOwnerBucket();
    this.ownerBuckets.set(clean, bucket);
    return bucket;
  }

  attachSupervisor(supervisor: TaskSupervisor): void {
    this.supervisor = supervisor;
  }

  attachBrowserCdp(cdpManager: BrowserConnectionManager, defaultOwnerId = 'local-owner'): () => void {
    const cleanOwner = (defaultOwnerId || '').trim() || 'local-owner';
    const prev = this.unsubscribeCdpByOwner.get(cleanOwner);
    if (prev) {
      prev();
      this.unsubscribeCdpByOwner.delete(cleanOwner);
    }
    const unsub = cdpManager.onPerceptionEvent((ev: BrowserPerceptionEvent) => {
      this.ingestBrowserEvent(ev, cleanOwner);
    });
    const cleanup = () => {
      unsub();
      if (this.unsubscribeCdpByOwner.get(cleanOwner) === cleanup) {
        this.unsubscribeCdpByOwner.delete(cleanOwner);
      }
    };
    this.unsubscribeCdpByOwner.set(cleanOwner, cleanup);
    return cleanup;
  }

  setUiaRegistrationOverheadMs(ms: number): void {
    this.uiaEventRegistrationMs = Number(Math.max(0, ms).toFixed(3));
  }

  recordVisualCounters(
    delta: {
      fullScreenshots?: number;
      targetedScreenshots?: number;
      ocrCalls?: number;
      axTreeRefreshes?: number;
      aiVisionCalls?: number;
    },
    ownerId?: string
  ): void {
    if (delta.fullScreenshots) this.fullScreenshots += delta.fullScreenshots;
    if (delta.targetedScreenshots) this.targetedScreenshots += delta.targetedScreenshots;
    if (delta.ocrCalls) this.ocrCalls += delta.ocrCalls;
    if (delta.axTreeRefreshes) this.axTreeRefreshes += delta.axTreeRefreshes;
    if (delta.aiVisionCalls) this.aiVisionCalls += delta.aiVisionCalls;

    if (ownerId) {
      const bucket = this.getOwnerBucket(ownerId, true);
      if (bucket) {
        if (delta.fullScreenshots) bucket.fullScreenshots += delta.fullScreenshots;
        if (delta.targetedScreenshots) bucket.targetedScreenshots += delta.targetedScreenshots;
        if (delta.ocrCalls) bucket.ocrCalls += delta.ocrCalls;
        if (delta.axTreeRefreshes) bucket.axTreeRefreshes += delta.axTreeRefreshes;
        if (delta.aiVisionCalls) bucket.aiVisionCalls += delta.aiVisionCalls;
      }
    }
  }

  purgeOwnerPerceptionState(ownerId: string): void {
    const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!clean.startsWith('fb:') || clean.length <= 3) return;
    const unsub = this.unsubscribeCdpByOwner.get(clean);
    if (unsub) {
      try {
        unsub();
      } catch {
        // ignore
      }
      this.unsubscribeCdpByOwner.delete(clean);
    }
    this.ownerBuckets.delete(clean);
    for (const [taskId, ctx] of Array.from(this.monitoredTasks.entries())) {
      if (ctx.ownerId === clean) {
        this.monitoredTasks.delete(taskId);
      }
    }
  }

  /**
   * Mark a short attribution suppression window when Jarvis itself injects input
   * so synthetic actions are never misclassified as human takeover.
   */
  markSyntheticInput(durationMs = 450, ownerId?: string): void {
    const until = Date.now() + Math.max(50, Math.min(5000, durationMs));
    if (ownerId) {
      const bucket = this.getOwnerBucket(ownerId, true);
      if (bucket && until > bucket.syntheticUntilMs) {
        bucket.syntheticUntilMs = until;
      }
      return;
    }
    if (until > this.syntheticUntilMs) {
      this.syntheticUntilMs = until;
    }
  }

  isSyntheticInputActive(ownerId?: string): boolean {
    if (ownerId) {
      const bucket = this.getOwnerBucket(ownerId, false);
      return Boolean(bucket && Date.now() <= bucket.syntheticUntilMs);
    }
    return Date.now() <= this.syntheticUntilMs;
  }

  monitorTask(ctx: MonitoredTaskContext): () => void {
    this.monitoredTasks.set(ctx.taskId, { yieldOnTakeover: true, ...ctx });
    return () => {
      this.monitoredTasks.delete(ctx.taskId);
    };
  }

  onEvent(listener: (ev: PerceptionEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  onEventForOwner(ownerId: string, listener: (ev: PerceptionEvent) => void): () => void {
    const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!cleanOwner) return () => undefined;
    const wrapped = (ev: PerceptionEvent) => {
      if (ev.ownerId === cleanOwner) listener(ev);
    };
    this.emitter.on('event', wrapped);
    return () => this.emitter.off('event', wrapped);
  }

  getRecentEvents(limit = 40, ownerId?: string): PerceptionEvent[] {
    const capped = Math.max(1, Math.min(100, limit));
    if (ownerId !== undefined) {
      const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
      if (!clean) return [];
      const bucket = this.getOwnerBucket(clean, false);
      if (!bucket) return [];
      return bucket.events.slice(0, capped);
    }
    return this.events.slice(0, capped);
  }

  ingestBrowserEvent(ev: BrowserPerceptionEvent, ownerId = 'local-owner'): PerceptionEvent | null {
    const map: Record<BrowserPerceptionEvent['type'], PerceptionEventType | null> = {
      navigation_completed: 'browser_navigation_completed',
      tab_created: 'browser_tab_created',
      tab_closed: 'browser_tab_closed',
      page_loaded: 'browser_page_loaded',
      element_appeared: 'uia_element_appeared',
      element_disappeared: 'uia_element_disappeared',
      browser_disconnected: 'browser_target_disconnected',
      execution_failed: 'observation_invalidated',
      connected: 'window_focused',
    };
    const normType = map[ev.type];
    if (!normType) return null;
    const cleanOwner = (ownerId || '').trim() || 'local-owner';
    const bucket = this.getOwnerBucket(cleanOwner, true)!;
    if (ev.title || ev.url) {
      const tabLabel = redactPerceptionText(ev.title || ev.url, 140);
      this.activeBrowserTab = tabLabel;
      bucket.activeBrowserTab = tabLabel;
    }
    if (ev.type === 'navigation_completed' || ev.type === 'page_loaded') {
      this.axTreeRefreshes += 1;
      bucket.axTreeRefreshes += 1;
    }
    return this.emitNormalized({
      source: 'browser_cdp',
      type: normType,
      ownerId: cleanOwner,
      appContext: 'browser',
      windowOrTabId: ev.tabId,
      target: ev.selector || ev.url || ev.title || ev.message,
      confidence: 0.95,
      timestamp: ev.atMs || Date.now(),
      metadata: {
        ...(ev.url ? { url: ev.url } : {}),
        ...(ev.title ? { title: ev.title } : {}),
      },
    });
  }

  /**
   * Stage 6 integration: ingests normalized perception events forwarded by the
   * Rust Tauri native host without creating a second perception engine.
   */
  ingestNativeEvent(
    ev: {
      source: PerceptionSource;
      type: PerceptionEventType;
      timestamp?: number;
      windowOrTabId?: string | null;
      target?: string | null;
      appContext?: string | null;
      confidence?: number;
      synthetic?: boolean;
      sensitiveWindow?: boolean;
      taskId?: string | null;
    },
    ownerId = 'local-owner'
  ): PerceptionEvent | null {
    return this.emitNormalized({
      source: ev.source,
      type: ev.type,
      ownerId,
      appContext: ev.appContext ?? undefined,
      windowOrTabId: ev.windowOrTabId ?? undefined,
      target: ev.target ?? undefined,
      confidence: ev.confidence ?? 0.95,
      timestamp: ev.timestamp ?? Date.now(),
      synthetic: Boolean(ev.synthetic),
      sensitiveWindow: Boolean(ev.sensitiveWindow),
      taskId: ev.taskId ?? undefined,
    });
  }

  emitNormalized(input: {
    source: PerceptionSource;
    type: PerceptionEventType;
    ownerId: string;
    appContext?: string;
    windowOrTabId?: string;
    target?: string;
    confidence?: number;
    taskId?: string;
    synthetic?: boolean;
    sensitiveWindow?: boolean;
    timestamp?: number;
    metadata?: Record<string, unknown>;
  }): PerceptionEvent | null {
    const t0 = performance.now();
    const now = input.timestamp ?? Date.now();
    const cleanOwner = typeof input.ownerId === 'string' ? input.ownerId.trim() : '';
    if (!cleanOwner) return null;
    const bucket = this.getOwnerBucket(cleanOwner, true)!;
    const safeTarget = redactPerceptionText(input.target, 140);
    const safeApp = redactPerceptionText(input.appContext, 80);
    const sensitive = Boolean(
      input.sensitiveWindow || isSensitiveContext(safeTarget) || isSensitiveContext(safeApp)
    );

    // Duplicate event suppression (bounded window)
    const dedupKey = `${cleanOwner}|${input.source}|${input.type}|${input.windowOrTabId || ''}|${safeTarget || ''}`;
    const lastSeen = this.dedupMap.get(dedupKey);
    if (lastSeen && now - lastSeen < DEDUP_WINDOW_MS) {
      this.eventsDeduped += 1;
      bucket.eventsDeduped += 1;
      return null;
    }
    this.dedupMap.set(dedupKey, now);
    if (this.dedupMap.size > 512) {
      const oldest = this.dedupMap.keys().next().value;
      if (oldest) this.dedupMap.delete(oldest);
    }

    // Check owner-specific synthetic flag first; legacy unscoped flag only if owner has no separate setting
    const ownerSynthetic = Date.now() <= bucket.syntheticUntilMs;
    const legacyGlobalSynthetic = Date.now() <= this.syntheticUntilMs;
    const isSynthetic = Boolean(
      input.synthetic ||
        (input.type === 'user_input_detected' && (ownerSynthetic || legacyGlobalSynthetic))
    );

    const ev: PerceptionEvent = {
      id: `per-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: now,
      source: input.source,
      type: input.type,
      category: categoryForType(input.type),
      ownerId: cleanOwner,
      appContext: safeApp,
      windowOrTabId: input.windowOrTabId?.slice(0, 120),
      target: sensitive ? '[SENSITIVE_WINDOW]' : safeTarget,
      confidence: Math.max(0, Math.min(1, Number(input.confidence ?? 0.9))),
      taskId: input.taskId,
      synthetic: isSynthetic,
      sensitiveWindow: sensitive,
      metadata: sensitive ? undefined : sanitizeMetadata(input.metadata),
    };

    this.eventsReceived += 1;
    this.lastObservationSource = ev.source;
    this.lastObservationAtMs = ev.timestamp;

    bucket.eventsReceived += 1;
    bucket.lastObservationSource = ev.source;
    bucket.lastObservationAtMs = ev.timestamp;

    this.events.unshift(ev);
    if (this.events.length > MAX_EVENT_BUFFER) this.events.length = MAX_EVENT_BUFFER;

    bucket.events.unshift(ev);
    if (bucket.events.length > MAX_OWNER_EVENT_BUFFER) bucket.events.length = MAX_OWNER_EVENT_BUFFER;

    // Event-driven cache maintenance (targeted invalidation only)
    this.applyCacheEffects(ev, bucket);

    // Continuous task monitoring & human takeover handling
    this.applyTaskMonitoring(ev, bucket);

    const elapsed = performance.now() - t0;
    pushSample(this.eventProcessMs, elapsed);
    pushSample(bucket.eventProcessMs, elapsed);
    this.emitter.emit('event', ev);
    return ev;
  }

  private applyCacheEffects(ev: PerceptionEvent, bucket: OwnerPerceptionBucket): void {
    const scope: 'window' | 'tab' = ev.source === 'browser_cdp' ? 'tab' : 'window';
    if (ev.type === 'window_focused' || ev.type === 'window_title_changed' || ev.type === 'active_app_changed') {
      if (ev.target && !ev.sensitiveWindow) {
        this.activeWindow = ev.target;
        bucket.activeWindow = ev.target;
      }
      if (ev.windowOrTabId) {
        this.cache.put({
          ownerId: ev.ownerId,
          scope: 'window',
          identity: ev.windowOrTabId,
          title: ev.target,
          appContext: ev.appContext,
          source: ev.source,
          sensitiveWindow: ev.sensitiveWindow,
        });
      }
      return;
    }

    if (
      ev.type === 'browser_navigation_completed' ||
      ev.type === 'browser_page_loaded' ||
      ev.type === 'browser_tab_created'
    ) {
      if (ev.windowOrTabId) {
        this.cache.invalidate(ev.ownerId, 'tab', ev.windowOrTabId);
        this.cache.put({
          ownerId: ev.ownerId,
          scope: 'tab',
          identity: ev.windowOrTabId,
          title: typeof ev.metadata?.title === 'string' ? ev.metadata.title : undefined,
          url: typeof ev.metadata?.url === 'string' ? ev.metadata.url : undefined,
          appContext: 'browser',
          source: 'browser_cdp',
          sensitiveWindow: ev.sensitiveWindow,
        });
      }
      return;
    }

    if (ev.type === 'window_closed' || ev.type === 'observation_invalidated') {
      this.cache.invalidate(ev.ownerId, scope, ev.windowOrTabId);
      return;
    }

    if (ev.type === 'browser_tab_closed') {
      this.cache.invalidate(ev.ownerId, 'tab', ev.windowOrTabId);
      return;
    }

    if (ev.type === 'browser_target_disconnected') {
      this.cache.invalidate(ev.ownerId, 'tab');
      bucket.activeBrowserTab = undefined;
      this.activeBrowserTab = undefined;
    }
  }

  private applyTaskMonitoring(ev: PerceptionEvent, bucket: OwnerPerceptionBucket): void {
    // 1. Human takeover detection (ignore synthetic input emitted by Jarvis!)
    if (ev.type === 'user_input_detected' && !ev.synthetic) {
      const t0 = performance.now();
      for (const ctx of this.monitoredTasks.values()) {
        if (ctx.ownerId !== ev.ownerId || !ctx.yieldOnTakeover) continue;
        if (this.supervisor) {
          const paused = this.supervisor.pauseTask(
            ctx.taskId,
            ctx.ownerId,
            'Paused: user input detected (human takeover).'
          );
          if (paused.ok) {
            const elapsed = performance.now() - t0;
            this.userTakeoverPaused = true;
            this.takeoverReason = 'External user input detected — yielding control.';
            this.pausedTaskId = ctx.taskId;
            this.takeoverDetections += 1;
            pushSample(this.takeoverLatencyMs, elapsed);

            bucket.userTakeoverPaused = true;
            bucket.takeoverReason = 'External user input detected — yielding control.';
            bucket.pausedTaskId = ctx.taskId;
            bucket.takeoverDetections += 1;
            pushSample(bucket.takeoverLatencyMs, elapsed);
          }
        }
      }
      return;
    }

    // 2. Unexpected dialog, closure, disconnect, or element disappearance warnings
    if (
      ev.type === 'dialog_appeared' ||
      ev.type === 'browser_target_disconnected' ||
      ev.type === 'window_closed' ||
      ev.type === 'uia_element_disappeared'
    ) {
      const warning = `${ev.type}: ${ev.target || ev.windowOrTabId || ev.source}`;
      this.recentWarning = warning;
      bucket.recentWarning = warning;
      for (const ctx of this.monitoredTasks.values()) {
        if (ctx.ownerId !== ev.ownerId || !this.supervisor) continue;
        if (ev.type === 'browser_target_disconnected' && ctx.expectedTabId) {
          this.supervisor.pauseTask(ctx.taskId, ctx.ownerId, 'Paused: browser CDP disconnected.');
        } else if (ev.type === 'dialog_appeared') {
          this.supervisor.updateTaskProgress(
            ctx.taskId,
            { stage: `Attention: dialog appeared (${ev.target || 'popup'})` },
            ctx.ownerId
          );
        } else if (
          ev.type === 'window_closed' &&
          ctx.expectedWindowContains &&
          ev.target?.toLowerCase().includes(ctx.expectedWindowContains.toLowerCase())
        ) {
          this.supervisor.pauseTask(ctx.taskId, ctx.ownerId, `Paused: target window closed (${ev.target}).`);
        }
      }
    }
  }

  clearTakeoverState(taskId?: string, ownerId?: string): void {
    if (ownerId !== undefined) {
      const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
      if (!clean) return;
      const bucket = this.getOwnerBucket(clean, false);
      if (!bucket) return;
      if (!taskId || bucket.pausedTaskId === taskId) {
        const clearedTaskId = bucket.pausedTaskId;
        bucket.userTakeoverPaused = false;
        bucket.takeoverReason = undefined;
        bucket.pausedTaskId = undefined;
        if (clearedTaskId && this.pausedTaskId === clearedTaskId) {
          this.userTakeoverPaused = false;
          this.takeoverReason = undefined;
          this.pausedTaskId = undefined;
        }
      }
      return;
    }

    if (!taskId || this.pausedTaskId === taskId) {
      this.userTakeoverPaused = false;
      this.takeoverReason = undefined;
      this.pausedTaskId = undefined;
      for (const bucket of this.ownerBuckets.values()) {
        if (!taskId || bucket.pausedTaskId === taskId) {
          bucket.userTakeoverPaused = false;
          bucket.takeoverReason = undefined;
          bucket.pausedTaskId = undefined;
        }
      }
    }
  }

  /**
   * Adaptive Observation Decision Engine.
   * Evaluates cheapest reliable observation source before taking a screenshot.
   */
  decideObservationStrategy(req: ObservationDecisionRequest): ObservationDecision {
    const t0 = performance.now();
    const maxAge = req.maxEventAgeMs ?? 2000;
    const bucket = this.getOwnerBucket(req.ownerId, true);
    const finish = (
      source: ObservationSourceChoice,
      requiresScreenshot: boolean,
      screenshotKind: 'none' | 'targeted' | 'full',
      requiresAiVision: boolean,
      confidence: number,
      reason: string,
      cacheHit: boolean
    ): ObservationDecision => {
      this.lastObservationSource = source;
      this.visualFallbackRequired = requiresScreenshot || requiresAiVision;
      if (screenshotKind === 'targeted') this.targetedScreenshots += 1;
      if (screenshotKind === 'full') this.fullScreenshots += 1;
      if (requiresAiVision) this.aiVisionCalls += 1;

      if (bucket) {
        bucket.lastObservationSource = source;
        bucket.visualFallbackRequired = requiresScreenshot || requiresAiVision;
        if (screenshotKind === 'targeted') bucket.targetedScreenshots += 1;
        if (screenshotKind === 'full') bucket.fullScreenshots += 1;
        if (requiresAiVision) bucket.aiVisionCalls += 1;
      }

      return {
        source,
        requiresScreenshot,
        screenshotKind,
        requiresAiVision,
        confidence,
        reason,
        cacheHit,
        decisionMs: Number((performance.now() - t0).toFixed(3)),
      };
    };

    // Never silently capture sensitive windows
    if (req.sensitiveWindow) {
      return finish(
        'recent_event',
        false,
        'none',
        false,
        1,
        'Sensitive window protection active — skipping screenshot capture.',
        false
      );
    }

    // Visual-only scenarios genuinely require targeted screenshot / vision
    if (req.isCanvasOrUnlabeled || req.unexpectedVisualChange) {
      return finish(
        'ai_vision',
        true,
        'targeted',
        true,
        0.55,
        req.isCanvasOrUnlabeled
          ? 'Canvas or unlabeled visual UI requires targeted screenshot + vision.'
          : 'Unexpected visual change could not be explained structurally.',
        false
      );
    }

    // 1. Check recent structured event confirming current state (scoped strictly to req.ownerId)
    const ownerEvents = bucket?.events ?? [];
    const recent = ownerEvents.find(
      (e) =>
        e.ownerId === req.ownerId &&
        Date.now() - e.timestamp <= maxAge &&
        (!req.identity || e.windowOrTabId === req.identity) &&
        (!req.targetElement || e.target?.toLowerCase().includes(req.targetElement.toLowerCase())) &&
        ['browser_page_loaded', 'browser_navigation_completed', 'window_focused', 'uia_element_appeared'].includes(e.type)
    );
    if (recent && !req.needsVisualLayout) {
      return finish(
        'recent_event',
        false,
        'none',
        false,
        recent.confidence,
        `State confirmed from recent ${recent.type} event (${Date.now() - recent.timestamp}ms old).`,
        false
      );
    }

    // 2. Check bounded perception state cache
    if (req.identity && !req.needsVisualLayout) {
      const cached = this.cache.get(req.ownerId, req.scope, req.identity);
      if (cached) {
        const hasTarget =
          !req.targetElement ||
          cached.elementDescriptors.some((el) =>
            String(el.name || '').toLowerCase().includes(req.targetElement!.toLowerCase())
          );
        if (hasTarget) {
          return finish(
            'cached_uia',
            false,
            'none',
            false,
            0.9,
            `Valid cached ${cached.scope} state reused (${Date.now() - cached.observedAtMs}ms old).`,
            true
          );
        }
      }
    }

    // 3. Browser CDP accessibility tree
    if (req.isBrowserTask && req.cdpConnected && !req.needsVisualLayout) {
      this.axTreeRefreshes += 1;
      if (bucket) bucket.axTreeRefreshes += 1;
      return finish(
        'browser_ax_tree',
        false,
        'none',
        false,
        0.92,
        'Structured browser accessibility tree available via Stage 4 CDP.',
        false
      );
    }

    // 4. Targeted Windows UIA lookup
    if (req.uiaAvailable && !req.needsVisualLayout) {
      return finish(
        'targeted_uia',
        false,
        'none',
        false,
        0.86,
        'Targeted Windows UIA lookup preferred over screenshot.',
        false
      );
    }

    // 5. Fallback to targeted screenshot (and AI vision if visual reasoning requested)
    return finish(
      req.needsVisualLayout ? 'ai_vision' : 'targeted_screenshot',
      true,
      'targeted',
      Boolean(req.needsVisualLayout),
      0.6,
      'Structured observation unavailable — falling back to targeted screenshot.',
      false
    );
  }

  /**
   * Event-driven waiter with timeout, cancellation, and optional bounded fallback polling.
   * Never blocks indefinitely.
   */
  async waitForEvent(opts: WaitForPerceptionOptions): Promise<{
    ok: boolean;
    event?: PerceptionEvent;
    viaFallbackPoll?: boolean;
    cancelled?: boolean;
    timedOut?: boolean;
    elapsedMs: number;
  }> {
    const t0 = performance.now();
    const timeoutMs = Math.max(100, Math.min(30000, opts.timeoutMs ?? 5000));
    const typeSet = new Set(opts.types);
    const bucket = this.getOwnerBucket(opts.ownerId, false);

    const matches = (ev: PerceptionEvent): boolean => {
      if (ev.ownerId !== opts.ownerId) return false;
      if (!typeSet.has(ev.type)) return false;
      if (opts.windowOrTabId && ev.windowOrTabId !== opts.windowOrTabId) return false;
      if (opts.targetContains && !ev.target?.toLowerCase().includes(opts.targetContains.toLowerCase())) {
        return false;
      }
      if (opts.taskId && ev.taskId && ev.taskId !== opts.taskId) return false;
      return true;
    };

    if (opts.abortSignal?.aborted) {
      return { ok: false, cancelled: true, elapsedMs: Number((performance.now() - t0).toFixed(2)) };
    }

    // Immediate hit check in owner-scoped recent event buffer (last 1s)
    const searchBuf = bucket?.events ?? [];
    const recent = searchBuf.find((e) => Date.now() - e.timestamp <= 1000 && matches(e));
    if (recent) {
      return { ok: true, event: recent, elapsedMs: Number((performance.now() - t0).toFixed(2)) };
    }

    return new Promise((resolve) => {
      let settled = false;
      let pollTimer: NodeJS.Timeout | null = null;
      const done = (result: {
        ok: boolean;
        event?: PerceptionEvent;
        viaFallbackPoll?: boolean;
        cancelled?: boolean;
        timedOut?: boolean;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (pollTimer) clearInterval(pollTimer);
        unsub();
        opts.abortSignal?.removeEventListener('abort', onAbort);
        resolve({ ...result, elapsedMs: Number((performance.now() - t0).toFixed(2)) });
      };

      const onAbort = () => {
        const elapsed = performance.now() - t0;
        pushSample(this.cancelLatencyMs, elapsed);
        if (bucket) pushSample(bucket.cancelLatencyMs, elapsed);
        done({ ok: false, cancelled: true });
      };
      opts.abortSignal?.addEventListener('abort', onAbort, { once: true });

      const unsub = this.onEvent((ev) => {
        if (matches(ev)) done({ ok: true, event: ev });
      });

      const timeoutTimer = setTimeout(() => {
        done({ ok: false, timedOut: true });
      }, timeoutMs);

      if (opts.fallbackCheck) {
        const pollMs = Math.max(150, Math.min(2000, opts.fallbackPollMs ?? 350));
        pollTimer = setInterval(() => {
          void opts.fallbackCheck!()
            .then((hit) => {
              if (hit) done({ ok: true, viaFallbackPoll: true });
            })
            .catch(() => undefined);
        }, pollMs);
      }
    });
  }

  getMetrics(ownerId?: string): PerceptionMetricsSnapshot {
    const uptimeSec = Math.max(0.001, (Date.now() - this.startedAtMs) / 1000);
    if (ownerId !== undefined) {
      const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
      const bucket = clean ? this.getOwnerBucket(clean, false) : undefined;
      if (!bucket) {
        return {
          eventsReceived: 0,
          eventsDeduped: 0,
          eventsPerSecond: 0,
          eventProcessP50Ms: 0,
          eventProcessP95Ms: 0,
          cacheEntries: 0,
          cacheHits: 0,
          cacheMisses: 0,
          cacheHitRate: 0,
          cacheInvalidations: 0,
          cacheInvalidateP50Ms: 0,
          cacheInvalidateP95Ms: 0,
          fullScreenshots: 0,
          targetedScreenshots: 0,
          ocrCalls: 0,
          axTreeRefreshes: 0,
          aiVisionCalls: 0,
          takeoverDetections: 0,
          takeoverLatencyP50Ms: 0,
          takeoverLatencyP95Ms: 0,
          cancelLatencyP50Ms: 0,
          cancelLatencyP95Ms: 0,
          uiaEventRegistrationMs: 0,
        };
      }
      return {
        eventsReceived: bucket.eventsReceived,
        eventsDeduped: bucket.eventsDeduped,
        eventsPerSecond: Number((bucket.eventsReceived / uptimeSec).toFixed(3)),
        eventProcessP50Ms: pct(bucket.eventProcessMs, 50),
        eventProcessP95Ms: pct(bucket.eventProcessMs, 95),
        cacheEntries: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
        cacheInvalidations: 0,
        cacheInvalidateP50Ms: 0,
        cacheInvalidateP95Ms: 0,
        fullScreenshots: bucket.fullScreenshots,
        targetedScreenshots: bucket.targetedScreenshots,
        ocrCalls: bucket.ocrCalls,
        axTreeRefreshes: bucket.axTreeRefreshes,
        aiVisionCalls: bucket.aiVisionCalls,
        takeoverDetections: bucket.takeoverDetections,
        takeoverLatencyP50Ms: pct(bucket.takeoverLatencyMs, 50),
        takeoverLatencyP95Ms: pct(bucket.takeoverLatencyMs, 95),
        cancelLatencyP50Ms: pct(bucket.cancelLatencyMs, 50),
        cancelLatencyP95Ms: pct(bucket.cancelLatencyMs, 95),
        uiaEventRegistrationMs: this.uiaEventRegistrationMs,
      };
    }

    const cacheStats = this.cache.stats();
    return {
      eventsReceived: this.eventsReceived,
      eventsDeduped: this.eventsDeduped,
      eventsPerSecond: Number((this.eventsReceived / uptimeSec).toFixed(3)),
      eventProcessP50Ms: pct(this.eventProcessMs, 50),
      eventProcessP95Ms: pct(this.eventProcessMs, 95),
      cacheEntries: cacheStats.entries,
      cacheHits: cacheStats.hits,
      cacheMisses: cacheStats.misses,
      cacheHitRate: cacheStats.hitRate,
      cacheInvalidations: cacheStats.invalidations,
      cacheInvalidateP50Ms: cacheStats.invalidateP50Ms,
      cacheInvalidateP95Ms: cacheStats.invalidateP95Ms,
      fullScreenshots: this.fullScreenshots,
      targetedScreenshots: this.targetedScreenshots,
      ocrCalls: this.ocrCalls,
      axTreeRefreshes: this.axTreeRefreshes,
      aiVisionCalls: this.aiVisionCalls,
      takeoverDetections: this.takeoverDetections,
      takeoverLatencyP50Ms: pct(this.takeoverLatencyMs, 50),
      takeoverLatencyP95Ms: pct(this.takeoverLatencyMs, 95),
      cancelLatencyP50Ms: pct(this.cancelLatencyMs, 50),
      cancelLatencyP95Ms: pct(this.cancelLatencyMs, 95),
      uiaEventRegistrationMs: this.uiaEventRegistrationMs,
    };
  }

  getStatus(ownerId?: string): PerceptionStatusSnapshot {
    if (ownerId !== undefined) {
      const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
      const bucket = clean ? this.getOwnerBucket(clean, false) : undefined;
      const ownerMonitoredCount = clean
        ? Array.from(this.monitoredTasks.values()).filter((t) => t.ownerId === clean).length
        : 0;
      if (!bucket) {
        return {
          streamState: ownerMonitoredCount > 0 ? 'active' : 'idle',
          lastObservationSource: 'none',
          lastObservationAtMs: 0,
          taskObservationState: ownerMonitoredCount > 0 ? 'monitoring' : 'idle',
          visualFallbackRequired: false,
          userTakeoverPaused: false,
          metrics: this.getMetrics(clean),
        };
      }
      return {
        streamState: bucket.eventsReceived > 0 || ownerMonitoredCount > 0 ? 'active' : 'idle',
        lastObservationSource: bucket.lastObservationSource,
        activeWindow: bucket.activeWindow,
        activeBrowserTab: bucket.activeBrowserTab,
        lastObservationAtMs: bucket.lastObservationAtMs,
        taskObservationState: bucket.userTakeoverPaused
          ? 'paused_takeover'
          : bucket.recentWarning
            ? 'warning'
            : ownerMonitoredCount > 0
              ? 'monitoring'
              : 'idle',
        visualFallbackRequired: bucket.visualFallbackRequired,
        userTakeoverPaused: bucket.userTakeoverPaused,
        takeoverReason: bucket.takeoverReason,
        pausedTaskId: bucket.pausedTaskId,
        recentWarning: bucket.recentWarning,
        metrics: this.getMetrics(clean),
      };
    }

    return {
      streamState: this.eventsReceived > 0 || this.monitoredTasks.size > 0 ? 'active' : 'idle',
      lastObservationSource: this.lastObservationSource,
      activeWindow: this.activeWindow,
      activeBrowserTab: this.activeBrowserTab,
      lastObservationAtMs: this.lastObservationAtMs,
      taskObservationState: this.userTakeoverPaused
        ? 'paused_takeover'
        : this.recentWarning
          ? 'warning'
          : this.monitoredTasks.size > 0
            ? 'monitoring'
            : 'idle',
      visualFallbackRequired: this.visualFallbackRequired,
      userTakeoverPaused: this.userTakeoverPaused,
      takeoverReason: this.takeoverReason,
      pausedTaskId: this.pausedTaskId,
      recentWarning: this.recentWarning,
      metrics: this.getMetrics(),
    };
  }
}

export const sharedPerceptionEngine = new UnifiedPerceptionEngine();

