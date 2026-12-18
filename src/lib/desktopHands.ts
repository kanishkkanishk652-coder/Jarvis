import type {
  DesktopHandsAction,
  DesktopHandsActionType,
  DesktopHandsFrame,
  RecordedCheckpoint,
  RecordedRawEvent,
} from '../types/jarvis';

export const DEFAULT_BRIDGE_URL = 'http://localhost:47821';
export const REQUIRED_BRIDGE_VERSION = '1.4';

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

export interface BridgeHealthResult {
  ok: boolean;
  authorized: boolean;
  supportsBatch?: boolean;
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
  const headers: Record<string, string> = {};
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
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
      supportsBatch: Boolean(data.supportsBatch),
      supportsRecording: Boolean(data.supportsRecording),
      recordingBackend: typeof data.recordingBackend === 'string' ? data.recordingBackend : undefined,
      dpiAware: Boolean(data.dpiAware),
      globalEsc: Boolean(data.globalEsc),
      persistentToken: Boolean(data.persistentToken),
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

export async function stopBridge(bridgeUrl: string, token: string): Promise<void> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) return;
  try {
    await fetch(`${safeUrl}/api/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.trim()}` },
    });
  } catch {
    // ignore stop errors when bridge already closed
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

const SAVED_BRIDGE_STORAGE_KEY = 'jarvis_hands_saved_bridge_v1';

export interface SavedBridgeConfig {
  url: string;
  token: string;
}

export function readSavedBridgeConfig(): SavedBridgeConfig | null {
  try {
    const raw = window.localStorage.getItem(SAVED_BRIDGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedBridgeConfig> | null;
    if (!parsed || typeof parsed.url !== 'string' || typeof parsed.token !== 'string') {
      return null;
    }
    const validUrl = validateBridgeUrl(parsed.url);
    const cleanToken = parsed.token.trim();
    if (!validUrl || !cleanToken || cleanToken.length > 256) {
      return null;
    }
    return { url: validUrl, token: cleanToken };
  } catch {
    return null;
  }
}

export function writeSavedBridgeConfig(url: string, token: string): void {
  const validUrl = validateBridgeUrl(url);
  const cleanToken = token.trim();
  if (!validUrl || !cleanToken || cleanToken.length > 256) return;
  try {
    window.localStorage.setItem(
      SAVED_BRIDGE_STORAGE_KEY,
      JSON.stringify({ url: validUrl, token: cleanToken })
    );
  } catch {
    // ignore storage errors
  }
}

export function clearSavedBridgeConfig(): void {
  try {
    window.localStorage.removeItem(SAVED_BRIDGE_STORAGE_KEY);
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
