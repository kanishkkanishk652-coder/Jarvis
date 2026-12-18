import type {
  DesktopHandsAction,
  DesktopHandsActionType,
  DesktopHandsFrame,
} from '../types/jarvis';

export const DEFAULT_BRIDGE_URL = 'http://localhost:47821';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://localhost:3000',
  'https://127.0.0.1:3000',
  'https://ais-dev-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app',
  'https://ais-pre-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app',
];

const ALLOWED_ACTIONS = new Set<DesktopHandsActionType>([
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'type_text',
  'press_key',
  'hotkey',
  'scroll',
  'wait',
  'done',
]);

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

export async function captureBridgeScreen(
  bridgeUrl: string,
  token: string
): Promise<DesktopHandsFrame> {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl || !token.trim()) {
    throw new Error('Connect the Desktop Hands bridge with your pairing token first.');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${safeUrl}/api/screen`, {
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
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function executeBridgeAction(
  bridgeUrl: string,
  token: string,
  action: DesktopHandsAction
): Promise<{ ok: boolean; summary?: string; error?: string; halted?: boolean; failsafe?: boolean }> {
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
    body: JSON.stringify({
      action: action.action,
      x: action.x,
      y: action.y,
      toX: action.toX,
      toY: action.toY,
      text: action.text,
      pressEnter: action.pressEnter,
      key: action.key,
      keys: action.keys,
      deltaY: action.deltaY,
      waitMs: action.waitMs,
    }),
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

export function captureVideoFrame(stream: MediaStream): Promise<DesktopHandsFrame> {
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
      const maxW = 1280;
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
      const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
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
  const rawAction = String(obj.action || 'wait').toLowerCase() as DesktopHandsActionType;
  const action: DesktopHandsActionType = ALLOWED_ACTIONS.has(rawAction) ? rawAction : 'wait';
  const clampNorm = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(0, Math.min(1000, Math.round(v)))
      : undefined;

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
    deltaY:
      typeof obj.deltaY === 'number' && Number.isFinite(obj.deltaY)
        ? Math.max(-2000, Math.min(2000, Math.round(obj.deltaY)))
        : undefined,
    waitMs:
      typeof obj.waitMs === 'number' && Number.isFinite(obj.waitMs)
        ? Math.max(200, Math.min(5000, Math.round(obj.waitMs)))
        : undefined,
    reason: typeof obj.reason === 'string' ? obj.reason.slice(0, 320) : '',
    spokenLine: typeof obj.spokenLine === 'string' ? obj.spokenLine.slice(0, 260) : '',
    requiresConfirmation: Boolean(obj.requiresConfirmation),
    safetyReason: typeof obj.safetyReason === 'string' ? obj.safetyReason.slice(0, 200) : undefined,
  };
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
      const clipped = preview.length > 36 ? `${preview.slice(0, 36)}…` : preview;
      return `Type "${clipped}"${a.pressEnter ? ' + Enter' : ''}`;
    }
    case 'press_key':
      return `Press ${a.key || 'key'}`;
    case 'hotkey':
      return `Shortcut ${(a.keys || []).join(' + ') || 'keys'}`;
    case 'scroll':
      return (a.deltaY ?? -360) > 0 ? 'Scroll up' : 'Scroll down';
    case 'wait':
      return `Wait ${((a.waitMs ?? 800) / 1000).toFixed(1)}s`;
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
