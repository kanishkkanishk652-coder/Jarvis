import type {
  BridgeWsEvent,
  CompiledSkill,
  DesktopHandsAction,
  DesktopHandsActionType,
  DesktopHandsFrame,
  ExecutionHistoryEntry,
  HybridBatchPlan,
  HybridBridgeCapabilities,
  HybridExecutionMode,
  HybridPlanStep,
  RecordedCheckpoint,
  RecordedRawEvent,
  SavedWorkflow,
  SkillVariableDef,
} from '../types/jarvis';

export const DEFAULT_BRIDGE_URL = 'http://localhost:47821';
export const REQUIRED_BRIDGE_VERSION = '2.3';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://localhost:3000',
  'https://127.0.0.1:3000',
  'https://ais-dev-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app',
  'https://ais-pre-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app',
];

const ACTION_ALIASES: Record<string, DesktopHandsActionType> = {
  click: 'click',
  left_click: 'click',
  leftclick: 'click',
  double_click: 'double_click',
  doubleclick: 'double_click',
  dblclick: 'double_click',
  right_click: 'right_click',
  rightclick: 'right_click',
  move: 'move',
  moveto: 'move',
  move_to: 'move',
  hover: 'move',
  drag: 'drag',
  dragto: 'drag',
  drag_to: 'drag',
  type_text: 'type_text',
  typetext: 'type_text',
  type: 'type_text',
  write: 'type_text',
  press_key: 'press_key',
  presskey: 'press_key',
  press: 'press_key',
  key: 'press_key',
  hotkey: 'hotkey',
  shortcut: 'hotkey',
  scroll: 'scroll',
  wait: 'wait',
  sleep: 'wait',
  done: 'done',
};

export function validateBridgeUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:') return null;
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return null;
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return null;
    }
    return `http://${parsed.hostname}:${port}`;
  } catch {
    return null;
  }
}

export function normalizePairingToken(raw: string): string {
  const stripInvisibleAndTrim = (value: string) =>
    value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();

  let cleaned = stripInvisibleAndTrim(String(raw ?? ''));
  // Iteratively strip matching surrounding quotes and accidental "Pairing Token:" label
  // prefixes so inputs like '"Pairing Token: abc"' and 'Pairing Token: "abc"' match.
  for (let i = 0; i < 4; i++) {
    const prev = cleaned;
    cleaned = stripInvisibleAndTrim(cleaned);
    if (
      cleaned.length >= 2 &&
      ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'")))
    ) {
      cleaned = stripInvisibleAndTrim(cleaned.slice(1, -1));
    }
    cleaned = stripInvisibleAndTrim(
      cleaned.replace(/^pairing\s*token\s*[:=]\s*/i, '')
    );
    if (cleaned === prev) break;
  }
  return cleaned;
}

export interface BridgeHealthResult {
  ok: boolean;
  authorized: boolean;
  tokenMode?: 'persistent' | 'ephemeral';
  supportsBatch?: boolean;
  supportsHybrid?: boolean;
  websocket?: boolean;
  modes?: HybridBridgeCapabilities;
  supportsRecording?: boolean;
  recordingBackend?: string;
  dpiAware?: boolean;
  globalEsc?: boolean;
  persistentToken?: boolean;
  version?: string;
  halted?: boolean;
  haltReason?: string;
  platform?: string;
  screenWidth?: number;
  screenHeight?: number;
}

export async function checkBridgeHealth(
  bridgeUrl: string,
  token: string
): Promise<BridgeHealthResult> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl) {
    throw new Error('Bridge URL must point to http://localhost or http://127.0.0.1 (port 1024–65535).');
  }
  const cleanToken = normalizePairingToken(token);
  const headers: Record<string, string> = {};
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${safeUrl}/health`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as Partial<BridgeHealthResult> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || `Bridge rejected connection (${res.status}).`);
    }
    return {
      ok: Boolean(data.ok),
      authorized: Boolean(data.authorized),
      tokenMode:
        data.tokenMode === 'persistent' || data.tokenMode === 'ephemeral'
          ? data.tokenMode
          : typeof data.persistentToken === 'boolean'
            ? data.persistentToken
              ? 'persistent'
              : 'ephemeral'
            : undefined,
      supportsBatch: Boolean(data.supportsBatch),
      supportsHybrid: Boolean(data.supportsHybrid),
      websocket: Boolean(data.websocket),
      modes:
        data.modes && typeof data.modes === 'object'
          ? {
              system: data.modes.system !== false,
              browser: Boolean(data.modes.browser),
              uia: Boolean(data.modes.uia),
              vision: data.modes.vision !== false,
              websocket: Boolean(data.modes.websocket),
            }
          : undefined,
      supportsRecording: Boolean(data.supportsRecording),
      recordingBackend: typeof data.recordingBackend === 'string' ? data.recordingBackend : undefined,
      dpiAware: Boolean(data.dpiAware),
      globalEsc: Boolean(data.globalEsc),
      persistentToken:
        typeof data.persistentToken === 'boolean'
          ? data.persistentToken
          : data.tokenMode === 'persistent',
      version: typeof data.version === 'string' ? data.version : undefined,
      halted: Boolean(data.halted),
      haltReason: typeof data.haltReason === 'string' ? data.haltReason : undefined,
      platform: typeof data.platform === 'string' ? data.platform : undefined,
      screenWidth: typeof data.screenWidth === 'number' ? data.screenWidth : undefined,
      screenHeight: typeof data.screenHeight === 'number' ? data.screenHeight : undefined,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Timed out reaching the Desktop Hands bridge. Make sure it is running on your computer.');
    }
    if (err instanceof TypeError) {
      throw new Error(
        'Could not reach the local bridge. Start start-hands.bat / start-hands.command first (or use Chrome/Edge if your browser blocks localhost from HTTPS).'
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export interface CaptureOptions {
  maxWidth?: number;
  quality?: number;
  active?: boolean;
}

export async function captureBridgeScreen(
  bridgeUrl: string,
  token: string,
  options?: CaptureOptions
): Promise<DesktopHandsFrame> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Connect the Desktop Hands bridge with your pairing token first.');
  }
  const params = new URLSearchParams();
  if (options?.maxWidth) params.set('w', String(Math.round(options.maxWidth)));
  if (options?.quality) params.set('q', String(Math.round(options.quality)));
  if (options?.active) params.set('active', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${safeUrl}/api/screen${qs}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token.trim()}` },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Screen capture failed (${res.status}).`);
    }
    const mimeType = typeof data.mimeType === 'string' ? data.mimeType : 'image/jpeg';
    const base64 = String(data.imageBase64 || '');
    if (!base64) {
      throw new Error('Bridge returned an empty screenshot.');
    }
    return {
      dataUrl: `data:${mimeType};base64,${base64}`,
      base64,
      mimeType,
      width: Number(data.imageWidth) || Number(data.screenWidth) || 1280,
      height: Number(data.imageHeight) || Number(data.screenHeight) || 720,
      screenWidth: Number(data.screenWidth) || 1280,
      screenHeight: Number(data.screenHeight) || 720,
      source: 'bridge',
      capturedAt: Date.now(),
      halted: Boolean(data.halted),
      haltReason: typeof data.haltReason === 'string' ? data.haltReason : undefined,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export function computeFrameFingerprint(base64: string): string {
  const len = base64.length;
  if (len === 0) return '0';
  const samples = 32;
  const step = Math.max(1, Math.floor(len / samples));
  let out = `${len}:`;
  for (let i = 0; i < samples; i += 1) {
    const idx = Math.min(len - 4, i * step);
    if (idx < 0) break;
    out += base64.slice(idx, idx + 4);
  }
  return out;
}

function serializeBridgeAction(action: DesktopHandsAction) {
  return {
    action: action.action,
    x: action.x,
    y: action.y,
    toX: action.toX,
    toY: action.toY,
    text: action.text,
    pressEnter: action.pressEnter,
    key: action.key,
    keys: action.keys,
    deltaX: action.deltaX,
    deltaY: action.deltaY,
    dx: action.deltaX,
    dy: action.deltaY,
    waitMs: action.waitMs,
  };
}

export interface BridgeActionResult {
  ok: boolean;
  summary?: string;
  error?: string;
  halted?: boolean;
  failsafe?: boolean;
}

export async function executeBridgeAction(
  bridgeUrl: string,
  token: string,
  action: DesktopHandsAction
): Promise<BridgeActionResult> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Desktop Hands bridge is not connected.');
  }
  const res = await fetch(`${safeUrl}/api/action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    },
    body: JSON.stringify(serializeBridgeAction(action)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      error: data.error || `Action failed (${res.status}).`,
      halted: Boolean(data.halted),
      failsafe: Boolean(data.failsafe),
    };
  }
  return {
    ok: Boolean(data.ok),
    summary: typeof data.summary === 'string' ? data.summary : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
    halted: Boolean(data.halted),
    failsafe: Boolean(data.failsafe),
  };
}

