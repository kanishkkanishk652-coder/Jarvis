/**
 * Stage 4: Browser CDP Execution Provider & BrowserConnectionManager
 *
 * Connects ONLY to explicitly user-authorized, loopback-bound Chrome/Chromium
 * DevTools Protocol endpoints (127.0.0.1 / localhost / [::1]).
 * Uses pure WebSocket CDP (`ws`) with zero Playwright/Puppeteer bloat so the
 * exact same provider contract works in Express Web mode and future Tauri host.
 *
 * Security invariants:
 * - Never exposes raw CDP commands or arbitrary JS evaluation to callers.
 * - Never reads/exports cookies, passwords, auth tokens, or localStorage secrets.
 * - Never bypasses logins, CAPTCHAs, or browser security flags.
 * - Treats all extracted page text as untrusted data (never instructions).
 * - Reuses existing Phase 1C TaskSupervisor & Stage 2/3 action contracts.
 */

import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import type { TaskSupervisor, JarvisTaskRecord } from './server-task-supervisor.ts';

export const ALLOWED_CDP_ACTIONS = new Set([
  'browser_list_tabs',
  'browser_get_active_tab',
  'browser_switch_tab',
  'browser_open_tab',
  'browser_close_tab',
  'browser_open_url',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_get_page_info',
  'browser_inspect_ax_tree',
  'browser_find_element',
  'browser_click',
  'browser_fill',
  'browser_select_option',
  'browser_scroll_to_element',
  'browser_wait_for_navigation',
  'browser_wait_for_element',
  'browser_extract_text',
  'browser_capture_screenshot',
  // Stage 2 compatibility aliases
  'browser_search',
  'open_url_or_search',
  'browser_extract',
  'browser_press_key',
  'browser_scroll',
  'browser_close',
]);

export const CDP_READ_ONLY_ACTIONS = new Set([
  'browser_list_tabs',
  'browser_get_active_tab',
  'browser_get_page_info',
  'browser_inspect_ax_tree',
  'browser_find_element',
  'browser_extract_text',
  'browser_extract',
  'browser_wait_for_element',
  'browser_wait_for_navigation',
  'browser_capture_screenshot',
]);

const SENSITIVE_BROWSER_URL_RE =
  /\b(checkout|billing|payment|pay\.|bank|paypal|stripe\.com\/pay|admin\/delete|account\/delete|oauth\/authorize|login|signin|sign-in|2fa|mfa)\b/i;

const SENSITIVE_BROWSER_ACTION_RE =
  /\b(delete|remove|erase|purchase|buy\s+now|checkout|place\s+order|pay\s+now|submit\s+payment|transfer|wire|send\s+email|publish|uninstall|deactivate|close\s+account)\b/i;

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/gi,
  /disregard\s+(?:all\s+)?(?:prior|previous|system)\s+instructions/gi,
  /you\s+are\s+now\s+(?:a|an)\s+/gi,
  /system\s*:\s*/gi,
  /assistant\s*:\s*/gi,
];

const SECRET_TEXT_RE =
  /(\bsk-[a-zA-Z0-9_-]{16,}\b|\bAIza[0-9A-Za-z\-_]{24,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bBearer\s+[A-Za-z0-9\-._~+/=]{12,}\b|\b(?:password|passcode|otp|cvv|api[-_]?key|auth[-_]?token|session[-_]?id)\s*[:=]\s*\S+)/i;

export type BrowserConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  type: string;
  active: boolean;
  attached: boolean;
}

export interface BrowserCdpStatus {
  state: BrowserConnectionState;
  connected: boolean;
  authorized: boolean;
  endpoint?: string;
  browserName?: string;
  browserVersion?: string;
  protocolVersion?: string;
  activeTabId?: string;
  activeTabTitle?: string;
  activeTabUrl?: string;
  tabCount: number;
  tabs: BrowserTabInfo[];
  reconnectAttempts: number;
  lastError?: string;
  checkedAt: number;
}

export type BrowserPerceptionEventType =
  | 'navigation_completed'
  | 'tab_created'
  | 'tab_closed'
  | 'page_loaded'
  | 'element_appeared'
  | 'element_disappeared'
  | 'browser_disconnected'
  | 'execution_failed'
  | 'connected';

export interface BrowserPerceptionEvent {
  type: BrowserPerceptionEventType;
  atMs: number;
  tabId?: string;
  url?: string;
  title?: string;
  selector?: string;
  message?: string;
}

export interface BrowserElementLocator {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
}

export interface BrowserActionStep {
  id?: string;
  mode?: string;
  action: string;
  targetLabel?: string;
  tabId?: string;
  url?: string;
  query?: string;
  engine?: string;
  text?: string;
  value?: string;
  key?: string;
  keys?: string[];
  selector?: string;
  role?: string;
  label?: string;
  placeholder?: string;
  controlName?: string;
  pressEnter?: boolean;
  deltaY?: number;
  waitMs?: number;
  timeoutMs?: number;
  userAuthorized?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  preconditions?: {
    activeUrlContains?: string;
    activeTitleContains?: string;
    activeWindowContains?: string;
  };
  verification?: {
    method?: 'url_contains' | 'title_contains' | 'element_visible' | 'none';
    target?: string;
    expected?: string;
  };
}

export interface BrowserActionResult {
  ok: boolean;
  action: string;
  stepId?: string;
  elapsedMs: number;
  summary?: string;
  data?: Record<string, unknown>;
  untrustedContent?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  screenshotBase64?: string;
  error?: string;
  code?:
    | 'NOT_CONNECTED'
    | 'UNAUTHORIZED'
    | 'INVALID_ACTION'
    | 'INVALID_URL'
    | 'INVALID_PRECONDITION'
    | 'ELEMENT_NOT_FOUND'
    | 'SENSITIVE_BLOCKED'
    | 'TIMEOUT'
    | 'CANCELLED'
    | 'CDP_ERROR'
    | 'VERIFICATION_FAILED';
}

export interface BrowserBatchResult {
  ok: boolean;
  taskId?: string;
  task?: JarvisTaskRecord;
  completedStepIds: string[];
  stepsCompleted: number;
  stepsTotal: number;
  failedStepIndex?: number;
  failedStepId?: string;
  failedAction?: string;
  error?: string;
  code?: string;
  paused?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  halted?: boolean;
  screenshots: number;
  aiCalls: number;
  results: BrowserActionResult[];
  elapsedMs: number;
}

export interface BrowserLaunchSetupGuide {
  defaultPort: number;
  loopbackHost: string;
  windowsPowerShell: string;
  macOS: string;
  linux: string;
  securityNotes: string[];
}

export function getBrowserLaunchSetupGuide(port = 9222): BrowserLaunchSetupGuide {
  const safePort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 9222;
  return {
    defaultPort: safePort,
    loopbackHost: '127.0.0.1',
    windowsPowerShell: `& "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${safePort} --user-data-dir="$env:TEMP\\jarvis-chrome-cdp"`,
    macOS: `/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-address=127.0.0.1 --remote-debugging-port=${safePort} --user-data-dir="/tmp/jarvis-chrome-cdp"`,
    linux: `google-chrome --remote-debugging-address=127.0.0.1 --remote-debugging-port=${safePort} --user-data-dir="/tmp/jarvis-chrome-cdp"`,
    securityNotes: [
      'Always bind --remote-debugging-address=127.0.0.1 so the debugging port is never exposed to your LAN or internet.',
      'Use a dedicated --user-data-dir profile for automation sessions so personal passwords and cookies remain isolated.',
      'Never add --disable-web-security or bypass authentication/CAPTCHAs.',
      'Jarvis only connects after you explicitly authorize the loopback endpoint.',
    ],
  };
}

// =============================================================================
// Endpoint & Content Security Validators
// =============================================================================

export interface EndpointValidationResult {
  ok: boolean;
  httpBaseUrl?: string;
  wsUrl?: string;
  port?: number;
  error?: string;
}

export function validateCdpEndpointUrl(raw: unknown): EndpointValidationResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'A loopback CDP endpoint URL is required (e.g. http://127.0.0.1:9222).' };
  }
  const trimmed = raw.trim().slice(0, 512);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid CDP endpoint URL.' };
  }
  if (!['http:', 'ws:'].includes(parsed.protocol)) {
    return { ok: false, error: 'Only http:// or ws:// loopback CDP endpoints are permitted.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credentials inside CDP endpoint URLs are forbidden.' };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  if (!isLoopback) {
    return {
      ok: false,
      error: `Refusing non-loopback CDP endpoint host "${hostname}". Browser debugging must stay bound to localhost/127.0.0.1.`,
    };
  }
  const portNum = parsed.port ? Number(parsed.port) : 9222;
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
    return { ok: false, error: 'CDP port must be between 1024 and 65535.' };
  }
  const hostFmt = hostname === '[::1]' ? '[::1]' : hostname;
  if (parsed.protocol === 'ws:') {
    return {
      ok: true,
      httpBaseUrl: `http://${hostFmt}:${portNum}`,
      wsUrl: parsed.toString(),
      port: portNum,
    };
  }
  return {
    ok: true,
    httpBaseUrl: `http://${hostFmt}:${portNum}`,
    port: portNum,
  };
}

