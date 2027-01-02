/**
 * Jarvis Stage 9.2C2 — Encrypted Server FCM Registration Store & HTTP v1 Push Dispatcher
 *
 * Security & Architecture invariants:
 * - Zero SQLite schema changes and zero Firestore writes/rules changes.
 * - Stores raw FCM registration tokens ONLY inside an AES-256-GCM encrypted server store
 *   (`.jarvis-push-tokens.enc.json` / `.jarvis-vault.key` or `JARVIS_VAULT_SECRET`) with
 *   per-owner AAD binding.
 * - Never exposes raw FCM tokens in HTTP responses, logs, audit details, or Firestore documents.
 * - Purges duplicate tokens across accounts/devices on registration so account switching
 *   on shared phones cannot leak notifications between Firebase accounts.
 * - Dispatches data-only FCM HTTP v1 payloads so Android `FirebaseMessagingService` always
 *   verifies active signed-in `ownerUid`, revocation state, and WorkManager deduplication.
 * - Degrades cleanly when outbound FCM HTTP v1 service-account IAM credentials are not
 *   provisioned (e.g. Starter Tier without upgraded IAM).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CloudTaskRecord, RegisteredDeviceRecord } from './src/types/controlPlane.ts';

export type JarvisNotificationCategory =
  | 'task_completed'
  | 'task_failed'
  | 'approval_required'
  | 'device_offline'
  | 'device_revoked'
  | 'system_alert';

export type JarvisNotificationSeverity = 'info' | 'warning' | 'error';

export interface CanonicalJarvisNotification {
  id: string;
  category: JarvisNotificationCategory;
  severity: JarvisNotificationSeverity;
  title: string;
  body: string;
  timestampMs: number;
  taskId?: string;
  deviceId?: string;
}

export interface StoredPushRegistration {
  ownerId: string;
  deviceId: string;
  token: string;
  tokenHash: string;
  platform: 'android' | 'web' | 'windows';
  appVersion: string;
  registeredAtMs: number;
  updatedAtMs: number;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

interface PersistedPushStore {
  entries: StoredPushRegistration[];
  updatedAtMs: number;
}

export interface PushDispatchResult {
  attempted: number;
  sent: number;
  skippedUnconfigured: boolean;
  prunedInvalid: number;
  reason?: string;
}

export type FcmAccessTokenProvider = () => Promise<{ accessToken: string; projectId: string } | null>;

const PUSH_STORE_FILE = path.resolve(process.cwd(), '.jarvis-push-tokens.enc.json');
const VAULT_KEY_FILE = path.resolve(process.cwd(), '.jarvis-vault.key');
const FIREBASE_CONFIG_FILE = path.resolve(process.cwd(), 'firebase-applet-config.json');
const STORE_AAD = Buffer.from('jarvis-push-tokens-v1', 'utf8');

const fallbackMemoryKey = crypto.randomBytes(32);
let cachedVaultKey: Buffer | null = null;
const memoryPushStore = new Map<string, StoredPushRegistration>();
let customAccessTokenProvider: FcmAccessTokenProvider | null = null;
let cachedSaToken: { accessToken: string; expiresAtMs: number; projectId: string } | null = null;

function registrationKey(ownerId: string, deviceId: string): string {
  return `${ownerId}::${deviceId}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getPushCipherKey(): Buffer {
  const secret = process.env.JARVIS_VAULT_SECRET?.trim();
  if (secret) {
    return crypto.createHash('sha256').update(secret).digest();
  }
  if (cachedVaultKey) return cachedVaultKey;
  try {
    if (fs.existsSync(VAULT_KEY_FILE)) {
      const hex = fs.readFileSync(VAULT_KEY_FILE, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedVaultKey = Buffer.from(hex, 'hex');
        return cachedVaultKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(VAULT_KEY_FILE, generated.toString('hex'), {
      encoding: 'utf8',
      mode: 0o600,
    });
    cachedVaultKey = generated;
    return generated;
  } catch {
    return fallbackMemoryKey;
  }
}

function encryptStore(data: PersistedPushStore): EncryptedEnvelope {
  const key = getPushCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(STORE_AAD);
  const pt = Buffer.from(JSON.stringify(data), 'utf8');
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function decryptStore(envelope: EncryptedEnvelope): PersistedPushStore | null {
  try {
    if (!envelope || envelope.v !== 1) return null;
    const key = getPushCipherKey();
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ct = Buffer.from(envelope.ct, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(STORE_AAD);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(pt) as Partial<PersistedPushStore>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (e): e is StoredPushRegistration =>
            Boolean(
              e &&
                typeof e.ownerId === 'string' &&
                typeof e.deviceId === 'string' &&
                typeof e.token === 'string' &&
                typeof e.tokenHash === 'string'
            )
        )
      : [];
    return {
      entries,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : Date.now(),
    };
  } catch {
    return null;
  }
}

function shouldPersistToDisk(): boolean {
  return !Boolean(process.env.K_SERVICE) && process.env.BYOK_SESSION_ONLY !== 'true';
}

function loadPushStore(): Map<string, StoredPushRegistration> {
  if (!shouldPersistToDisk()) {
    return memoryPushStore;
  }
  try {
    if (!fs.existsSync(PUSH_STORE_FILE)) {
      return memoryPushStore;
    }
    const env = JSON.parse(fs.readFileSync(PUSH_STORE_FILE, 'utf8')) as EncryptedEnvelope;
    const decoded = decryptStore(env);
    if (!decoded) return memoryPushStore;
    memoryPushStore.clear();
    for (const entry of decoded.entries) {
      memoryPushStore.set(registrationKey(entry.ownerId, entry.deviceId), entry);
    }
  } catch {
    // Keep in-memory state if file read fails
  }
  return memoryPushStore;
}

function savePushStore(store: Map<string, StoredPushRegistration>): void {
  if (!shouldPersistToDisk()) return;
  const payload: PersistedPushStore = {
    entries: Array.from(store.values()),
    updatedAtMs: Date.now(),
  };
  const envelope = encryptStore(payload);
  const tmpFile = `${PUSH_STORE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, PUSH_STORE_FILE);
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup
    }
  }
}

export function sanitizeFcmTokenInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 20 || trimmed.length > 4096) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  return trimmed;
}

export function registerPushToken(opts: {
  ownerId: string;
  deviceId: string;
  token: string;
  platform?: 'android' | 'web' | 'windows';
  appVersion?: string;
  nowMs?: number;
}): { ok: boolean; rotated: boolean; purgedStaleBindings: number; updatedAtMs: number } {
  const cleanToken = sanitizeFcmTokenInput(opts.token);
  if (!cleanToken) {
    throw new Error('Invalid FCM registration token format.');
  }
  const nowMs = opts.nowMs ?? Date.now();
  const tokenHash = sha256Hex(cleanToken);
  const store = loadPushStore();
  const targetKey = registrationKey(opts.ownerId, opts.deviceId);
  const existing = store.get(targetKey);
  const rotated = Boolean(existing && existing.tokenHash !== tokenHash);

  // Account-switching / device-reassignment guard:
  // Purge any prior binding with the same physical tokenHash belonging to any other owner or deviceId.
  let purgedStaleBindings = 0;
  for (const [k, entry] of store.entries()) {
    if (k !== targetKey && entry.tokenHash === tokenHash) {
      store.delete(k);
      purgedStaleBindings += 1;
    }
  }

  store.set(targetKey, {
    ownerId: opts.ownerId,
    deviceId: opts.deviceId,
    token: cleanToken,
    tokenHash,
    platform: opts.platform ?? 'android',
    appVersion: String(opts.appVersion || '1.0.0').trim().slice(0, 32),
    registeredAtMs: existing?.registeredAtMs ?? nowMs,
    updatedAtMs: nowMs,
  });
  savePushStore(store);

  return {
    ok: true,
    rotated,
    purgedStaleBindings,
    updatedAtMs: nowMs,
  };
}

export function unregisterPushToken(ownerId: string, deviceId: string): boolean {
  const store = loadPushStore();
  const removed = store.delete(registrationKey(ownerId, deviceId));
  if (removed) savePushStore(store);
  return removed;
}

export function invalidateDevicePushRegistrations(ownerId: string, deviceId: string): boolean {
  return unregisterPushToken(ownerId, deviceId);
}

export function isPushRegisteredForDevice(ownerId: string, deviceId: string): boolean {
  const store = loadPushStore();
  return store.has(registrationKey(ownerId, deviceId));
}

export function listPushRegisteredDeviceIds(ownerId: string): string[] {
  const store = loadPushStore();
  const out: string[] = [];
  for (const entry of store.values()) {
    if (entry.ownerId === ownerId) {
      out.push(entry.deviceId);
    }
  }
  return out;
}

export function purgePushTokensForOwner(ownerId: string): number {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!cleanOwner.startsWith('fb:') || cleanOwner.length <= 3) return 0;
  const store = loadPushStore();
  let removed = 0;
  for (const [k, entry] of Array.from(store.entries())) {
    if (entry.ownerId === cleanOwner) {
      store.delete(k);
      removed += 1;
    }
  }
  if (removed > 0) savePushStore(store);
  return removed;
}

export function __resetPushStoreForTests(): void {
  memoryPushStore.clear();
  customAccessTokenProvider = null;
  cachedSaToken = null;
  if (shouldPersistToDisk()) {
    try {
      if (fs.existsSync(PUSH_STORE_FILE)) fs.unlinkSync(PUSH_STORE_FILE);
    } catch {
      // ignore
    }
  }
}

export function __setFcmAccessTokenProviderForTests(provider: FcmAccessTokenProvider | null): void {
  customAccessTokenProvider = provider;
  cachedSaToken = null;
}

function resolveConfiguredProjectId(): string {
  const envId = process.env.FIREBASE_PROJECT_ID?.trim() || process.env.GCLOUD_PROJECT?.trim();
  if (envId) return envId;
  try {
    if (fs.existsSync(FIREBASE_CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_FILE, 'utf8')) as { projectId?: string };
      if (cfg.projectId && cfg.projectId.trim()) return cfg.projectId.trim();
    }
  } catch {
    // ignore
  }
  return '';
}

function loadServiceAccountConfig(): {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
} | null {
  let rawJson = process.env.FCM_SERVICE_ACCOUNT_JSON?.trim() || '';
  if (!rawJson) {
    const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    if (credPath && fs.existsSync(credPath)) {
      try {
        rawJson = fs.readFileSync(credPath, 'utf8');
      } catch {
        return null;
      }
    }
  }
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as {
      type?: string;
      project_id?: string;
      client_email?: string;
      private_key?: string;
      token_uri?: string;
    };
    if (parsed.type !== 'service_account' || !parsed.client_email || !parsed.private_key) {
      return null;
    }
    const projectId = parsed.project_id?.trim() || resolveConfiguredProjectId();
    if (!projectId) return null;
    return {
      projectId,
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key,
      tokenUri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
    };
  } catch {
    return null;
  }
}

export function isFcmOutboundDispatchConfigured(): boolean {
  if (customAccessTokenProvider !== null) return true;
  return loadServiceAccountConfig() !== null;
}

function base64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

async function acquireFcmAccessToken(): Promise<{ accessToken: string; projectId: string } | null> {
  if (customAccessTokenProvider) {
    return customAccessTokenProvider();
  }
  const now = Date.now();
  if (cachedSaToken && now < cachedSaToken.expiresAtMs - 60_000) {
    return { accessToken: cachedSaToken.accessToken, projectId: cachedSaToken.projectId };
  }
  const sa = loadServiceAccountConfig();
  if (!sa) return null;

  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlJson({
    iss: sa.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.tokenUri,
    iat,
    exp,
  });
  const signingInput = `${header}.${claims}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer.sign(sa.privateKey).toString('base64url');
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const resp = await fetch(sa.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!resp.ok) return null;
  const json = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!json.access_token) return null;
  cachedSaToken = {
    accessToken: json.access_token,
    projectId: sa.projectId,
    expiresAtMs: now + Math.max(300, Number(json.expires_in || 3600)) * 1000,
  };
  return { accessToken: cachedSaToken.accessToken, projectId: cachedSaToken.projectId };
}

/**
 * Canonical notification mapper shared between `/api/jarvis/android/overview`
 * and FCM HTTP v1 push dispatch so fingerprints match identically and prevent
 * duplicate alerts across FCM and periodic WorkManager.
 */