export interface BridgeBatchResult {
  ok: boolean;
  results: BridgeActionResult[];
  error?: string;
  halted?: boolean;
  failsafe?: boolean;
  unsupported?: boolean;
}

export async function executeBridgeActionsBatch(
  bridgeUrl: string,
  token: string,
  actions: DesktopHandsAction[]
): Promise<BridgeBatchResult> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Desktop Hands bridge is not connected.');
  }
  const res = await fetch(`${safeUrl}/api/actions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    },
    body: JSON.stringify({ actions: actions.map(serializeBridgeAction) }),
  });
  if (res.status === 404) {
    return { ok: false, results: [], unsupported: true };
  }
  const data = await res.json().catch(() => ({}));
  const results: BridgeActionResult[] = Array.isArray(data.results)
    ? data.results.map((r: Record<string, unknown>) => ({
        ok: Boolean(r?.ok),
        summary: typeof r?.summary === 'string' ? r.summary : undefined,
        error: typeof r?.error === 'string' ? r.error : undefined,
        halted: Boolean(r?.halted),
        failsafe: Boolean(r?.failsafe),
      }))
    : [];
  if (!res.ok) {
    return {
      ok: false,
      results,
      error: data.error || `Batch failed (${res.status}).`,
      halted: Boolean(data.halted),
      failsafe: Boolean(data.failsafe),
    };
  }
  return {
    ok: Boolean(data.ok),
    results,
    error: typeof data.error === 'string' ? data.error : undefined,
  };
}

export async function stopBridge(
  bridgeUrl: string,
  token: string
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    return { ok: false, error: 'Bridge URL or pairing token missing.' };
  }
  try {
    const res = await fetch(`${safeUrl}/api/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.trim()}` },
    });
    return { ok: res.ok, status: res.status, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach Desktop Hands bridge.',
    };
  }
}

export async function resumeBridge(bridgeUrl: string, token: string): Promise<void> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) return;
  await fetch(`${safeUrl}/api/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token.trim()}` },
  });
}

export interface BridgeRecordingStatus {
  ok: boolean;
  recording: boolean;
  stoppedByEsc: boolean;
  eventCount: number;
  elapsedMs: number;
  checkpointCount: number;
  recentEvents: Array<{ action: string; preview: string; delayMs?: number }>;
  backend?: string;
}

export interface BridgeRecordingStopResult {
  ok: boolean;
  recording: boolean;
  stoppedByEsc: boolean;
  events: RecordedRawEvent[];
  checkpoints: RecordedCheckpoint[];
  screenWidth: number;
  screenHeight: number;
  durationMs: number;
}

export async function startBridgeRecording(
  bridgeUrl: string,
  token: string,
  options?: { captureCheckpoints?: boolean; maxCheckpoints?: number }
): Promise<{ ok: boolean; backend?: string }> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Connect the Desktop Hands bridge first.');
  }
  const res = await fetch(`${safeUrl}/api/record/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    },
    body: JSON.stringify({
      captureCheckpoints: options?.captureCheckpoints !== false,
      maxCheckpoints: options?.maxCheckpoints ?? 8,
    }),
  });
  if (res.status === 404) {
    throw new Error(`Update jarvis_hands_bridge.py to v${REQUIRED_BRIDGE_VERSION} to record tasks.`);
  }
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; backend?: string; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Could not start recording (${res.status}).`);
  }
  return { ok: true, backend: data.backend };
}

export async function getBridgeRecordingStatus(
  bridgeUrl: string,
  token: string
): Promise<BridgeRecordingStatus> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Desktop Hands bridge is not connected.');
  }
  const res = await fetch(`${safeUrl}/api/record/status`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token.trim()}` },
  });
  const data = (await res.json().catch(() => ({}))) as Partial<BridgeRecordingStatus> & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Could not read recording status (${res.status}).`);
  }
  return {
    ok: Boolean(data.ok),
    recording: Boolean(data.recording),
    stoppedByEsc: Boolean(data.stoppedByEsc),
    eventCount: Number(data.eventCount) || 0,
    elapsedMs: Number(data.elapsedMs) || 0,
    checkpointCount: Number(data.checkpointCount) || 0,
    recentEvents: Array.isArray(data.recentEvents) ? data.recentEvents : [],
    backend: typeof data.backend === 'string' ? data.backend : undefined,
  };
}

export async function stopBridgeRecording(
  bridgeUrl: string,
  token: string,
  options?: { trimLastClick?: boolean }
): Promise<BridgeRecordingStopResult> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Desktop Hands bridge is not connected.');
  }
  const res = await fetch(`${safeUrl}/api/record/stop`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    },
    body: JSON.stringify({
      trimLastClick: options?.trimLastClick === true,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<BridgeRecordingStopResult> & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Could not stop recording (${res.status}).`);
  }
  return {
    ok: Boolean(data.ok),
    recording: false,
    stoppedByEsc: Boolean(data.stoppedByEsc),
    events: Array.isArray(data.events) ? data.events : [],
    checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints : [],
    screenWidth: Number(data.screenWidth) || 1920,
    screenHeight: Number(data.screenHeight) || 1080,
    durationMs: Number(data.durationMs) || 0,
  };
}