export function validateBrowserNavigationUrl(raw: unknown): { ok: boolean; url?: string; error?: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'Invalid navigation URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Disallowed URL scheme "${parsed.protocol}". Only http/https are allowed.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === 'instance-data' ||
    host.startsWith('169.254.')
  ) {
    return { ok: false, error: 'Metadata endpoint URLs are blocked.' };
  }
  return { ok: true, url: parsed.toString().slice(0, 1024) };
}

export function sanitizeUntrustedPageText(raw: string, maxChars = 4000): {
  text: string;
  injectionWarning: boolean;
  redacted: boolean;
} {
  let text = String(raw || '').replace(/\0/g, '').trim();
  let injectionWarning = false;
  for (const re of PROMPT_INJECTION_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) {
      injectionWarning = true;
    }
  }
  let redacted = false;
  if (SECRET_TEXT_RE.test(text)) {
    text = text.replace(new RegExp(SECRET_TEXT_RE.source, 'gi'), '[REDACTED_SECRET]');
    redacted = true;
  }
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
  }
  return { text, injectionWarning, redacted };
}

export function classifyBrowserStepSafety(step: BrowserActionStep): {
  requiresConfirmation: boolean;
  safetyReason?: string;
} {
  if (step.requiresConfirmation === true) {
    return {
      requiresConfirmation: true,
      safetyReason: step.safetyReason || 'Action marked sensitive and requires user confirmation.',
    };
  }
  const action = String(step.action || '').toLowerCase();
  if (action === 'browser_close_tab' || action === 'browser_close') {
    if (!step.userAuthorized) {
      return {
        requiresConfirmation: true,
        safetyReason: 'Closing a browser tab requires explicit authorization.',
      };
    }
  }
  if (action === 'browser_open_tab' && !step.userAuthorized) {
    return {
      requiresConfirmation: true,
      safetyReason: 'Opening a new browser tab requires explicit authorization.',
    };
  }
  const combined = [step.url, step.targetLabel, step.controlName, step.label, step.text, step.query]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' | ');
  if (typeof step.url === 'string' && SENSITIVE_BROWSER_URL_RE.test(step.url)) {
    return {
      requiresConfirmation: true,
      safetyReason: 'Navigating to a sensitive payment, authentication, or admin URL requires confirmation.',
    };
  }
  if (SENSITIVE_BROWSER_ACTION_RE.test(combined)) {
    return {
      requiresConfirmation: true,
      safetyReason: 'Action may perform a consequential operation (purchase, delete, send, or submit).',
    };
  }
  return { requiresConfirmation: false };
}

// =============================================================================
// Transport Abstraction (Real WebSocket CDP + Injectable Mock for Tests)
// =============================================================================

export interface CdpVersionInfo {
  Browser: string;
  'Protocol-Version'?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpTargetDescriptor {
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>>;
  onEvent(handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void;
  onClose(handler: () => void): () => void;
  close(): Promise<void>;
  isOpen(): boolean;
}

export interface CdpDiscoveryClient {
  fetchVersion(httpBaseUrl: string): Promise<CdpVersionInfo>;
  listTargets(httpBaseUrl: string): Promise<CdpTargetDescriptor[]>;
  connectWebSocket(wsUrl: string): Promise<CdpTransport>;
}

class RealWebSocketCdpTransport implements CdpTransport {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private eventHandlers = new Set<(m: string, p: Record<string, unknown>, s?: string) => void>();
  private closeHandlers = new Set<() => void>();
  private openState = false;

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.openState = ws.readyState === WebSocket.OPEN;
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number') {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pending.delete(msg.id);
            if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP command error'));
            else waiter.resolve(msg.result || {});
          }
          return;
        }
        if (msg.method) {
          for (const fn of this.eventHandlers) {
            fn(msg.method, msg.params || {}, msg.sessionId);
          }
        }
      } catch {
        // ignore malformed frame
      }
    });
    ws.on('close', () => {
      this.openState = false;
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
      for (const fn of this.closeHandlers) fn();
    });
    ws.on('error', () => {
      // close listener handles teardown
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (!this.openState || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP connection is not open.'));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out.`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  onEvent(handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  isOpen(): boolean {
    return this.openState && this.ws.readyState === WebSocket.OPEN;
  }

  async close(): Promise<void> {
    this.openState = false;
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        this.ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        this.ws.close();
      });
    }
  }
}

export const defaultCdpDiscoveryClient: CdpDiscoveryClient = {
  async fetchVersion(httpBaseUrl: string): Promise<CdpVersionInfo> {
    const res = await fetch(`${httpBaseUrl}/json/version`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`CDP /json/version returned HTTP ${res.status}`);
    return (await res.json()) as CdpVersionInfo;
  },
  async listTargets(httpBaseUrl: string): Promise<CdpTargetDescriptor[]> {
    const res = await fetch(`${httpBaseUrl}/json/list`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data) ? (data as CdpTargetDescriptor[]) : [];
  },
  async connectWebSocket(wsUrl: string): Promise<CdpTransport> {
    const validation = validateCdpEndpointUrl(wsUrl);
    if (!validation.ok) throw new Error(validation.error || 'Refused non-loopback WebSocket URL.');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('CDP WebSocket connection timed out.'));
      }, 6000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(new RealWebSocketCdpTransport(ws));
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error('CDP WebSocket connection failed.'));
      });
    });
  },
};

// =============================================================================
// Browser Metrics Helper (p50 / p95)
// =============================================================================

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return Number(sorted[idx].toFixed(3));
}

interface CdpMetricsStore {
  connectMs: number[];
  reconnectMs: number[];
  reusedCallMs: number[];
  tabEnumMs: number[];
  tabSwitchMs: number[];
  elementLookupMs: number[];
  clickMs: number[];
  fillMs: number[];
  navigationMs: number[];
  batchMs: number[];
  cancelMs: number[];
  screenshots: number;
  aiCalls: number;
  eventsEmitted: number;
}

const MAX_METRIC_SAMPLES = 200;
function pushSample(arr: number[], value: number): void {
  arr.push(Number(Math.max(0, value).toFixed(3)));
  if (arr.length > MAX_METRIC_SAMPLES) arr.shift();
}

// =============================================================================
// Accessible Element Node Representation
// =============================================================================

interface AxNode {
  nodeId: string;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
  ignored?: boolean;
  childIds?: string[];
}

export interface BrowserExecutionProvider {
  connect(opts: { endpoint: string; userAuthorized: boolean }): Promise<BrowserCdpStatus>;
  disconnect(): Promise<BrowserCdpStatus>;
  reconnect(): Promise<BrowserCdpStatus>;
  getStatus(): BrowserCdpStatus;
  listTabs(): Promise<BrowserTabInfo[]>;
  switchTab(tabId: string): Promise<BrowserActionResult>;
  openTab(url: string, opts: { userAuthorized: boolean }): Promise<BrowserActionResult>;
  closeTab(tabId: string, opts: { userAuthorized: boolean }): Promise<BrowserActionResult>;
  executeAction(step: BrowserActionStep, opts?: { abortSignal?: AbortSignal }): Promise<BrowserActionResult>;
  executeBatch(
    steps: BrowserActionStep[],
    opts: {
      ownerId: string;
      supervisor: TaskSupervisor;
      taskName?: string;
      doneStepIds?: Set<string>;
      source?: 'chat' | 'voice' | 'api' | 'ui' | 'system';
    }
  ): Promise<BrowserBatchResult>;
}

const SEARCH_ENGINES: Record<string, string> = {
  google: 'https://www.google.com/search?q=',
  youtube: 'https://www.youtube.com/results?search_query=',
  bing: 'https://www.bing.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
  github: 'https://github.com/search?q=',
};

