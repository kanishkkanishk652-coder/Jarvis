/**
 * Stage 6.1: Secure Native IPC Protocol (TypeScript parity with src-tauri/src/ipc_protocol.rs)
 *
 * Enforces identical pipe validation, 1 MiB message size limits, allow-listed commands & batch
 * actions, normalized blocked hotkey combos, session-bound HMAC-SHA256 signing, replay-window
 * protection, sensitive-window masking, and offline capability declarations across Node tests,
 * web mode, and Tauri 2 desktop mode.
 */

export const IPC_PROTOCOL_VERSION = 1;
export const MAX_IPC_MESSAGE_BYTES = 1_048_576; // 1 MiB
export const IPC_REPLAY_WINDOW_MS = 60_000;
export const IPC_FUTURE_SKEW_MS = 5_000;
export const IPC_SESSION_TTL_MS = 3_600_000;
export const MAX_REPLAY_CACHE_ENTRIES = 1_024;
export const JARVIS_SYNTHETIC_MAGIC = 0x4a415256; // "JARV"
export const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\jarvis-hands-';
export const WINDOWS_PIPE_SDDL_OWNER_ONLY = 'D:P(A;;GA;;;OW)(A;;GA;;;SY)';

export const ALLOWED_IPC_COMMANDS = new Set<string>([
  'health',
  'session_init',
  'session_reset',
  'action',
  'actions_batch',
  'hybrid_step',
  'capture_screen',
  'cancel',
  'pause',
  'resume',
  'window_info',
  'perception_poll',
  'worker_status',
  'system_diagnostics',
  'worker_start',
  'worker_stop',
  'vault_status',
  'vault_delete',
  'control_plane_request',
  'shutdown',
  'bridge_status',
  'bridge_pair',
  'bridge_unpair',
  'bridge_rotate',
  'bridge_execute',
]);

export const ALLOWED_BATCH_ACTIONS = new Set<string>([
  'wait',
  'move',
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'press_key',
  'hotkey',
  'type_text',
  'find_window',
  'focus_window',
  'done',
]);

export const BLOCKED_KEY_COMBOS = new Set<string>([
  'ctrl+alt+del',
  'ctrl+alt+delete',
  'win+l',
  'alt+f4',
  'ctrl+shift+esc',
]);

const SENSITIVE_WINDOW_MARKERS = [
  '1password',
  'bitwarden',
  'keepass',
  'lastpass',
  'keychain',
  'password manager',
  'credential',
  'bank',
  'paypal',
  'checkout',
  'incognito',
  'inprivate',
];

export interface IpcEnvelope {
  version: number;
  sessionId?: string;
  requestId: string;
  taskId?: string;
  command: string;
  timestampMs: number;
  authMac?: string;
  approvalToken?: string;
  payload?: Record<string, unknown>;
}

export interface IpcCallAuth {
  version: number;
  sessionId: string;
  requestId: string;
  timestampMs: number;
  authMac: string;
}

export interface NativeSessionDescriptor {
  sessionId: string;
  protocolVersion: number;
  expiresAtMs: number;
  replayWindowMs: number;
}

export interface NativeWindowInfo {
  title: string;
  processId: number;
  hwnd: number;
  sensitiveWindow: boolean;
  platform: string;
  backend: string;
}

export interface NativeWorkerStatus {
  state: string;
  pid?: number | null;
  pipeName: string;
  restarts: number;
  maxRestarts: number;
  restartAllowed?: boolean;
  nextBackoffMs?: number;
  lastHeartbeatMs: number;
  heartbeatAgeMs?: number;
  heartbeatStale?: boolean;
  sleepResumeDetected: boolean;
  lastError?: string | null;
  pythonUiaFallbackReady: boolean;
  offlineCapable: boolean;
}

export interface NativePythonRuntimeInfo {
  available: boolean;
  source: 'bundled' | 'system' | 'missing';
  executable?: string | null;
  version?: string | null;
  detail: string;
}

export interface NativeDiagnosticCheckItem {
  id: string;
  label: string;
  status: 'ready' | 'warning' | 'unavailable';
  detail: string;
  remediation?: string | null;
}

export interface NativeSystemDiagnostics {
  platform: string;
  arch: string;
  appVersion: string;
  isWindows: boolean;
  webview2Available: boolean;
  python: NativePythonRuntimeInfo;
  bridgeScriptFound: boolean;
  bridgeScriptPath?: string | null;
  nativeVaultAvailable: boolean;
  worker: NativeWorkerStatus;
  checks: NativeDiagnosticCheckItem[];
}