export async function rotateBridgeToken(
  bridgeUrl: string,
  token: string
): Promise<{ token: string; persistentToken: boolean }> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Desktop Hands bridge is not connected.');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${safeUrl}/api/token/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.trim()}` },
      signal: controller.signal,
    });
    if (res.status === 404) {
      throw new Error(`Update your bridge script to v${REQUIRED_BRIDGE_VERSION} to rotate pairing tokens.`);
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      token?: string;
      persistentToken?: boolean;
      error?: string;
    };
    if (!res.ok || !data.ok || typeof data.token !== 'string' || !data.token.trim()) {
      throw new Error(data.error || `Could not rotate pairing token (${res.status}).`);
    }
    return {
      token: data.token.trim(),
      persistentToken: Boolean(data.persistentToken),
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Timed out while rotating the pairing token.');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

const LEGACY_SAVED_BRIDGE_STORAGE_KEY = 'jarvis_hands_saved_bridge_v1';
const SAVED_BRIDGE_URL_KEY = 'jarvis_hands_saved_bridge_url_v2';

export interface SavedBridgeConfig {
  url: string;
  token: string;
}

export function readSavedBridgeConfig(): SavedBridgeConfig | null {
  try {
    // Always purge any legacy plaintext pairing token stored in localStorage.
    if (window.localStorage.getItem(LEGACY_SAVED_BRIDGE_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(LEGACY_SAVED_BRIDGE_STORAGE_KEY);
    }
    const rawUrl = window.localStorage.getItem(SAVED_BRIDGE_URL_KEY);
    if (!rawUrl) return null;
    const validUrl = validateBridgeUrl(rawUrl);
    if (!validUrl) return null;
    // Pairing token is intentionally kept in JS memory only (never persisted to localStorage).
    return { url: validUrl, token: '' };
  } catch {
    return null;
  }
}

export function writeSavedBridgeConfig(url: string, _token?: string): void {
  const validUrl = validateBridgeUrl(url);
  if (!validUrl) return;
  try {
    // Never store plaintext pairing tokens in localStorage; remember only the local bridge URL.
    window.localStorage.removeItem(LEGACY_SAVED_BRIDGE_STORAGE_KEY);
    window.localStorage.setItem(SAVED_BRIDGE_URL_KEY, validUrl);
  } catch {
    // ignore storage errors
  }
}

export function clearSavedBridgeConfig(): void {
  try {
    window.localStorage.removeItem(LEGACY_SAVED_BRIDGE_STORAGE_KEY);
    window.localStorage.removeItem(SAVED_BRIDGE_URL_KEY);
  } catch {
    // ignore storage errors
  }
}

export function captureVideoFrame(
  stream: MediaStream,
  options?: CaptureOptions
): Promise<DesktopHandsFrame> {
  return new Promise((resolve, reject) => {
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      reject(new Error('Screen share has ended. Click Share Screen to reconnect.'));
      return;
    }

    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      video.pause();
      video.srcObject = null;
    };

    const grab = () => {
      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      const maxW = options?.maxWidth ?? 1024;
      const jpegQ = options?.quality ? Math.max(0.4, Math.min(0.9, options.quality / 100)) : 0.68;
      const scale = vw > maxW ? maxW / vw : 1;
      const cw = Math.max(1, Math.round(vw * scale));
      const ch = Math.max(1, Math.round(vh * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        cleanup();
        reject(new Error('Could not initialize canvas for screenshot capture.'));
        return;
      }
      ctx.drawImage(video, 0, 0, cw, ch);
      const dataUrl = canvas.toDataURL('image/jpeg', jpegQ);
      const base64 = dataUrl.split(',')[1] || '';
      cleanup();
      if (!base64) {
        reject(new Error('Failed to encode screen capture.'));
        return;
      }
      resolve({
        dataUrl,
        base64,
        mimeType: 'image/jpeg',
        width: cw,
        height: ch,
        screenWidth: vw,
        screenHeight: vh,
        source: 'display',
        capturedAt: Date.now(),
      });
    };

    video.onloadedmetadata = () => {
      void video
        .play()
        .then(() => {
          window.requestAnimationFrame(() => grab());
        })
        .catch(() => {
          cleanup();
          reject(new Error('Could not read a frame from the shared screen.'));
        });
    };
    video.onerror = () => {
      cleanup();
      reject(new Error('Error reading shared screen video stream.'));
    };
  });
}

export function compressImageFile(file: File): Promise<DesktopHandsFrame> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('Please upload or paste a PNG, JPEG, or WebP screenshot.'));
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const vw = img.naturalWidth || 1280;
      const vh = img.naturalHeight || 720;
      const maxW = 1280;
      const scale = vw > maxW ? maxW / vw : 1;
      const cw = Math.max(1, Math.round(vw * scale));
      const ch = Math.max(1, Math.round(vh * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      URL.revokeObjectURL(objectUrl);
      if (!ctx) {
        reject(new Error('Could not initialize image canvas.'));
        return;
      }
      ctx.drawImage(img, 0, 0, cw, ch);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      const base64 = dataUrl.split(',')[1] || '';
      resolve({
        dataUrl,
        base64,
        mimeType: 'image/jpeg',
        width: cw,
        height: ch,
        screenWidth: vw,
        screenHeight: vh,
        source: 'upload',
        capturedAt: Date.now(),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode the selected image.'));
    };
    img.src = objectUrl;
  });
}