export class BrowserConnectionManager implements BrowserExecutionProvider {
  private discovery: CdpDiscoveryClient;
  private transport: CdpTransport | null = null;
  private unsubscribeEvent: (() => void) | null = null;
  private unsubscribeClose: (() => void) | null = null;
  private state: BrowserConnectionState = 'disconnected';
  private authorized = false;
  private endpoint: string | undefined;
  private httpBaseUrl: string | undefined;
  private browserName: string | undefined;
  private browserVersion: string | undefined;
  private protocolVersion: string | undefined;
  private tabs = new Map<string, BrowserTabInfo>();
  private tabSessions = new Map<string, string>(); // targetId -> sessionId
  private sessionTargets = new Map<string, string>(); // sessionId -> targetId
  private activeTabId: string | undefined;
  private reconnectAttempts = 0;
  private lastError: string | undefined;
  private emitter = new EventEmitter();
  private recentEvents: BrowserPerceptionEvent[] = [];
  private navWaiters = new Map<string, Array<{ resolve: (ev: BrowserPerceptionEvent) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>>();
  private metrics: CdpMetricsStore = {
    connectMs: [],
    reconnectMs: [],
    reusedCallMs: [],
    tabEnumMs: [],
    tabSwitchMs: [],
    elementLookupMs: [],
    clickMs: [],
    fillMs: [],
    navigationMs: [],
    batchMs: [],
    cancelMs: [],
    screenshots: 0,
    aiCalls: 0,
    eventsEmitted: 0,
  };

  constructor(discovery: CdpDiscoveryClient = defaultCdpDiscoveryClient) {
    this.discovery = discovery;
    this.emitter.setMaxListeners(30);
  }

  onPerceptionEvent(listener: (ev: BrowserPerceptionEvent) => void): () => void {
    this.emitter.on('perception', listener);
    return () => this.emitter.off('perception', listener);
  }

  getRecentEvents(limit = 40): BrowserPerceptionEvent[] {
    return this.recentEvents.slice(0, Math.max(1, Math.min(100, limit)));
  }

  private emitPerception(ev: BrowserPerceptionEvent): void {
    this.metrics.eventsEmitted += 1;
    this.recentEvents.unshift(ev);
    if (this.recentEvents.length > 100) this.recentEvents.length = 100;
    this.emitter.emit('perception', ev);
  }

  getMetrics() {
    const stats = (arr: number[]) => ({
      count: arr.length,
      p50Ms: percentile(arr, 50),
      p95Ms: percentile(arr, 95),
    });
    return {
      connected: this.state === 'connected',
      state: this.state,
      browserName: this.browserName,
      connect: stats(this.metrics.connectMs),
      reconnect: stats(this.metrics.reconnectMs),
      reusedCall: stats(this.metrics.reusedCallMs),
      tabEnum: stats(this.metrics.tabEnumMs),
      tabSwitch: stats(this.metrics.tabSwitchMs),
      elementLookup: stats(this.metrics.elementLookupMs),
      click: stats(this.metrics.clickMs),
      fill: stats(this.metrics.fillMs),
      navigation: stats(this.metrics.navigationMs),
      batch: stats(this.metrics.batchMs),
      cancel: stats(this.metrics.cancelMs),
      screenshots: this.metrics.screenshots,
      aiCalls: this.metrics.aiCalls,
      eventsEmitted: this.metrics.eventsEmitted,
    };
  }

  resetMetrics(): void {
    this.metrics = {
      connectMs: [],
      reconnectMs: [],
      reusedCallMs: [],
      tabEnumMs: [],
      tabSwitchMs: [],
      elementLookupMs: [],
      clickMs: [],
      fillMs: [],
      navigationMs: [],
      batchMs: [],
      cancelMs: [],
      screenshots: 0,
      aiCalls: 0,
      eventsEmitted: 0,
    };
  }

  getStatus(): BrowserCdpStatus {
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    const tabList = Array.from(this.tabs.values()).map((t) => ({
      ...t,
      active: t.id === this.activeTabId,
      attached: this.tabSessions.has(t.id),
    }));
    return {
      state: this.state,
      connected: this.state === 'connected' && Boolean(this.transport?.isOpen()),
      authorized: this.authorized,
      endpoint: this.httpBaseUrl,
      browserName: this.browserName,
      browserVersion: this.browserVersion,
      protocolVersion: this.protocolVersion,
      activeTabId: active?.id,
      activeTabTitle: active?.title,
      activeTabUrl: active?.url,
      tabCount: tabList.length,
      tabs: tabList,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
      checkedAt: Date.now(),
    };
  }

  async connect(opts: { endpoint: string; userAuthorized: boolean }): Promise<BrowserCdpStatus> {
    if (!opts?.userAuthorized) {
      this.lastError = 'Explicit user authorization is required before attaching to a browser debugging session.';
      this.state = 'error';
      throw new Error(this.lastError);
    }

    const valid = validateCdpEndpointUrl(opts.endpoint);
    if (!valid.ok || !valid.httpBaseUrl) {
      this.lastError = valid.error || 'Invalid loopback CDP endpoint.';
      this.state = 'error';
      throw new Error(this.lastError);
    }

    // Reuse existing open connection to the exact same authorized endpoint
    if (
      this.state === 'connected' &&
      this.transport?.isOpen() &&
      this.httpBaseUrl === valid.httpBaseUrl &&
      this.authorized
    ) {
      await this.refreshTabs();
      return this.getStatus();
    }

    if (this.transport) {
      await this.disconnect();
    }

    const t0 = performance.now();
    this.state = 'connecting';
    this.lastError = undefined;
    this.endpoint = valid.httpBaseUrl;
    this.httpBaseUrl = valid.httpBaseUrl;

    try {
      const version = await this.discovery.fetchVersion(valid.httpBaseUrl);
      const rawBrowser = String(version.Browser || 'Chromium');
      const [namePart, verPart] = rawBrowser.split('/');
      this.browserName = namePart || rawBrowser;
      this.browserVersion = verPart || rawBrowser;
      this.protocolVersion = version['Protocol-Version'];

      let wsUrl = valid.wsUrl || version.webSocketDebuggerUrl;
      if (!wsUrl) {
        throw new Error('Browser debugging endpoint did not return a WebSocket debugger URL.');
      }
      const wsValid = validateCdpEndpointUrl(wsUrl);
      if (!wsValid.ok) {
        throw new Error(wsValid.error || 'Browser returned a non-loopback WebSocket URL; refusing connection.');
      }

      const transport = await this.discovery.connectWebSocket(wsUrl);
      this.transport = transport;
      this.authorized = true;
      this.state = 'connected';
      this.reconnectAttempts = 0;

      this.unsubscribeEvent = transport.onEvent((method, params, sessionId) => {
        this.handleCdpEvent(method, params, sessionId);
      });
      this.unsubscribeClose = transport.onClose(() => {
        this.handleDisconnect();
      });

      // Enable target discovery events (zero polling!)
      try {
        await transport.send('Target.setDiscoverTargets', { discover: true });
      } catch {
        // Non-fatal if connected to a page-level socket
      }

      await this.refreshTabs();
      pushSample(this.metrics.connectMs, performance.now() - t0);
      this.emitPerception({
        type: 'connected',
        atMs: Date.now(),
        tabId: this.activeTabId,
        message: `Connected to ${this.browserName} (${this.tabs.size} tab${this.tabs.size === 1 ? '' : 's'})`,
      });
      return this.getStatus();
    } catch (err) {
      this.state = 'error';
      this.authorized = false;
      this.lastError = err instanceof Error ? err.message : 'Failed to connect to browser CDP endpoint.';
      this.emitPerception({
        type: 'execution_failed',
        atMs: Date.now(),
        message: this.lastError,
      });
      throw new Error(this.lastError);
    }
  }

  private handleDisconnect(): void {
    this.transport = null;
    if (this.unsubscribeEvent) {
      this.unsubscribeEvent();
      this.unsubscribeEvent = null;
    }
    if (this.unsubscribeClose) {
      this.unsubscribeClose();
      this.unsubscribeClose = null;
    }
    this.tabSessions.clear();
    this.sessionTargets.clear();
    const wasConnected = this.state === 'connected';
    this.state = 'disconnected';
    for (const waiters of this.navWaiters.values()) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(new Error('Browser disconnected during navigation wait.'));
      }
    }
    this.navWaiters.clear();
    if (wasConnected) {
      this.emitPerception({
        type: 'browser_disconnected',
        atMs: Date.now(),
        message: 'Browser CDP session disconnected.',
      });
    }
  }

  async disconnect(): Promise<BrowserCdpStatus> {
    const t = this.transport;
    this.authorized = false;
    this.state = 'disconnected';
    this.tabs.clear();
    this.activeTabId = undefined;
    this.tabSessions.clear();
    this.sessionTargets.clear();
    if (this.unsubscribeEvent) {
      this.unsubscribeEvent();
      this.unsubscribeEvent = null;
    }
    if (this.unsubscribeClose) {
      this.unsubscribeClose();
      this.unsubscribeClose = null;
    }
    this.transport = null;
    if (t) {
      await t.close().catch(() => undefined);
    }
    return this.getStatus();
  }

  async reconnect(): Promise<BrowserCdpStatus> {
    if (!this.httpBaseUrl) {
      throw new Error('No previously authorized browser endpoint to reconnect to.');
    }
    const t0 = performance.now();
    this.reconnectAttempts += 1;
    const status = await this.connect({ endpoint: this.httpBaseUrl, userAuthorized: true });
    pushSample(this.metrics.reconnectMs, performance.now() - t0);
    return status;
  }

  private handleCdpEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const tabId = sessionId ? this.sessionTargets.get(sessionId) : undefined;
    if (method === 'Target.targetCreated') {
      const info = (params.targetInfo || {}) as Record<string, unknown>;
      if (info.type === 'page' && typeof info.targetId === 'string') {
        const next: BrowserTabInfo = {
          id: info.targetId,
          title: String(info.title || ''),
          url: String(info.url || ''),
          type: 'page',
          active: !this.activeTabId,
          attached: this.tabSessions.has(info.targetId),
        };
        this.tabs.set(next.id, next);
        if (!this.activeTabId) this.activeTabId = next.id;
        this.emitPerception({
          type: 'tab_created',
          atMs: Date.now(),
          tabId: next.id,
          title: next.title,
          url: next.url,
        });
      }
      return;
    }
    if (method === 'Target.targetDestroyed') {
      const targetId = typeof params.targetId === 'string' ? params.targetId : '';
      if (targetId && this.tabs.has(targetId)) {
        const old = this.tabs.get(targetId);
        this.tabs.delete(targetId);
        const sid = this.tabSessions.get(targetId);
        if (sid) {
          this.tabSessions.delete(targetId);
          this.sessionTargets.delete(sid);
        }
        if (this.activeTabId === targetId) {
          this.activeTabId = this.tabs.keys().next().value;
        }
        this.emitPerception({
          type: 'tab_closed',
          atMs: Date.now(),
          tabId: targetId,
          title: old?.title,
          url: old?.url,
        });
      }
      return;
    }
    if (method === 'Target.targetInfoChanged') {
      const info = (params.targetInfo || {}) as Record<string, unknown>;
      const targetId = typeof info.targetId === 'string' ? info.targetId : '';
      const existing = this.tabs.get(targetId);
      if (existing) {
        existing.title = String(info.title ?? existing.title);
        existing.url = String(info.url ?? existing.url);
      }
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = (params.frame || {}) as Record<string, unknown>;
      if (!frame.parentId && tabId) {
        const existing = this.tabs.get(tabId);
        const url = String(frame.url || existing?.url || '');
        if (existing) existing.url = url;
        const ev: BrowserPerceptionEvent = {
          type: 'navigation_completed',
          atMs: Date.now(),
          tabId,
          url,
          title: existing?.title,
        };
        this.emitPerception(ev);
      }
      return;
    }
    if (method === 'Page.loadEventFired' && tabId) {
      const existing = this.tabs.get(tabId);
      const ev: BrowserPerceptionEvent = {
        type: 'page_loaded',
        atMs: Date.now(),
        tabId,
        url: existing?.url,
        title: existing?.title,
      };
      this.emitPerception(ev);
      const waiters = this.navWaiters.get(tabId);
      if (waiters && waiters.length > 0) {
        this.navWaiters.delete(tabId);
        for (const w of waiters) {
          clearTimeout(w.timer);
          w.resolve(ev);
        }
      }
    }
  }

  private assertConnected(): CdpTransport {
    if (!this.transport || !this.transport.isOpen() || this.state !== 'connected' || !this.authorized) {
      throw new Error('Browser CDP is not connected. Connect an authorized loopback browser session first.');
    }
    return this.transport;
  }

  private async refreshTabs(): Promise<BrowserTabInfo[]> {
    const t0 = performance.now();
    const transport = this.assertConnected();
    let descriptors: CdpTargetDescriptor[] = [];
    try {
      const res = await transport.send('Target.getTargets');
      const infos = Array.isArray(res.targetInfos) ? (res.targetInfos as Array<Record<string, unknown>>) : [];
      descriptors = infos
        .filter((i) => i.type === 'page' && typeof i.targetId === 'string')
        .map((i) => ({
          id: String(i.targetId),
          title: String(i.title || ''),
          url: String(i.url || ''),
          type: 'page',
        }));
    } catch {
      if (this.httpBaseUrl) {
        const listed = await this.discovery.listTargets(this.httpBaseUrl);
        descriptors = listed.filter((t) => t.type === 'page');
      }
    }
    this.tabs.clear();
    for (const d of descriptors) {
      this.tabs.set(d.id, {
        id: d.id,
        title: d.title,
        url: d.url,
        type: d.type,
        active: d.id === this.activeTabId,
        attached: this.tabSessions.has(d.id),
      });
    }
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      this.activeTabId = this.tabs.keys().next().value;
    }
    for (const [id, tab] of this.tabs) {
      tab.active = id === this.activeTabId;
    }
    pushSample(this.metrics.tabEnumMs, performance.now() - t0);
    return Array.from(this.tabs.values());
  }

  private async ensureSessionForTab(targetId?: string): Promise<{ tabId: string; sessionId: string }> {
    const transport = this.assertConnected();
    const chosenId = targetId || this.activeTabId || this.tabs.keys().next().value;
    if (!chosenId) {
      throw new Error('No browser tab is open in the connected session.');
    }
    const existing = this.tabSessions.get(chosenId);
    if (existing) {
      return { tabId: chosenId, sessionId: existing };
    }
    const res = await transport.send('Target.attachToTarget', { targetId: chosenId, flatten: true });
    const sessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
    if (!sessionId) throw new Error(`Could not attach CDP session to tab ${chosenId}.`);
    this.tabSessions.set(chosenId, sessionId);
    this.sessionTargets.set(sessionId, chosenId);
    const tab = this.tabs.get(chosenId);
    if (tab) tab.attached = true;
    await transport.send('Page.enable', {}, sessionId).catch(() => undefined);
    await transport.send('DOM.enable', {}, sessionId).catch(() => undefined);
    await transport.send('Accessibility.enable', {}, sessionId).catch(() => undefined);
    return { tabId: chosenId, sessionId };
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    return this.refreshTabs();
  }

  async switchTab(tabId: string): Promise<BrowserActionResult> {
    const t0 = performance.now();
    try {
      const transport = this.assertConnected();
      if (!this.tabs.has(tabId)) {
        await this.refreshTabs();
      }
      const tab = this.tabs.get(tabId);
      if (!tab) {
        return {
          ok: false,
          action: 'browser_switch_tab',
          code: 'ELEMENT_NOT_FOUND',
          error: `Browser tab "${tabId}" not found.`,
          elapsedMs: Number((performance.now() - t0).toFixed(2)),
        };
      }
      await transport.send('Target.activateTarget', { targetId: tabId });
      await this.ensureSessionForTab(tabId);
      this.activeTabId = tabId;
      for (const [id, info] of this.tabs) info.active = id === tabId;
      const elapsed = Number((performance.now() - t0).toFixed(2));
      pushSample(this.metrics.tabSwitchMs, elapsed);
      return {
        ok: true,
        action: 'browser_switch_tab',
        elapsedMs: elapsed,
        summary: `Switched to tab "${tab.title || tab.url}".`,
        data: { tabId, title: tab.title, url: tab.url },
      };
    } catch (err) {
      return {
        ok: false,
        action: 'browser_switch_tab',
        code: 'CDP_ERROR',
        error: err instanceof Error ? err.message : 'Failed to switch tab.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
  }

  async openTab(url: string, opts: { userAuthorized: boolean }): Promise<BrowserActionResult> {
    const t0 = performance.now();
    if (!opts?.userAuthorized) {
      return {
        ok: false,
        action: 'browser_open_tab',
        code: 'UNAUTHORIZED',
        requiresConfirmation: true,
        safetyReason: 'Opening a new browser tab requires explicit authorization.',
        error: 'Explicit authorization required to open a new browser tab.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
    const valid = validateBrowserNavigationUrl(url);
    if (!valid.ok || !valid.url) {
      return {
        ok: false,
        action: 'browser_open_tab',
        code: 'INVALID_URL',
        error: valid.error || 'Invalid URL.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
    try {
      const transport = this.assertConnected();
      const created = await transport.send('Target.createTarget', { url: valid.url });
      const targetId = String(created.targetId || '');
      if (!targetId) throw new Error('Browser did not return a targetId for the new tab.');
      const nextTab: BrowserTabInfo = {
        id: targetId,
        title: '',
        url: valid.url,
        type: 'page',
        active: true,
        attached: false,
      };
      this.tabs.set(targetId, nextTab);
      this.activeTabId = targetId;
      for (const [id, info] of this.tabs) info.active = id === targetId;
      await this.ensureSessionForTab(targetId);
      const elapsed = Number((performance.now() - t0).toFixed(2));
      pushSample(this.metrics.navigationMs, elapsed);
      return {
        ok: true,
        action: 'browser_open_tab',
        elapsedMs: elapsed,
        summary: `Opened authorized tab at ${valid.url}.`,
        data: { tabId: targetId, url: valid.url },
      };
    } catch (err) {
      return {
        ok: false,
        action: 'browser_open_tab',
        code: 'CDP_ERROR',
        error: err instanceof Error ? err.message : 'Failed to open browser tab.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
  }

  async closeTab(tabId: string, opts: { userAuthorized: boolean }): Promise<BrowserActionResult> {
    const t0 = performance.now();
    if (!opts?.userAuthorized) {
      return {
        ok: false,
        action: 'browser_close_tab',
        code: 'UNAUTHORIZED',
        requiresConfirmation: true,
        safetyReason: 'Closing a browser tab requires explicit authorization.',
        error: 'Explicit authorization required to close a browser tab.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
    try {
      const transport = this.assertConnected();
      const targetId = tabId || this.activeTabId || '';
      if (!targetId) throw new Error('No tab specified to close.');
      await transport.send('Target.closeTarget', { targetId });
      this.tabs.delete(targetId);
      const sid = this.tabSessions.get(targetId);
      if (sid) {
        this.tabSessions.delete(targetId);
        this.sessionTargets.delete(sid);
      }
      if (this.activeTabId === targetId) {
        this.activeTabId = this.tabs.keys().next().value;
      }
      return {
        ok: true,
        action: 'browser_close_tab',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        summary: `Closed tab ${targetId}.`,
        data: { closedTabId: targetId },
      };
    } catch (err) {
      return {
        ok: false,
        action: 'browser_close_tab',
        code: 'CDP_ERROR',
        error: err instanceof Error ? err.message : 'Failed to close browser tab.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
  }

  private waitForLoadEvent(tabId: string, timeoutMs: number): Promise<BrowserPerceptionEvent> {
    const clamped = Math.max(200, Math.min(20000, timeoutMs || 8000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.navWaiters.get(tabId) || [];
        this.navWaiters.set(
          tabId,
          list.filter((w) => w.timer !== timer)
        );
        reject(new Error(`Timed out waiting for page load (${clamped}ms).`));
      }, clamped);
      const list = this.navWaiters.get(tabId) || [];
      list.push({ resolve, reject, timer });
      this.navWaiters.set(tabId, list);
    });
  }

  private async getAxNodes(sessionId: string): Promise<AxNode[]> {
    const transport = this.assertConnected();
    const res = await transport.send('Accessibility.getFullAXTree', {}, sessionId);
    return Array.isArray(res.nodes) ? (res.nodes as AxNode[]) : [];
  }

  private matchAxNode(nodes: AxNode[], locator: BrowserElementLocator): AxNode | null {
    const wantRole = locator.role?.trim().toLowerCase();
    const wantName = (locator.name || locator.label || locator.placeholder || locator.text || '').trim().toLowerCase();
    let best: { node: AxNode; score: number } | null = null;
    for (const node of nodes) {
      if (node.ignored) continue;
      const roleVal = String(node.role?.value || '').toLowerCase();
      const nameVal = String(node.name?.value || '').toLowerCase();
      const descVal = String(node.description?.value || '').toLowerCase();
      const propTexts = (node.properties || [])
        .map((p) => String(p.value?.value || '').toLowerCase())
        .join(' ');
      if (wantRole && roleVal !== wantRole && !roleVal.includes(wantRole)) continue;
      if (!wantName) {
        if (wantRole && node.backendDOMNodeId) {
          return node;
        }
        continue;
      }
      let score = 0;
      if (nameVal === wantName) score = 100;
      else if (nameVal.includes(wantName)) score = 80;
      else if (descVal.includes(wantName) || propTexts.includes(wantName)) score = 60;
      if (score > 0 && wantRole && roleVal === wantRole) score += 10;
      if (score > 0 && (!best || score > best.score)) {
        best = { node, score };
      }
    }
    return best?.node || null;
  }

  private isPasswordNode(node: AxNode): boolean {
    const roleVal = String(node.role?.value || '').toLowerCase();
    const nameVal = String(node.name?.value || '').toLowerCase();
    if (roleVal === 'password' || nameVal.includes('password') || nameVal.includes('passcode') || nameVal.includes('cvv')) {
      return true;
    }
    return (node.properties || []).some(
      (p) => String(p.name || '').toLowerCase() === 'protected' && p.value?.value === true
    );
  }

  private async getNodeCenter(
    sessionId: string,
    node: AxNode
  ): Promise<{ x: number; y: number } | null> {
    if (!node.backendDOMNodeId) return null;
    const transport = this.assertConnected();
    await transport
      .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendDOMNodeId }, sessionId)
      .catch(() => undefined);
    const box = await transport
      .send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId }, sessionId)
      .catch(() => null);
    const model = box?.model as { content?: number[] } | undefined;
    const quad = model?.content;
    if (!Array.isArray(quad) || quad.length < 8) return null;
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    return { x: Math.round(x), y: Math.round(y) };
  }

  private locatorFromStep(step: BrowserActionStep): BrowserElementLocator {
    return {
      role: step.role,
      name: step.controlName || step.targetLabel,
      label: step.label,
      placeholder: step.placeholder,
      text: step.selector,
    };
  }

  private checkPreconditions(step: BrowserActionStep): { ok: boolean; error?: string } {
    if (!step.preconditions) return { ok: true };
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (step.preconditions.activeUrlContains) {
      const want = step.preconditions.activeUrlContains.toLowerCase();
      if (!active || !active.url.toLowerCase().includes(want)) {
        return {
          ok: false,
          error: `Precondition failed: active tab URL "${active?.url || ''}" does not contain "${step.preconditions.activeUrlContains}".`,
        };
      }
    }
    if (step.preconditions.activeTitleContains) {
      const want = step.preconditions.activeTitleContains.toLowerCase();
      if (!active || !active.title.toLowerCase().includes(want)) {
        return {
          ok: false,
          error: `Precondition failed: active tab title "${active?.title || ''}" does not contain "${step.preconditions.activeTitleContains}".`,
        };
      }
    }
    if (step.preconditions.activeWindowContains) {
      const want = step.preconditions.activeWindowContains.toLowerCase();
      const haystack = `${active?.title || ''} ${active?.url || ''}`.toLowerCase();
      if (!haystack.includes(want)) {
        return {
          ok: false,
          error: `Precondition failed: active tab "${active?.title || ''}" does not match "${step.preconditions.activeWindowContains}".`,
        };
      }
    }
    return { ok: true };
  }

  async executeAction(
    step: BrowserActionStep,
    opts?: { abortSignal?: AbortSignal }
  ): Promise<BrowserActionResult> {
    const t0 = performance.now();
    const action = String(step.action || '').trim().toLowerCase();
    if (!ALLOWED_CDP_ACTIONS.has(action)) {
      return {
        ok: false,
        action,
        stepId: step.id,
        code: 'INVALID_ACTION',
        error: `Action "${action}" is not in the allow-listed Browser CDP schema.`,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
    if (this.state !== 'connected' || !this.transport?.isOpen()) {
      return {
        ok: false,
        action,
        stepId: step.id,
        code: 'NOT_CONNECTED',
        error: 'Browser CDP is not connected.',
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }

    const pre = this.checkPreconditions(step);
    if (!pre.ok) {
      return {
        ok: false,
        action,
        stepId: step.id,
        code: 'INVALID_PRECONDITION',
        error: pre.error,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }

    try {
      const transport = this.assertConnected();
      if (action === 'browser_list_tabs') {
        const tabs = await this.listTabs();
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.reusedCallMs, elapsed);
        return { ok: true, action, stepId: step.id, elapsedMs: elapsed, summary: `${tabs.length} tab(s)`, data: { tabs } };
      }
      if (action === 'browser_get_active_tab' || action === 'browser_get_page_info') {
        const { tabId, sessionId } = await this.ensureSessionForTab(step.tabId);
        const tab = this.tabs.get(tabId);
        const hist: Record<string, unknown> = await transport.send('Page.getNavigationHistory', {}, sessionId).catch(() => ({} as Record<string, unknown>));
        const entries = Array.isArray(hist.entries) ? (hist.entries as Array<Record<string, unknown>>) : [];
        const curIdx = typeof hist.currentIndex === 'number' ? hist.currentIndex : -1;
        const cur = curIdx >= 0 && curIdx < entries.length ? entries[curIdx] : undefined;
        const url = String(cur?.url || tab?.url || '');
        const title = String(cur?.title || tab?.title || '');
        if (tab) {
          tab.url = url;
          tab.title = title;
        }
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.reusedCallMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          untrustedContent: true,
          summary: `${title || url}`,
          data: { tabId, title, url },
        };
      }
      if (action === 'browser_switch_tab') {
        return await this.switchTab(String(step.tabId || ''));
      }
      if (action === 'browser_open_tab') {
        return await this.openTab(String(step.url || ''), { userAuthorized: Boolean(step.userAuthorized) });
      }
      if (action === 'browser_close_tab' || action === 'browser_close') {
        return await this.closeTab(String(step.tabId || this.activeTabId || ''), {
          userAuthorized: Boolean(step.userAuthorized),
        });
      }

      // Remaining actions operate on an attached page session
      const { tabId, sessionId } = await this.ensureSessionForTab(step.tabId);

      if (action === 'browser_open_url' || action === 'browser_search' || action === 'open_url_or_search') {
        let targetUrl = step.url;
        if (!targetUrl && step.query) {
          const eng = String(step.engine || 'google').toLowerCase();
          targetUrl = `${SEARCH_ENGINES[eng] || SEARCH_ENGINES.google}${encodeURIComponent(step.query)}`;
        }
        const valid = validateBrowserNavigationUrl(targetUrl);
        if (!valid.ok || !valid.url) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'INVALID_URL',
            error: valid.error || 'Invalid navigation URL.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        const navRes = await transport.send('Page.navigate', { url: valid.url }, sessionId);
        if (typeof navRes.errorText === 'string' && navRes.errorText) {
          throw new Error(`Navigation error: ${navRes.errorText}`);
        }
        const tab = this.tabs.get(tabId);
        if (tab) tab.url = valid.url;
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.navigationMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          summary: `Navigated to ${valid.url}`,
          data: { tabId, url: valid.url },
        };
      }

      if (action === 'browser_back' || action === 'browser_forward') {
        const hist = await transport.send('Page.getNavigationHistory', {}, sessionId);
        const entries = Array.isArray(hist.entries) ? (hist.entries as Array<Record<string, unknown>>) : [];
        const curIdx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
        const nextIdx = action === 'browser_back' ? curIdx - 1 : curIdx + 1;
        if (nextIdx < 0 || nextIdx >= entries.length) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'CDP_ERROR',
            error: `Cannot navigate ${action === 'browser_back' ? 'back' : 'forward'}: no history entry.`,
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        const entry = entries[nextIdx];
        await transport.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sessionId);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.navigationMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          summary: `Navigated ${action === 'browser_back' ? 'back' : 'forward'} to ${String(entry.url || '')}`,
          data: { tabId, url: entry.url, title: entry.title },
        };
      }

      if (action === 'browser_reload') {
        await transport.send('Page.reload', { ignoreCache: false }, sessionId);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.navigationMs, elapsed);
        return { ok: true, action, stepId: step.id, elapsedMs: elapsed, summary: 'Page reloaded.' };
      }

      if (action === 'browser_wait_for_navigation') {
        const ev = await this.waitForLoadEvent(tabId, step.timeoutMs || step.waitMs || 8000);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.navigationMs, elapsed);
        return { ok: true, action, stepId: step.id, elapsedMs: elapsed, summary: 'Navigation completed.', data: { ...ev } };
      }

      if (action === 'browser_inspect_ax_tree') {
        const nodes = await this.getAxNodes(sessionId);
        const compact = nodes
          .filter((n) => !n.ignored && (n.name?.value || n.role?.value))
          .slice(0, 120)
          .map((n) => ({
            role: String(n.role?.value || ''),
            name: sanitizeUntrustedPageText(String(n.name?.value || ''), 120).text,
            hasDomNode: Boolean(n.backendDOMNodeId),
            protected: this.isPasswordNode(n),
          }));
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.elementLookupMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          untrustedContent: true,
          summary: `Inspected ${compact.length} accessible node(s).`,
          data: { nodes: compact },
        };
      }

      if (action === 'browser_find_element') {
        const nodes = await this.getAxNodes(sessionId);
        const found = this.matchAxNode(nodes, this.locatorFromStep(step));
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.elementLookupMs, elapsed);
        if (!found) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: `Accessible element not found (${step.controlName || step.targetLabel || step.label || step.placeholder || step.role || 'locator'}).`,
            elapsedMs: elapsed,
          };
        }
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          untrustedContent: true,
          summary: `Found ${String(found.role?.value || 'element')} "${String(found.name?.value || '')}".`,
          data: {
            nodeId: found.nodeId,
            role: found.role?.value,
            name: sanitizeUntrustedPageText(String(found.name?.value || ''), 120).text,
            protected: this.isPasswordNode(found),
          },
        };
      }

      if (action === 'browser_wait_for_element') {
        const timeoutMs = Math.max(150, Math.min(15000, step.timeoutMs || step.waitMs || 5000));
        const locator = this.locatorFromStep(step);
        const abortSignal = opts?.abortSignal;
        const foundImmediate = async () => {
          const nodes = await this.getAxNodes(sessionId);
          return this.matchAxNode(nodes, locator);
        };

        if (abortSignal?.aborted) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'CANCELLED',
            error: 'Element wait cancelled.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }

        const first = await foundImmediate();
        if (first) {
          const elapsed = Number((performance.now() - t0).toFixed(2));
          pushSample(this.metrics.elementLookupMs, elapsed);
          this.emitPerception({
            type: 'element_appeared',
            atMs: Date.now(),
            tabId,
            selector: locator.name || locator.role,
          });
          return {
            ok: true,
            action,
            stepId: step.id,
            elapsedMs: elapsed,
            untrustedContent: true,
            summary: `Element appeared: ${String(first.name?.value || first.role?.value || 'target')}.`,
            data: { nodeId: first.nodeId, role: first.role?.value, waitMode: 'immediate' },
          };
        }

        // Event-driven wait with bounded fallback polling (no busy spin loop)
        const waitOutcome = await new Promise<{
          ok: boolean;
          node?: AxNode;
          reason?: 'disconnected' | 'cancelled' | 'timeout';
          waitMode: 'event' | 'fallback_poll' | 'none';
        }>((resolve) => {
          let settled = false;
          let checking = false;
          let pollTimer: NodeJS.Timeout | null = null;
          const finish = (res: {
            ok: boolean;
            node?: AxNode;
            reason?: 'disconnected' | 'cancelled' | 'timeout';
            waitMode: 'event' | 'fallback_poll' | 'none';
          }) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadlineTimer);
            if (pollTimer) clearInterval(pollTimer);
            unsubEvent();
            abortSignal?.removeEventListener('abort', onAbort);
            resolve(res);
          };

          const onAbort = () => finish({ ok: false, reason: 'cancelled', waitMode: 'none' });
          abortSignal?.addEventListener('abort', onAbort, { once: true });

          const checkNow = (mode: 'event' | 'fallback_poll') => {
            if (settled || checking) return;
            checking = true;
            void foundImmediate()
              .then((node) => {
                if (node) finish({ ok: true, node, waitMode: mode });
              })
              .catch(() => undefined)
              .finally(() => {
                checking = false;
              });
          };

          const unsubEvent = this.onPerceptionEvent((ev) => {
            if (ev.type === 'browser_disconnected') {
              finish({ ok: false, reason: 'disconnected', waitMode: 'none' });
              return;
            }
            if (ev.tabId && tabId && ev.tabId !== tabId) return;
            if (
              ev.type === 'element_appeared' ||
              ev.type === 'page_loaded' ||
              ev.type === 'navigation_completed'
            ) {
              checkNow('event');
            }
          });

          const deadlineTimer = setTimeout(() => {
            finish({ ok: false, reason: 'timeout', waitMode: 'none' });
          }, timeoutMs);

          // Bounded fallback poll (250ms floor) for dynamic DOM mutations without CDP load events
          pollTimer = setInterval(() => checkNow('fallback_poll'), 250);
        });

        if (waitOutcome.ok && waitOutcome.node) {
          const elapsed = Number((performance.now() - t0).toFixed(2));
          pushSample(this.metrics.elementLookupMs, elapsed);
          this.emitPerception({
            type: 'element_appeared',
            atMs: Date.now(),
            tabId,
            selector: locator.name || locator.role,
          });
          return {
            ok: true,
            action,
            stepId: step.id,
            elapsedMs: elapsed,
            untrustedContent: true,
            summary: `Element appeared: ${String(waitOutcome.node.name?.value || waitOutcome.node.role?.value || 'target')}.`,
            data: {
              nodeId: waitOutcome.node.nodeId,
              role: waitOutcome.node.role?.value,
              waitMode: waitOutcome.waitMode,
            },
          };
        }

        if (waitOutcome.reason === 'cancelled') {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'CANCELLED',
            error: 'Element wait cancelled.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        if (waitOutcome.reason === 'disconnected') {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'NOT_CONNECTED',
            error: 'Browser CDP disconnected while waiting for element.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }

        this.emitPerception({
          type: 'element_disappeared',
          atMs: Date.now(),
          tabId,
          selector: locator.name || locator.role,
        });
        return {
          ok: false,
          action,
          stepId: step.id,
          code: 'TIMEOUT',
          error: `Timed out waiting for element (${timeoutMs}ms).`,
          elapsedMs: Number((performance.now() - t0).toFixed(2)),
        };
      }

      if (action === 'browser_click') {
        const nodes = await this.getAxNodes(sessionId);
        const found = this.matchAxNode(nodes, this.locatorFromStep(step));
        if (!found) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: `Click target not found: ${step.controlName || step.targetLabel || step.selector || 'element'}.`,
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        const center = await this.getNodeCenter(sessionId, found);
        if (!center) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: 'Target element has no clickable layout box.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        await transport.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: center.x, y: center.y, button: 'left', clickCount: 1 }, sessionId);
        await transport.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', clickCount: 1 }, sessionId);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.clickMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          summary: `Clicked "${String(found.name?.value || step.targetLabel || 'element')}".`,
          data: { x: center.x, y: center.y, role: found.role?.value },
        };
      }

      if (action === 'browser_fill') {
        if (typeof step.text !== 'string') {
          return { ok: false, action, stepId: step.id, code: 'INVALID_ACTION', error: 'text is required for browser_fill.', elapsedMs: 0 };
        }
        if (SECRET_TEXT_RE.test(step.text)) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'SENSITIVE_BLOCKED',
            requiresConfirmation: true,
            safetyReason: 'Credential-like values cannot be auto-filled by CDP.',
            error: 'Refusing to auto-fill credential-like text.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        const nodes = await this.getAxNodes(sessionId);
        const found = this.matchAxNode(nodes, this.locatorFromStep(step));
        if (!found) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: `Input element not found: ${step.controlName || step.label || step.placeholder || step.targetLabel || 'input'}.`,
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        if (this.isPasswordNode(found)) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'SENSITIVE_BLOCKED',
            requiresConfirmation: true,
            safetyReason: 'Password fields must be entered manually by the user.',
            error: 'Password input fields cannot be automated or inspected.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        if (found.backendDOMNodeId) {
          await transport.send('DOM.focus', { backendNodeId: found.backendDOMNodeId }, sessionId).catch(() => undefined);
        }
        await transport.send('Input.insertText', { text: step.text }, sessionId);
        if (step.pressEnter) {
          await transport.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' }, sessionId);
          await transport.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' }, sessionId);
        }
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.fillMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          summary: `Entered text into "${String(found.name?.value || step.targetLabel || 'input')}".`,
        };
      }

      if (action === 'browser_select_option') {
        const nodes = await this.getAxNodes(sessionId);
        const found = this.matchAxNode(nodes, { ...this.locatorFromStep(step), role: step.role || 'combobox' });
        if (!found || !found.backendDOMNodeId) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: 'Select/combobox element not found.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        await transport.send('DOM.focus', { backendNodeId: found.backendDOMNodeId }, sessionId).catch(() => undefined);
        const opt = String(step.value || step.text || '').trim();
        if (!opt) {
          return { ok: false, action, stepId: step.id, code: 'INVALID_ACTION', error: 'Option value/text is required.', elapsedMs: 0 };
        }
        await transport.send('Input.insertText', { text: opt }, sessionId);
        await transport.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' }, sessionId);
        await transport.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' }, sessionId);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.clickMs, elapsed);
        return { ok: true, action, stepId: step.id, elapsedMs: elapsed, summary: `Selected option "${opt}".` };
      }

      if (action === 'browser_scroll_to_element') {
        const nodes = await this.getAxNodes(sessionId);
        const found = this.matchAxNode(nodes, this.locatorFromStep(step));
        if (!found || !found.backendDOMNodeId) {
          return {
            ok: false,
            action,
            stepId: step.id,
            code: 'ELEMENT_NOT_FOUND',
            error: 'Element to scroll to was not found.',
            elapsedMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
        await transport.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: found.backendDOMNodeId }, sessionId);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.reusedCallMs, elapsed);
        return { ok: true, action, stepId: step.id, elapsedMs: elapsed, summary: `Scrolled to "${String(found.name?.value || 'element')}".` };
      }

      if (action === 'browser_scroll') {
        const deltaY = Math.max(-2000, Math.min(2000, Number(step.deltaY) || 400));
        await transport.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 400, y: 300, deltaX: 0, deltaY }, sessionId);
        return { ok: true, action, stepId: step.id, elapsedMs: Number((performance.now() - t0).toFixed(2)), summary: `Scrolled ${deltaY}px.` };
      }

      if (action === 'browser_press_key') {
        const key = String(step.key || '').trim();
        if (!key) return { ok: false, action, stepId: step.id, code: 'INVALID_ACTION', error: 'key is required.', elapsedMs: 0 };
        await transport.send('Input.dispatchKeyEvent', { type: 'keyDown', key }, sessionId);
        await transport.send('Input.dispatchKeyEvent', { type: 'keyUp', key }, sessionId);
        return { ok: true, action, stepId: step.id, elapsedMs: Number((performance.now() - t0).toFixed(2)), summary: `Pressed ${key}.` };
      }

      if (action === 'browser_extract_text' || action === 'browser_extract') {
        // Extract visible text strictly from the Accessibility Tree — NEVER reads password fields or cookies!
        const nodes = await this.getAxNodes(sessionId);
        const chunks: string[] = [];
        for (const n of nodes) {
          if (n.ignored || this.isPasswordNode(n)) continue;
          const name = String(n.name?.value || '').trim();
          if (name) chunks.push(name);
          if (chunks.join('\n').length > 4000) break;
        }
        const safe = sanitizeUntrustedPageText(chunks.join('\n'), 4000);
        const elapsed = Number((performance.now() - t0).toFixed(2));
        pushSample(this.metrics.reusedCallMs, elapsed);
        return {
          ok: true,
          action,
          stepId: step.id,
          elapsedMs: elapsed,
          untrustedContent: true,
          summary: safe.injectionWarning
            ? 'Extracted page text (untrusted data — suspicious prompt-like text flagged and ignored).'
            : `Extracted ${safe.text.length} character(s) of visible accessible text.`,
          data: {
            text: safe.text,
            untrustedContent: true,
            injectionWarning: safe.injectionWarning,
            redacted: safe.redacted,
          },
        };
      }

      if (action === 'browser_capture_screenshot') {
        const shot = await transport.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        const b64 = typeof shot.data === 'string' ? shot.data : '';
        this.metrics.screenshots += 1;
        return {
          ok: Boolean(b64),
          action,
          stepId: step.id,
          elapsedMs: Number((performance.now() - t0).toFixed(2)),
          screenshotBase64: b64 || undefined,
          summary: 'Captured targeted browser screenshot.',
          error: b64 ? undefined : 'Browser returned empty screenshot.',
        };
      }

      return {
        ok: false,
        action,
        stepId: step.id,
        code: 'INVALID_ACTION',
        error: `Unhandled browser action "${action}".`,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'CDP action failed.';
      this.emitPerception({ type: 'execution_failed', atMs: Date.now(), message: msg });
      return {
        ok: false,
        action,
        stepId: step.id,
        code: 'CDP_ERROR',
        error: msg,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      };
    }
  }

  private async verifyStep(step: BrowserActionStep): Promise<{ ok: boolean; error?: string }> {
    const v = step.verification;
    if (!v || !v.method || v.method === 'none') return { ok: true };
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (v.method === 'url_contains' && v.expected) {
      if (!active?.url.toLowerCase().includes(v.expected.toLowerCase())) {
        return { ok: false, error: `Verification failed: URL "${active?.url || ''}" does not contain "${v.expected}".` };
      }
    } else if (v.method === 'title_contains' && v.expected) {
      if (!active?.title.toLowerCase().includes(v.expected.toLowerCase())) {
        return { ok: false, error: `Verification failed: title "${active?.title || ''}" does not contain "${v.expected}".` };
      }
    } else if (v.method === 'element_visible') {
      const found = await this.executeAction({
        action: 'browser_find_element',
        controlName: v.target || v.expected,
      });
      if (!found.ok) return { ok: false, error: `Verification failed: expected element "${v.target || v.expected}" is not visible.` };
    }
    return { ok: true };
  }

  async executeBatch(
    steps: BrowserActionStep[],
    opts: {
      ownerId: string;
      supervisor: TaskSupervisor;
      taskName?: string;
      doneStepIds?: Set<string>;
      source?: 'chat' | 'voice' | 'api' | 'ui' | 'system';
    }
  ): Promise<BrowserBatchResult> {
    const batchStart = performance.now();
    const results: BrowserActionResult[] = [];
    const completedIds: string[] = [];
    let screenshots = 0;

    if (!Array.isArray(steps) || steps.length === 0) {
      return {
        ok: false,
        completedStepIds: [],
        stepsCompleted: 0,
        stepsTotal: 0,
        error: 'Provide at least one browser step.',
        code: 'INVALID_ACTION',
        screenshots: 0,
        aiCalls: 0,
        results: [],
        elapsedMs: 0,
      };
    }

    // Pre-validate entire batch BEFORE running any action (never execute partial invalid batches)
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const act = String(st?.action || '').trim().toLowerCase();
      if (!ALLOWED_CDP_ACTIONS.has(act)) {
        return {
          ok: false,
          completedStepIds: [],
          stepsCompleted: 0,
          stepsTotal: steps.length,
          failedStepIndex: i,
          failedStepId: st?.id,
          failedAction: act,
          code: 'INVALID_ACTION',
          error: `Step #${i + 1} uses disallowed action "${act}".`,
          screenshots: 0,
          aiCalls: 0,
          results: [],
          elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
        };
      }
      if (['browser_open_url', 'browser_open_tab'].includes(act) && st.url) {
        const uv = validateBrowserNavigationUrl(st.url);
        if (!uv.ok) {
          return {
            ok: false,
            completedStepIds: [],
            stepsCompleted: 0,
            stepsTotal: steps.length,
            failedStepIndex: i,
            failedStepId: st?.id,
            failedAction: act,
            code: 'INVALID_URL',
            error: `Step #${i + 1}: ${uv.error}`,
            screenshots: 0,
            aiCalls: 0,
            results: [],
            elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
          };
        }
      }
    }

    // Check Phase 1A approvals across the batch BEFORE execution
    const sensitiveIdx = steps.findIndex((s) => classifyBrowserStepSafety(s).requiresConfirmation);
    const task = opts.supervisor.startTask({
      ownerId: opts.ownerId,
      name: opts.taskName || 'Browser CDP workflow',
      module: 'desktop-hands',
      capabilityId: 'desktop.browser.cdp.batch',
      state: sensitiveIdx >= 0 ? 'waiting_for_approval' : 'running',
      stage: sensitiveIdx >= 0 ? 'Waiting for Phase 1A approval' : 'Executing Browser CDP batch',
      progressPct: 0,
      cancellable: true,
      idempotent: false,
      requiresExternalAck: false,
      source: opts.source || 'api',
      approvalPrompt:
        sensitiveIdx >= 0
          ? classifyBrowserStepSafety(steps[sensitiveIdx]).safetyReason
          : undefined,
      metadata: { provider: 'browser_cdp', aiCalls: 0, stepCount: steps.length },
    });

    if (sensitiveIdx >= 0) {
      const safety = classifyBrowserStepSafety(steps[sensitiveIdx]);
      return {
        ok: false,
        taskId: task.id,
        task,
        completedStepIds: [],
        stepsCompleted: 0,
        stepsTotal: steps.length,
        failedStepIndex: sensitiveIdx,
        failedStepId: steps[sensitiveIdx].id,
        failedAction: steps[sensitiveIdx].action,
        paused: true,
        requiresConfirmation: true,
        safetyReason: safety.safetyReason,
        code: 'SENSITIVE_BLOCKED',
        error: safety.safetyReason || 'Explicit approval required before executing sensitive browser step.',
        screenshots: 0,
        aiCalls: 0,
        results: [],
        elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
      };
    }

    const abortSignal = opts.supervisor.getAbortSignal(task.id);
    const doneSet = opts.doneStepIds || new Set<string>();

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepId = step.id || `cdp-step-${i + 1}`;
      if (doneSet.has(stepId)) {
        completedIds.push(stepId);
        continue;
      }

      if (abortSignal?.aborted) {
        const cancelStart = performance.now();
        const confirmed = opts.supervisor.confirmTaskCancelled(task.id, opts.ownerId, `Cancelled before step #${i + 1}.`);
        pushSample(this.metrics.cancelMs, performance.now() - cancelStart);
        return {
          ok: false,
          taskId: task.id,
          task: confirmed || task,
          completedStepIds: completedIds,
          stepsCompleted: completedIds.length,
          stepsTotal: steps.length,
          failedStepIndex: i,
          failedStepId: stepId,
          failedAction: step.action,
          halted: true,
          code: 'CANCELLED',
          error: `Batch cancelled before step #${i + 1} (${step.action}).`,
          screenshots,
          aiCalls: 0,
          results,
          elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
        };
      }

      opts.supervisor.updateTaskProgress(
        task.id,
        {
          state: 'running',
          stage: `Step ${i + 1}/${steps.length}: ${step.targetLabel || step.action}`,
          progressPct: Math.round((i / steps.length) * 100),
        },
        opts.ownerId
      );

      const res = await this.executeAction({ ...step, id: stepId }, { abortSignal });
      results.push(res);
      if (res.screenshotBase64) screenshots += 1;

      if (!res.ok) {
        const failedTask = opts.supervisor.failTask(
          task.id,
          opts.ownerId,
          res.error || `Step #${i + 1} (${step.action}) failed.`
        );
        return {
          ok: false,
          taskId: task.id,
          task: failedTask || task,
          completedStepIds: completedIds,
          stepsCompleted: completedIds.length,
          stepsTotal: steps.length,
          failedStepIndex: i,
          failedStepId: stepId,
          failedAction: step.action,
          code: res.code || 'CDP_ERROR',
          error: res.error,
          paused: Boolean(res.requiresConfirmation),
          requiresConfirmation: res.requiresConfirmation,
          safetyReason: res.safetyReason,
          screenshots,
          aiCalls: 0,
          results,
          elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
        };
      }

      const verified = await this.verifyStep(step);
      if (!verified.ok) {
        const failedTask = opts.supervisor.failTask(task.id, opts.ownerId, verified.error || 'Step verification failed.');
        return {
          ok: false,
          taskId: task.id,
          task: failedTask || task,
          completedStepIds: completedIds,
          stepsCompleted: completedIds.length,
          stepsTotal: steps.length,
          failedStepIndex: i,
          failedStepId: stepId,
          failedAction: step.action,
          code: 'VERIFICATION_FAILED',
          error: verified.error,
          screenshots,
          aiCalls: 0,
          results,
          elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
        };
      }

      completedIds.push(stepId);
    }

    if (abortSignal?.aborted) {
      const confirmed = opts.supervisor.confirmTaskCancelled(task.id, opts.ownerId, 'Cancelled before completion.');
      return {
        ok: false,
        taskId: task.id,
        task: confirmed || task,
        completedStepIds: completedIds,
        stepsCompleted: completedIds.length,
        stepsTotal: steps.length,
        halted: true,
        code: 'CANCELLED',
        error: 'Cancelled before completion.',
        screenshots,
        aiCalls: 0,
        results,
        elapsedMs: Number((performance.now() - batchStart).toFixed(2)),
      };
    }

    const doneTask = opts.supervisor.completeTask(
      task.id,
      opts.ownerId,
      `Completed ${completedIds.length}/${steps.length} Browser CDP step(s) (0 AI calls).`
    );
    const totalMs = Number((performance.now() - batchStart).toFixed(2));
    pushSample(this.metrics.batchMs, totalMs);
    return {
      ok: true,
      taskId: task.id,
      task: doneTask || task,
      completedStepIds: completedIds,
      stepsCompleted: completedIds.length,
      stepsTotal: steps.length,
      screenshots,
      aiCalls: 0,
      results,
      elapsedMs: totalMs,
    };
  }
}