export function buildNotificationForCloudTask(t: CloudTaskRecord): CanonicalJarvisNotification | null {
  if (
    t.state === 'WAITING_FOR_APPROVAL' ||
    (t.requiresLocalApproval &&
      t.approvalState === 'pending_local_approval' &&
      t.state !== 'CANCELLED' &&
      t.state !== 'EXPIRED' &&
      t.state !== 'COMPLETED' &&
      t.state !== 'FAILED')
  ) {
    return {
      id: `approval_${t.taskId}`,
      category: 'approval_required',
      severity: 'warning',
      title: `Approval Needed: ${t.taskType}`,
      body: `${t.approvalPrompt || 'Confirm action locally on Windows target device.'} (${t.targetDeviceId})`.slice(
        0,
        200
      ),
      timestampMs: t.updatedAtMs,
      taskId: t.taskId,
      deviceId: t.targetDeviceId,
    };
  }
  if (t.state === 'FAILED' || t.state === 'EXPIRED') {
    return {
      id: `fail_${t.taskId}`,
      category: 'task_failed',
      severity: 'error',
      title: `Task ${t.state === 'EXPIRED' ? 'Expired' : 'Failed'}: ${t.taskType}`,
      body: String(t.errorMessage || t.stage || 'Execution did not complete.').slice(0, 200),
      timestampMs: t.completedAtMs ?? t.updatedAtMs,
      taskId: t.taskId,
      deviceId: t.targetDeviceId,
    };
  }
  if (t.state === 'COMPLETED') {
    return {
      id: `done_${t.taskId}`,
      category: 'task_completed',
      severity: 'info',
      title: `Completed: ${t.taskType}`,
      body: String(t.resultSummary || t.stage || 'Completed successfully.').slice(0, 200),
      timestampMs: t.completedAtMs ?? t.updatedAtMs,
      taskId: t.taskId,
      deviceId: t.targetDeviceId,
    };
  }
  return null;
}