export function sanitizePlannedAction(raw: unknown): DesktopHandsAction {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawAction = String(obj.action || 'wait').trim().toLowerCase();
  const action: DesktopHandsActionType = ACTION_ALIASES[rawAction] ?? 'wait';
  const clampNorm = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(0, Math.min(1000, Math.round(v)))
      : undefined;
  const rawDx = obj.deltaX ?? obj.dx;
  const rawDy = obj.deltaY ?? obj.dy;
  const rawWait = obj.waitMs ?? obj.ms;

  return {
    action,
    x: clampNorm(obj.x),
    y: clampNorm(obj.y),
    toX: clampNorm(obj.toX),
    toY: clampNorm(obj.toY),
    targetLabel: typeof obj.targetLabel === 'string' ? obj.targetLabel.slice(0, 120) : '',
    text: typeof obj.text === 'string' ? obj.text.slice(0, 1000) : undefined,
    pressEnter: Boolean(obj.pressEnter),
    key: typeof obj.key === 'string' ? obj.key.slice(0, 24) : undefined,
    keys: Array.isArray(obj.keys)
      ? obj.keys.map((k) => String(k).slice(0, 24)).slice(0, 4)
      : undefined,
    deltaX:
      typeof rawDx === 'number' && Number.isFinite(rawDx)
        ? Math.max(-2000, Math.min(2000, Math.round(rawDx)))
        : undefined,
    deltaY:
      typeof rawDy === 'number' && Number.isFinite(rawDy)
        ? Math.max(-2000, Math.min(2000, Math.round(rawDy)))
        : undefined,
    waitMs:
      typeof rawWait === 'number' && Number.isFinite(rawWait)
        ? Math.max(50, Math.min(5000, Math.round(rawWait)))
        : undefined,
    reason: typeof obj.reason === 'string' ? obj.reason.slice(0, 320) : '',
    verifiedOnScreen:
      typeof obj.verifiedOnScreen === 'string' ? obj.verifiedOnScreen.slice(0, 220) : undefined,
    spokenLine: typeof obj.spokenLine === 'string' ? obj.spokenLine.slice(0, 260) : '',
    requiresConfirmation: Boolean(obj.requiresConfirmation),
    safetyReason: typeof obj.safetyReason === 'string' ? obj.safetyReason.slice(0, 200) : undefined,
  };
}

export function sanitizePlannedActions(data: Record<string, unknown>): DesktopHandsAction[] {
  if (Array.isArray(data.actions) && data.actions.length > 0) {
    return data.actions.slice(0, 5).map((item) => sanitizePlannedAction(item));
  }
  return [sanitizePlannedAction(data.plan ?? data)];
}

export function formatActionLabel(a: DesktopHandsAction): string {
  const target = a.targetLabel ? `"${a.targetLabel}"` : '';
  switch (a.action) {
    case 'click':
      return target ? `Click ${target}` : 'Click target';
    case 'double_click':
      return target ? `Double-click ${target}` : 'Double-click target';
    case 'right_click':
      return target ? `Right-click ${target}` : 'Right-click target';
    case 'move':
      return target ? `Move cursor to ${target}` : 'Move cursor';
    case 'drag':
      return target ? `Drag ${target}` : 'Drag selection';
    case 'type_text': {
      const preview = (a.text || '').replace(/\s+/g, ' ').trim();
      if (!preview) {
        return target ? `Enter ${target} manually` : 'Enter text manually';
      }
      const clipped = preview.length > 36 ? `${preview.slice(0, 36)}…` : preview;
      return `Type "${clipped}"${a.pressEnter ? ' + Enter' : ''}`;
    }
    case 'press_key':
      return `Press ${a.key || 'key'}`;
    case 'hotkey':
      return `Shortcut ${(a.keys || []).join(' + ') || 'keys'}`;
    case 'scroll': {
      const dx = a.deltaX ?? 0;
      const dy = a.deltaY ?? (dx !== 0 ? 0 : -500);
      const dirs: string[] = [];
      if (dy !== 0) dirs.push(dy > 0 ? 'up' : 'down');
      if (dx !== 0) dirs.push(dx > 0 ? 'right' : 'left');
      return dirs.length > 0 ? `Scroll ${dirs.join(' & ')}` : 'Scroll';
    }
    case 'wait':
      return `Wait ${((a.waitMs ?? 400) / 1000).toFixed(1)}s`;
    case 'done':
      return 'Task complete';
  }
}

export function formatPlatformLabel(platform?: string): string {
  if (!platform) return 'Local computer';
  if (platform.startsWith('win')) return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform.startsWith('linux')) return 'Linux';
  return platform;
}

export function hasCoordinates(a: DesktopHandsAction): boolean {
  return (
    typeof a.x === 'number' &&
    typeof a.y === 'number' &&
    ['click', 'double_click', 'right_click', 'move', 'drag', 'type_text', 'scroll'].includes(
      a.action
    )
  );
}

export function formatModeLabel(mode?: HybridExecutionMode): string {
  switch (mode) {
    case 'system':
      return 'M1 System';
    case 'browser':
      return 'M2 Browser';
    case 'uia':
      return 'M2 UI';
    case 'vision':
      return 'M3 Vision';
    default:
      return '';
  }
}

export function formatHybridStepLabel(step: HybridPlanStep): string {
  if (step.targetLabel && step.targetLabel.trim()) {
    return step.targetLabel.trim();
  }
  switch (step.action) {
    case 'open_application':
      return `Open ${step.app || 'app'}`;
    case 'open_url':
      return `Open ${step.url || 'website'}`;
    case 'open_url_or_search':
      return step.url && !step.query
        ? `Open ${step.url}`
        : `Search "${step.query || step.text || step.url || ''}"`;
    case 'type_text':
      return `Type "${(step.text || '').slice(0, 40)}"`;
    case 'write_text':
      return `Write "${(step.text || '').slice(0, 40)}"`;
    case 'paste_block':
      return `Paste block (${(step.text || '').length} chars)`;
    case 'list_files':
      return `List files in ${step.path || 'Desktop'}`;
    case 'create_folder':
      return `Create folder ${step.path || ''}`.trim();
    case 'find_window':
      return `Find window ${step.windowTitle || ''}`.trim();
    case 'browser_open_url':
      return `Open ${step.url || 'webpage'}`;
    case 'browser_search':
      return `Search "${step.query || step.text || ''}"`;
    case 'browser_click':
      return `Click "${step.selector || step.targetLabel || 'element'}"`;
    case 'browser_fill':
      return `Fill "${step.selector || step.targetLabel || 'field'}"`;
    case 'browser_extract':
      return `Read page content`;
    case 'ui_click':
      return `Click UI control "${step.controlName || ''}"`;
    case 'ui_type':
      return `Type into "${step.controlName || ''}"`;
    case 'ui_focus':
      return `Focus "${step.windowTitle || 'window'}"`;
    default:
      return step.action.replace(/_/g, ' ');
  }
}