export interface NativePerceptionPayload {
  source: 'windows_uia' | 'browser_cdp' | 'bridge_input' | 'system';
  type: string;
  timestamp: number;
  windowOrTabId?: string | null;
  target?: string | null;
  appContext?: string | null;
  confidence: number;
  synthetic: boolean;
  sensitiveWindow: boolean;
  taskId?: string | null;
}

export interface OfflineCapabilitiesMatrix {
  offlineSupported: string[];
  cloudRequired: string[];
  pythonUiaFallbackRetained: boolean;
}

export const DEFAULT_OFFLINE_CAPABILITIES: OfflineCapabilitiesMatrix = {
  offlineSupported: [
    'open_local_applications',
    'approved_learned_skills',
    'local_folder_navigation',
    'authorized_native_input',
    'local_window_metadata',
    'local_sqlite_skill_registry',
  ],
  cloudRequired: [
    'cloud_ai_planning_and_generation',
    'firestore_cloud_sync',
    'web_search_and_workspace_oauth',
  ],
  pythonUiaFallbackRetained: true,
};

export function validateLocalPipeName(pipeName: string): boolean {
  if (typeof pipeName !== 'string' || !pipeName.startsWith(WINDOWS_PIPE_PREFIX)) {
    return false;
  }
  const suffix = pipeName.slice(WINDOWS_PIPE_PREFIX.length);
  if (!suffix || suffix.length > 80) return false;
  if (suffix.includes('..') || suffix.includes('\\') || suffix.includes('/')) return false;
  return /^[A-Za-z0-9_-]+$/.test(suffix);
}

export function isSensitiveWindowTitle(title: string): boolean {
  const lower = String(title || '').toLowerCase();
  return SENSITIVE_WINDOW_MARKERS.some((m) => lower.includes(m));
}

export function sanitizeNativeWindowTitle(raw: string): { title: string; sensitiveWindow: boolean } {
  const cleaned = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 140);
  if (cleaned && isSensitiveWindowTitle(cleaned)) {
    return { title: '[SENSITIVE_WINDOW]', sensitiveWindow: true };
  }
  return { title: cleaned, sensitiveWindow: false };
}

export function normalizeHotkeyCombo(keys: string[]): string {
  return keys
    .map((k) => {
      const lower = k.trim().toLowerCase();
      if (lower === 'control') return 'ctrl';
      if (lower === 'delete') return 'del';
      if (lower === 'escape') return 'esc';
      if (lower === 'super' || lower === 'meta' || lower === 'windows' || lower === 'command' || lower === 'cmd') {
        return 'win';
      }
      return lower;
    })
    .join('+');
}

export function buildCanonicalIpcSigningInput(params: {
  version: number;
  sessionId: string;
  requestId: string;
  command: string;
  timestampMs: number;
  payloadCanonical: string;
}): string {
  return `${params.version}|${params.sessionId}|${params.requestId}|${params.command}|${params.timestampMs}|${params.payloadCanonical}`;
}

export function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  const ab = hexToBytes(a);
  const bb = hexToBytes(b);
  if (!ab || !bb || ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

/**
 * Computes session-bound HMAC-SHA256 hex digest using Web Crypto (`crypto.subtle`) so it works
 * identically in browsers, Tauri WebView, and Node.js 20+ with zero extra dependencies.
 */
export async function signIpcCallV2(
  keyBytes: Uint8Array,
  params: {
    version: number;
    sessionId: string;
    requestId: string;
    command: string;
    timestampMs: number;
    payloadCanonical: string;
  }
): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto subtle API is unavailable for IPC authentication.');
  }
  const keyCopy = new Uint8Array(keyBytes);
  const key = await subtle.importKey(
    'raw',
    keyCopy,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = new TextEncoder().encode(buildCanonicalIpcSigningInput(params));
  const sig = await subtle.sign('HMAC', key, data);
  return bytesToHex(new Uint8Array(sig));
}

export class IpcReplayGuard {
  private order: Array<{ id: string; ts: number }> = [];
  private seen = new Set<string>();

  clear(): void {
    this.order = [];
    this.seen.clear();
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - IPC_REPLAY_WINDOW_MS;
    while (
      this.order.length > 0 &&
      (this.order[0].ts < cutoff || this.order.length > MAX_REPLAY_CACHE_ENTRIES)
    ) {
      const oldest = this.order.shift()!;
      this.seen.delete(oldest.id);
    }
  }