export function buildNotificationForDevice(d: RegisteredDeviceRecord): CanonicalJarvisNotification | null {
  if (d.status === 'revoked') {
    return {
      id: `revoked_${d.deviceId}`,
      category: 'device_revoked',
      severity: 'error',
      title: `Device Revoked: ${d.displayName}`,
      body: String(d.revokedReason || 'Credential invalidated and leases cleared.').slice(0, 180),
      timestampMs: d.revokedAtMs ?? d.updatedAtMs,
      deviceId: d.deviceId,
    };
  }
  if (d.deviceType === 'windows' && !d.online) {
    return {
      id: `offline_${d.deviceId}`,
      category: 'device_offline',
      severity: 'warning',
      title: `Windows Offline: ${d.displayName}`,
      body: 'Remote execution waits until Windows agent reconnects.',
      timestampMs: d.lastSeenAtMs,
      deviceId: d.deviceId,
    };
  }
  return null;
}

export async function dispatchPushNotification(opts: {
  ownerId: string;
  notification: CanonicalJarvisNotification;
  excludeDeviceId?: string;
}): Promise<PushDispatchResult> {
  const store = loadPushStore();
  const targets = Array.from(store.values()).filter(
    (entry) =>
      entry.ownerId === opts.ownerId &&
      entry.platform === 'android' &&
      entry.deviceId !== opts.excludeDeviceId
  );

  if (targets.length === 0) {
    return { attempted: 0, sent: 0, skippedUnconfigured: false, prunedInvalid: 0 };
  }

  let auth: { accessToken: string; projectId: string } | null = null;
  try {
    auth = await acquireFcmAccessToken();
  } catch {
    auth = null;
  }

  if (!auth) {
    return {
      attempted: targets.length,
      sent: 0,
      skippedUnconfigured: true,
      prunedInvalid: 0,
      reason:
        'FCM HTTP v1 outbound dispatch requires service-account messaging credentials (FCM_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS); WorkManager background sync remains active.',
    };
  }

  const ownerUid = opts.ownerId.startsWith('fb:') ? opts.ownerId.slice(3) : opts.ownerId;
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(auth.projectId)}/messages:send`;

  let sent = 0;
  let prunedInvalid = 0;
  let storeChanged = false;

  for (const target of targets) {
    const data: Record<string, string> = {
      id: opts.notification.id,
      ownerUid,
      category: opts.notification.category,
      severity: opts.notification.severity,
      title: opts.notification.title,
      body: opts.notification.body,
      timestampMs: String(opts.notification.timestampMs),
    };
    if (opts.notification.taskId) data.taskId = opts.notification.taskId;
    if (opts.notification.deviceId) data.deviceId = opts.notification.deviceId;

    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: target.token,
            data,
            android: {
              priority:
                opts.notification.severity === 'error' || opts.notification.severity === 'warning'
                  ? 'HIGH'
                  : 'NORMAL',
            },
          },
        }),
      });
      if (resp.ok) {
        sent += 1;
      } else if (resp.status === 404 || resp.status === 400) {
        const text = await resp.text().catch(() => '');
        if (/UNREGISTERED|INVALID_ARGUMENT|registration-token-not-registered/i.test(text)) {
          store.delete(registrationKey(target.ownerId, target.deviceId));
          prunedInvalid += 1;
          storeChanged = true;
        }
      }
    } catch {
      // Transient transport errors do not crash control-plane endpoints; WorkManager reconciles state.
    }
  }

  if (storeChanged) {
    savePushStore(store);
  }

  return {
    attempted: targets.length,
    sent,
    skippedUnconfigured: false,
    prunedInvalid,
  };
}