export function isExecutableLocalVisionStep(step: HybridPlanStep): boolean {
  if (step.mode !== 'vision') return true;
  if (step.action === 'scroll') {
    return typeof step.deltaY === 'number' || typeof step.deltaX === 'number';
  }
  if (step.action === 'drag') {
    return (
      typeof step.x === 'number' &&
      typeof step.y === 'number' &&
      typeof step.toX === 'number' &&
      typeof step.toY === 'number'
    );
  }
  if (['click', 'double_click', 'right_click', 'move'].includes(step.action)) {
    return typeof step.x === 'number' && typeof step.y === 'number';
  }
  return false;
}

export function hybridStepToAction(step: HybridPlanStep): DesktopHandsAction {
  const mappedAction: DesktopHandsActionType =
    step.action === 'type_text' || step.action === 'write_text' || step.action === 'paste_block'
      ? 'type_text'
      : step.action === 'click' ||
          step.action === 'double_click' ||
          step.action === 'right_click' ||
          step.action === 'drag' ||
          step.action === 'press_key' ||
          step.action === 'hotkey' ||
          step.action === 'wait' ||
          step.action === 'scroll'
        ? step.action
        : 'move';
  return {
    action: mappedAction,
    x: step.x,
    y: step.y,
    toX: step.toX,
    toY: step.toY,
    targetLabel: formatHybridStepLabel(step),
    text: step.text,
    pressEnter: step.pressEnter,
    key: step.key,
    keys: step.keys,
    deltaX: step.deltaX,
    deltaY: step.deltaY,
    waitMs: step.waitMs,
    reason: step.reason || `${formatModeLabel(step.mode)} direct step`,
    spokenLine: '',
    requiresConfirmation: Boolean(step.requiresConfirmation),
    safetyReason: step.safetyReason,
  };
}

export class SkillParameterError extends Error {
  public readonly code: string;
  public readonly missingParameters: string[];
  public readonly invalidParameters: Array<{ name: string; reason: string }>;
  public readonly matchedSkillId?: string;
  public readonly matchedSkillName?: string;
  public readonly status: number;

  constructor(
    message: string,
    opts: {
      code: string;
      status: number;
      missingParameters?: string[];
      invalidParameters?: Array<{ name: string; reason: string }>;
      matchedSkillId?: string;
      matchedSkillName?: string;
    }
  ) {
    super(message);
    this.name = 'SkillParameterError';
    this.code = opts.code;
    this.status = opts.status;
    this.missingParameters = opts.missingParameters ?? [];
    this.invalidParameters = opts.invalidParameters ?? [];
    this.matchedSkillId = opts.matchedSkillId;
    this.matchedSkillName = opts.matchedSkillName;
  }
}

export interface SuggestedSkillParameter {
  name: string;
  stepIndex: number;
  field: 'url' | 'query' | 'path' | 'text' | 'app';
  currentValue: string;
  type: 'text' | 'query' | 'url' | 'path' | 'app' | 'filename';
}

export async function suggestSkillParams(
  steps: HybridPlanStep[]
): Promise<SuggestedSkillParameter[]> {
  const res = await fetch('/api/jarvis/hands/skills/suggest-params', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ steps }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    suggestions?: SuggestedSkillParameter[];
  };
  if (!res.ok || !Array.isArray(data.suggestions)) return [];
  return data.suggestions;
}

export async function getBrowserCdpStatus(): Promise<import('../types/jarvis').BrowserCdpStatus | null> {
  const res = await fetch('/api/jarvis/hands/browser/status').catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    status?: import('../types/jarvis').BrowserCdpStatus;
  };
  return data.status ?? null;
}

export async function getBrowserLaunchGuide(
  port = 9222
): Promise<import('../types/jarvis').BrowserLaunchSetupGuide | null> {
  const res = await fetch(`/api/jarvis/hands/browser/setup-guide?port=${encodeURIComponent(String(port))}`).catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    guide?: import('../types/jarvis').BrowserLaunchSetupGuide;
  };
  return data.guide ?? null;
}

export async function connectBrowserCdp(params: {
  endpoint: string;
  userAuthorized: boolean;
}): Promise<{ ok: boolean; status?: import('../types/jarvis').BrowserCdpStatus; error?: string }> {
  const res = await fetch('/api/jarvis/hands/browser/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: import('../types/jarvis').BrowserCdpStatus;
    error?: string;
  };
  return { ok: Boolean(res.ok && data.ok), status: data.status, error: data.error };
}