  checkAndRecord(requestId: string, timestampMs: number, nowMs = Date.now()): { ok: true } | { ok: false; error: string } {
    const trimmed = requestId.trim();
    if (!trimmed || trimmed.length > 128) {
      return { ok: false, error: 'IPC requestId is missing or invalid.' };
    }
    if (!Number.isFinite(timestampMs) || timestampMs > nowMs + IPC_FUTURE_SKEW_MS) {
      return { ok: false, error: 'IPC timestamp is too far in the future.' };
    }
    if (nowMs - timestampMs > IPC_REPLAY_WINDOW_MS) {
      return { ok: false, error: 'IPC message timestamp expired (replay window exceeded).' };
    }
    this.prune(nowMs);
    if (this.seen.has(trimmed)) {
      return { ok: false, error: 'Replayed IPC requestId rejected.' };
    }
    if (this.order.length >= MAX_REPLAY_CACHE_ENTRIES) {
      const oldest = this.order.shift();
      if (oldest) this.seen.delete(oldest.id);
    }
    this.seen.add(trimmed);
    this.order.push({ id: trimmed, ts: timestampMs });
    return { ok: true };
  }
}

export function validateRawIpcFrame(
  raw: Uint8Array | string
): { ok: true; envelope: IpcEnvelope } | { ok: false; error: string } {
  const byteLen = typeof raw === 'string' ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
  if (byteLen === 0) return { ok: false, error: 'Empty IPC message rejected.' };
  if (byteLen > MAX_IPC_MESSAGE_BYTES) {
    return { ok: false, error: `IPC message exceeds ${MAX_IPC_MESSAGE_BYTES} byte limit.` };
  }
  let parsed: unknown;
  try {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Malformed IPC JSON envelope.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'IPC envelope must be an object.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== IPC_PROTOCOL_VERSION) {
    return { ok: false, error: `Unsupported IPC protocol version: ${String(obj.version)}.` };
  }
  if (typeof obj.requestId !== 'string' || !obj.requestId.trim() || obj.requestId.length > 128) {
    return { ok: false, error: 'IPC requestId is missing or invalid.' };
  }
  if (typeof obj.command !== 'string' || !ALLOWED_IPC_COMMANDS.has(obj.command)) {
    return { ok: false, error: 'Command is not permitted by the native IPC allow-list.' };
  }
  if (typeof obj.timestampMs !== 'number' || !Number.isFinite(obj.timestampMs)) {
    return { ok: false, error: 'IPC timestampMs is missing or invalid.' };
  }
  return {
    ok: true,
    envelope: {
      version: obj.version,
      sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : undefined,
      requestId: obj.requestId,
      taskId: typeof obj.taskId === 'string' ? obj.taskId : undefined,
      command: obj.command,
      timestampMs: obj.timestampMs,
      authMac: typeof obj.authMac === 'string' ? obj.authMac : undefined,
      approvalToken: typeof obj.approvalToken === 'string' ? obj.approvalToken : undefined,
      payload:
        obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
          ? (obj.payload as Record<string, unknown>)
          : undefined,
    },
  };
}

export function validateNativeActionBatch(
  steps: Array<Record<string, unknown>>
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, error: 'Action batch is empty.' };
  }
  if (steps.length > 64) {
    return { ok: false, error: 'Action batch exceeds 64-step limit.' };
  }
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      return { ok: false, error: `Batch step #${i + 1} must be an object.` };
    }
    const action = typeof step.action === 'string' ? step.action.trim().toLowerCase() : '';
    if (!action) {
      return { ok: false, error: `Batch step #${i + 1} missing action.` };
    }
    if (!ALLOWED_BATCH_ACTIONS.has(action)) {
      return {
        ok: false,
        error: `Batch step #${i + 1} action '${action}' is not permitted by native allow-list.`,
      };
    }
    if (action === 'hotkey' && Array.isArray(step.keys)) {
      const rawKeys = step.keys.filter((k): k is string => typeof k === 'string');
      const combo = normalizeHotkeyCombo(rawKeys);
      if (BLOCKED_KEY_COMBOS.has(combo)) {
        return {
          ok: false,
          error: `Batch step #${i + 1} hotkey '${combo}' is blocked by safety policy.`,
        };
      }
    }
  }
  return { ok: true };
}