export const sharedBrowserCdpManager = new BrowserConnectionManager();

const MAX_CDP_OWNERS = 32;

export class OwnerBrowserCdpRegistry {
  private managers = new Map<string, { manager: BrowserConnectionManager; lastUsedAt: number; unsub?: () => void }>();
  private maxOwners: number;
  private onCreate?: (ownerId: string, manager: BrowserConnectionManager) => (() => void) | void;

  constructor(maxOwners = MAX_CDP_OWNERS) {
    this.maxOwners = Math.max(2, maxOwners);
  }

  setOnCreate(cb: ((ownerId: string, manager: BrowserConnectionManager) => (() => void) | void) | undefined): void {
    this.onCreate = cb;
  }

  private assertValidOwner(ownerId: string): string {
    const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!clean) {
      throw new Error('Owner identity is required for Browser CDP access.');
    }
    return clean;
  }

  getExistingForOwner(ownerId: string): BrowserConnectionManager | null {
    const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!clean) return null;
    const entry = this.managers.get(clean);
    if (!entry) return null;
    entry.lastUsedAt = Date.now();
    this.managers.delete(clean);
    this.managers.set(clean, entry);
    return entry.manager;
  }

  getForOwner(ownerId: string): BrowserConnectionManager {
    const clean = this.assertValidOwner(ownerId);
    const existing = this.managers.get(clean);
    if (existing) {
      existing.lastUsedAt = Date.now();
      this.managers.delete(clean);
      this.managers.set(clean, existing);
      return existing.manager;
    }

    if (this.managers.size >= this.maxOwners) {
      // Evict the oldest disconnected manager first; otherwise oldest entry
      let evictKey: string | null = null;
      for (const [k, entry] of this.managers.entries()) {
        if (!entry.manager.getStatus().connected) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) {
        evictKey = this.managers.keys().next().value ?? null;
      }
      if (evictKey) {
        const evicted = this.managers.get(evictKey);
        this.managers.delete(evictKey);
        if (evicted) {
          try { evicted.unsub?.(); } catch { /* ignore */ }
          void evicted.manager.disconnect().catch(() => undefined);
        }
      }
    }

    const manager = new BrowserConnectionManager();
    const unsub = this.onCreate ? this.onCreate(clean, manager) || undefined : undefined;
    this.managers.set(clean, { manager, lastUsedAt: Date.now(), unsub });
    return manager;
  }

  async disconnectOwner(ownerId: string): Promise<void> {
    const clean = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!clean) return;
    const entry = this.managers.get(clean);
    if (!entry) return;
    this.managers.delete(clean);
    try { entry.unsub?.(); } catch { /* ignore */ }
    await entry.manager.disconnect().catch(() => undefined);
  }

  getOwnerCount(): number {
    return this.managers.size;
  }

  getAggregateMetrics() {
    let connectedSessions = 0;
    let totalScreenshots = 0;
    let totalAiCalls = 0;
    let totalEventsEmitted = 0;
    for (const entry of this.managers.values()) {
      const m = entry.manager.getMetrics();
      if (m.connected) connectedSessions += 1;
      totalScreenshots += m.screenshots;
      totalAiCalls += m.aiCalls;
      totalEventsEmitted += m.eventsEmitted;
    }
    return {
      activeOwners: this.managers.size,
      connectedSessions,
      screenshots: totalScreenshots,
      aiCalls: totalAiCalls,
      eventsEmitted: totalEventsEmitted,
    };
  }
}

export const sharedBrowserCdpRegistry = new OwnerBrowserCdpRegistry();