export async function disconnectBrowserCdp(): Promise<import('../types/jarvis').BrowserCdpStatus | null> {
  const res = await fetch('/api/jarvis/hands/browser/disconnect', { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    status?: import('../types/jarvis').BrowserCdpStatus;
  };
  return data.status ?? null;
}

export async function reconnectBrowserCdp(): Promise<{
  ok: boolean;
  status?: import('../types/jarvis').BrowserCdpStatus;
  error?: string;
}> {
  const res = await fetch('/api/jarvis/hands/browser/reconnect', { method: 'POST' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: import('../types/jarvis').BrowserCdpStatus;
    error?: string;
  };
  return { ok: Boolean(res.ok && data.ok), status: data.status, error: data.error };
}

export async function switchBrowserTab(tabId: string): Promise<{
  ok: boolean;
  status?: import('../types/jarvis').BrowserCdpStatus;
  error?: string;
}> {
  const res = await fetch('/api/jarvis/hands/browser/tabs/switch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tabId }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: import('../types/jarvis').BrowserCdpStatus;
    error?: string;
  };
  return { ok: Boolean(res.ok && data.ok), status: data.status, error: data.error };
}

export async function closeBrowserTab(
  tabId: string,
  userAuthorized: boolean
): Promise<{
  ok: boolean;
  status?: import('../types/jarvis').BrowserCdpStatus;
  error?: string;
}> {
  const res = await fetch('/api/jarvis/hands/browser/tabs/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tabId, userAuthorized }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: import('../types/jarvis').BrowserCdpStatus;
    error?: string;
  };
  return { ok: Boolean(res.ok && data.ok), status: data.status, error: data.error };
}

export async function openBrowserTab(
  url: string,
  userAuthorized: boolean
): Promise<{
  ok: boolean;
  summary?: string;
  code?: string;
  error?: string;
  data?: Record<string, unknown>;
  status?: import('../types/jarvis').BrowserCdpStatus;
}> {
  const res = await fetch('/api/jarvis/hands/browser/tabs/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, userAuthorized }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    summary?: string;
    code?: string;
    error?: string;
    data?: Record<string, unknown>;
    status?: import('../types/jarvis').BrowserCdpStatus;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    summary: data.summary,
    code: data.code,
    error: data.error,
    data: data.data,
    status: data.status,
  };
}

export async function executeBrowserAction(step: Record<string, unknown>): Promise<{
  ok: boolean;
  action?: string;
  summary?: string;
  code?: string;
  error?: string;
  data?: Record<string, unknown>;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  status?: import('../types/jarvis').BrowserCdpStatus;
}> {
  const res = await fetch('/api/jarvis/hands/browser/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ step }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    action?: string;
    summary?: string;
    code?: string;
    error?: string;
    data?: Record<string, unknown>;
    requiresConfirmation?: boolean;
    safetyReason?: string;
    status?: import('../types/jarvis').BrowserCdpStatus;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    action: data.action,
    summary: data.summary,
    code: data.code,
    error: data.error,
    data: data.data,
    requiresConfirmation: data.requiresConfirmation,
    safetyReason: data.safetyReason,
    status: data.status,
  };
}

export async function executeBrowserBatch(params: {
  steps: Array<Record<string, unknown>>;
  taskName?: string;
  completedStepIds?: string[];
}): Promise<import('../types/jarvis').BrowserBatchResult> {
  const res = await fetch('/api/jarvis/hands/browser/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as import('../types/jarvis').BrowserBatchResult;
  return data;
}

export async function cancelBrowserBatch(taskId: string): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch('/api/jarvis/hands/browser/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
  return { ok: Boolean(res.ok && data.ok), message: data.message };
}

export async function getPerceptionStatus(): Promise<import('../types/jarvis').PerceptionStatusSnapshot | null> {
  const res = await fetch('/api/jarvis/hands/perception/status').catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    status?: import('../types/jarvis').PerceptionStatusSnapshot;
  };
  return data.status ?? null;
}

export async function resumePerceptionTask(taskId: string): Promise<{
  ok: boolean;
  error?: string;
  status?: import('../types/jarvis').PerceptionStatusSnapshot;
}> {
  const res = await fetch('/api/jarvis/hands/perception/resume', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    message?: string;
    status?: import('../types/jarvis').PerceptionStatusSnapshot;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    error: data.error || data.message,
    status: data.status,
  };
}

export async function requestHybridPlan(params: {
  goal: string;
  platform?: string;
  bridgeCapabilities?: Partial<HybridBridgeCapabilities>;
  currentWindowTitle?: string;
  currentUrl?: string;
  completedStepIds?: string[];
  maxSteps?: number;
  variables?: Record<string, string>;
  skillId?: string;
  skipSkillMatch?: boolean;
  speed?: 'turbo' | 'fast' | 'precise';
  voicePrefs?: { assistantName?: string; language?: string };
  signal?: AbortSignal;
}): Promise<HybridBatchPlan> {
  const res = await fetch('/api/jarvis/hands/hybrid-plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      goal: params.goal,
      platform: params.platform,
      bridgeCapabilities: params.bridgeCapabilities,
      currentWindowTitle: params.currentWindowTitle,
      currentUrl: params.currentUrl,
      completedStepIds: params.completedStepIds,
      maxSteps: params.maxSteps,
      variables: params.variables,
      skillId: params.skillId,
      skipSkillMatch: params.skipSkillMatch,
      speed: params.speed,
      voicePrefs: params.voicePrefs,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<HybridBatchPlan> & {
    code?: string;
    error?: string;
  };
  if (!res.ok) {
    if (
      (res.status === 400 || res.status === 409) &&
      typeof data.code === 'string' &&
      [
        'MISSING_PARAMETERS',
        'INVALID_PARAMETERS',
        'PROVIDER_INCOMPATIBLE',
        'INVALID_STEP',
        'INVALID_PRECONDITION',
      ].includes(data.code)
    ) {
      throw new SkillParameterError(
        data.error || 'Saved skill requires valid parameters before running.',
        {
          code: data.code,
          status: res.status,
          missingParameters: Array.isArray(data.missingParameters) ? data.missingParameters : [],
          invalidParameters: Array.isArray(data.invalidParameters) ? data.invalidParameters : [],
          matchedSkillId: data.matchedSkillId,
          matchedSkillName: data.matchedSkillName,
        }
      );
    }
    throw new Error(data.error || `Hybrid planner failed (${res.status}).`);
  }
  return {
    strategy:
      data.strategy === 'direct' ||
      data.strategy === 'ui' ||
      data.strategy === 'hybrid' ||
      data.strategy === 'vision'
        ? data.strategy
        : 'vision',
    summary: typeof data.summary === 'string' ? data.summary : '',
    spokenLine: typeof data.spokenLine === 'string' ? data.spokenLine : 'On it.',
    steps: Array.isArray(data.steps) ? data.steps : [],
    originalStepCount:
      typeof data.originalStepCount === 'number' ? data.originalStepCount : undefined,
    compressedStepCount:
      typeof data.compressedStepCount === 'number' ? data.compressedStepCount : undefined,
    planSource: data.planSource,
    routeType: data.routeType,
    extractedVariables: data.extractedVariables,
    cacheKey: data.cacheKey,
    coordinateDependent: Boolean(data.coordinateDependent),
    requiresConfirmation: Boolean(data.requiresConfirmation),
    aiCalls: typeof data.aiCalls === 'number' ? data.aiCalls : undefined,
    fallbackUsed: Boolean(data.fallbackUsed),
    matchedSkillId: data.matchedSkillId,
    matchedSkillName: data.matchedSkillName,
    needsClarification: Boolean(data.needsClarification),
    ambiguousSkills: Array.isArray(data.ambiguousSkills) ? data.ambiguousSkills : undefined,
    provider: data.provider,
    model: data.model,
    telemetry: data.telemetry,
  };
}

export async function listCompiledSkills(
  query?: string
): Promise<{ skills: CompiledSkill[]; storageMode?: string }> {
  const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
  const res = await fetch(`/api/jarvis/hands/skills${qs}`);
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    storageMode?: string;
    skills?: CompiledSkill[];
  };
  if (!res.ok || !Array.isArray(data.skills)) return { skills: [] };
  return { skills: data.skills, storageMode: data.storageMode };
}

export class SkillConflictError extends Error {
  public readonly existingSkill?: {
    id: string;
    name: string;
    version: number;
    source?: string;
    runCount?: number;
  };
  constructor(
    message: string,
    existingSkill?: { id: string; name: string; version: number; source?: string; runCount?: number }
  ) {
    super(message);
    this.name = 'SkillConflictError';
    this.existingSkill = existingSkill;
  }
}

export async function saveCompiledSkill(payload: {
  name: string;
  triggers: string[];
  aliases?: string[];
  description?: string;
  variables?: SkillVariableDef[];
  strategy: 'direct' | 'ui' | 'hybrid' | 'vision';
  steps: HybridPlanStep[];
  source?: 'ai_compiled' | 'recorded' | 'manual' | 'fast_path' | 'migrated_workflow';
  overwrite?: boolean;
  verifiedExecution?: boolean;
  userApproved?: boolean;
}): Promise<CompiledSkill> {
  const res = await fetch('/api/jarvis/hands/skills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    code?: string;
    skill?: CompiledSkill;
    existingSkill?: { id: string; name: string; version: number; source?: string; runCount?: number };
    error?: string;
  };
  if (res.status === 409 && data.code === 'SKILL_EXISTS') {
    throw new SkillConflictError(
      data.error || `A skill with this name already exists.`,
      data.existingSkill
    );
  }
  if (!res.ok || !data.skill) {
    throw new Error(data.error || 'Could not save compiled skill.');
  }
  return data.skill;
}

export interface SaveSkillFromRecordingResult {
  skill: CompiledSkill;
  compileMs: number;
  originalStepCount: number;
  warnings: string[];
  sensitiveStepIndexes: number[];
  aiCalls: number;
}

export async function saveSkillFromRecording(payload: {
  name: string;
  description?: string;
  triggers: string[];
  aliases?: string[];
  variables?: SkillVariableDef[];
  steps: Array<Record<string, unknown>>;
  screenWidth: number;
  screenHeight: number;
  overwrite?: boolean;
}): Promise<SaveSkillFromRecordingResult> {
  const res = await fetch('/api/jarvis/hands/skills/from-recording', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    code?: string;
    skill?: CompiledSkill;
    compileMs?: number;
    originalStepCount?: number;
    warnings?: string[];
    sensitiveStepIndexes?: number[];
    aiCalls?: number;
    existingSkill?: { id: string; name: string; version: number; source?: string; runCount?: number };
    error?: string;
  };
  if (res.status === 409 && data.code === 'SKILL_EXISTS') {
    throw new SkillConflictError(
      data.error || `A skill with this name already exists.`,
      data.existingSkill
    );
  }
  if (!res.ok || !data.skill) {
    throw new Error(data.error || 'Could not save recorded demonstration as a skill.');
  }
  return {
    skill: data.skill,
    compileMs: data.compileMs ?? 0,
    originalStepCount: data.originalStepCount ?? data.skill.steps.length,
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    sensitiveStepIndexes: Array.isArray(data.sensitiveStepIndexes) ? data.sensitiveStepIndexes : [],
    aiCalls: data.aiCalls ?? 0,
  };
}

export async function updateCompiledSkill(
  id: string,
  payload: {
    name?: string;
    description?: string;
    triggers?: string[];
    aliases?: string[];
    variables?: SkillVariableDef[];
    strategy?: 'direct' | 'ui' | 'hybrid' | 'vision';
    steps?: HybridPlanStep[];
  }
): Promise<CompiledSkill> {
  const res = await fetch(`/api/jarvis/hands/skills/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    skill?: CompiledSkill;
    error?: string;
  };
  if (!res.ok || !data.skill) {
    throw new Error(data.error || 'Could not update skill.');
  }
  return data.skill;
}

export async function deleteCompiledSkill(id: string): Promise<void> {
  const res = await fetch(`/api/jarvis/hands/skills/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error('Could not delete compiled skill.');
  }
}

export async function recordSkillRun(
  skillId: string,
  payload: {
    goal?: string;
    planSource?: 'skill' | 'fast_path' | 'compiled_ai' | 'workflow';
    status: 'completed' | 'failed' | 'stopped' | 'paused';
    aiCalls?: number;
    intentMs?: number;
    skillLookupMs?: number;
    aiPlanMs?: number;
    compileMs?: number;
    dispatchMs?: number;
    totalMs?: number;
    recoveryAttempts?: number;
    stepsCompleted?: number;
    stepsTotal?: number;
    variables?: Record<string, string>;
    errorMessage?: string;
  }
): Promise<void> {
  try {
    await fetch(`/api/jarvis/hands/skills/${encodeURIComponent(skillId)}/record-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-fatal telemetry write
  }
}

export async function fetchExecutionHistory(
  skillId?: string,
  limit: number = 30
): Promise<ExecutionHistoryEntry[]> {
  const url = skillId
    ? `/api/jarvis/hands/skills/${encodeURIComponent(skillId)}/history?limit=${limit}`
    : `/api/jarvis/hands/history?limit=${limit}`;
  const res = await fetch(url);
  const data = (await res.json().catch(() => ({}))) as { history?: ExecutionHistoryEntry[] };
  return res.ok && Array.isArray(data.history) ? data.history : [];
}

export async function migrateSavedWorkflowsToSkills(
  workflows: SavedWorkflow[]
): Promise<{
  migrated: string[];
  skipped: Array<{ id: string; name: string; reason: string }>;
  totalSkills: number;
}> {
  const res = await fetch('/api/jarvis/hands/skills/migrate-workflows', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflows }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    migrated?: string[];
    skipped?: Array<{ id: string; name: string; reason: string }>;
    totalSkills?: number;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error || 'Could not migrate legacy workflows.');
  return {
    migrated: data.migrated || [],
    skipped: data.skipped || [],
    totalSkills: data.totalSkills || 0,
  };
}

export async function requestStepRecovery(payload: {
  goal: string;
  failedStep: HybridPlanStep;
  error: string;
  diagnostics?: Record<string, unknown>;
  bridgeCapabilities?: Partial<HybridBridgeCapabilities>;
}): Promise<{ diagnosis: string; canRecover: boolean; steps: HybridPlanStep[]; aiCalls: number }> {
  const res = await fetch('/api/jarvis/hands/recover-step', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    diagnosis?: string;
    canRecover?: boolean;
    steps?: HybridPlanStep[];
    aiCalls?: number;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error || 'Step recovery request failed.');
  return {
    diagnosis: data.diagnosis || '',
    canRecover: Boolean(data.canRecover),
    steps: Array.isArray(data.steps) ? data.steps : [],
    aiCalls: typeof data.aiCalls === 'number' ? data.aiCalls : 1,
  };
}

export async function cancelBridgeQueue(
  bridgeUrl: string,
  token: string,
  reason = 'Cancelled by user.',
  runId?: string
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const validUrl = validateBridgeUrl(bridgeUrl);
  if (!validUrl || !token.trim()) {
    return { ok: false, error: 'Bridge URL or pairing token missing.' };
  }
  try {
    const res = await fetch(`${validUrl}/api/hybrid/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ reason, ...(runId ? { runId } : {}) }),
    });
    return { ok: res.ok, status: res.status, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach Desktop Hands bridge.',
    };
  }
}

export class HybridBridgeWsClient {
  private ws: WebSocket | null = null;
  private authed = false;
  private closedManually = false;
  private connSeq = 0;
  private activeToken = '';
  private activeUrl = '';
  private listeners = new Set<(ev: BridgeWsEvent) => void>();
  private connectPromise: Promise<boolean> | null = null;
  private onStateChange?: (connected: boolean) => void;

  constructor(onStateChange?: (connected: boolean) => void) {
    this.onStateChange = onStateChange;
  }

  public isConnected(): boolean {
    return this.authed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public onEvent(listener: (ev: BridgeWsEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public connect(bridgeUrl: string, token: string): Promise<boolean> {
    this.disconnect();
    const safeUrl = validateBridgeUrl(bridgeUrl);
    const cleanToken = normalizePairingToken(token);
    if (!safeUrl || !cleanToken) return Promise.resolve(false);
    const wsUrl = safeUrl.replace(/^http:\/\//i, 'ws://') + '/ws';
    this.closedManually = false;
    this.activeUrl = safeUrl;
    this.activeToken = cleanToken;
    const seq = ++this.connSeq;

    const promise = new Promise<boolean>((resolve) => {
      let settled = false;
      const isCurrent = () => seq === this.connSeq;
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true;
          if (isCurrent()) {
            this.connectPromise = null;
          }
          resolve(ok);
        }
      };

      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        done(false);
        return;
      }
      this.ws = socket;

      const timer = window.setTimeout(() => {
        if (!settled && isCurrent()) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          done(false);
        }
      }, 4500);

      socket.onopen = () => {
        if (!isCurrent()) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          window.clearTimeout(timer);
          done(false);
          return;
        }
        // Authenticate exclusively via first JSON frame — never in URL query params.
        try {
          socket.send(JSON.stringify({ type: 'auth', token: cleanToken }));
        } catch {
          window.clearTimeout(timer);
          done(false);
        }
      };

      socket.onmessage = (event) => {
        if (!isCurrent()) return;
        let parsed: BridgeWsEvent | null = null;
        try {
          parsed = JSON.parse(String(event.data)) as BridgeWsEvent;
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;

        if (parsed.type === 'auth_ok') {
          window.clearTimeout(timer);
          this.authed = true;
          this.onStateChange?.(true);
          done(true);
        } else if (parsed.type === 'auth_error') {
          window.clearTimeout(timer);
          this.authed = false;
          this.onStateChange?.(false);
          try {
            socket.close();
          } catch {
            // ignore
          }
          done(false);
          return;
        }

        for (const listener of this.listeners) {
          listener(parsed);
        }
      };

      socket.onerror = () => {
        window.clearTimeout(timer);
        if (!settled) {
          done(false);
        }
      };

      socket.onclose = () => {
        window.clearTimeout(timer);
        // Only clear shared state if this socket is still the active connection.
        if (isCurrent()) {
          this.authed = false;
          this.ws = null;
          this.onStateChange?.(false);
        }
        if (!settled) {
          done(false);
        }
      };
    });

    this.connectPromise = promise;
    return promise;
  }

  public async ensureConnected(bridgeUrl: string, token: string): Promise<boolean> {
    const safeUrl = validateBridgeUrl(bridgeUrl);
    const cleanToken = normalizePairingToken(token);
    if (!safeUrl || !cleanToken) return false;
    // Never reuse an existing socket if the bridge URL or pairing token changed.
    if (this.activeUrl === safeUrl && this.activeToken === cleanToken) {
      if (this.isConnected()) return true;
      if (this.connectPromise) return this.connectPromise;
      if (this.closedManually) return false;
    }
    return this.connect(safeUrl, cleanToken);
  }

  public send(payload: Record<string, unknown>): boolean {
    if (!this.isConnected() || !this.ws) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  public disconnect(): void {
    this.connSeq += 1;
    this.closedManually = true;
    this.authed = false;
    this.connectPromise = null;
    this.activeToken = '';
    this.activeUrl = '';
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.onStateChange?.(false);
  }
}

export async function executeHybridStepHttp(
  bridgeUrl: string,
  token: string,
  step: HybridPlanStep
): Promise<BridgeWsEvent> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl) {
    throw new Error('Invalid local bridge URL.');
  }
  const res = await fetch(`${safeUrl}/api/hybrid/step`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    },
    body: JSON.stringify(step),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 409 && data.requiresConfirmation) {
    return {
      type: 'batch_paused',
      mode: step.mode,
      action: step.action,
      reason: String(data.error || 'Safety approval required.'),
      safetyReason: String(data.safetyReason || 'Sensitive action.'),
      approvalToken: typeof data.approvalToken === 'string' ? data.approvalToken : undefined,
      approvalExpiresAt: typeof data.approvalExpiresAt === 'number' ? data.approvalExpiresAt : undefined,
      sensitiveWindow: Boolean(data.sensitiveWindow),
    };
  }
  return {
    type: 'step_result',
    mode: (data.mode as HybridExecutionMode) || step.mode,
    action: String(data.action || step.action),
    ok: Boolean(data.ok),
    summary: typeof data.summary === 'string' ? data.summary : '',
    verification:
      data.verification && typeof data.verification === 'object'
        ? (data.verification as Record<string, unknown>)
        : undefined,
    elapsedMs: typeof data.elapsedMs === 'number' ? data.elapsedMs : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
    fallbackRecommended: Boolean(data.fallbackRecommended),
    halted: Boolean(data.halted),
  };
}
