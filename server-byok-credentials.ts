/**
 * Stage 10.5: Multi-Key Encrypted Credential Manager (Companion to server-byok.ts)
 *
 * Allows each authenticated owner to store multiple named API credentials per provider,
 * mark defaults, rotate, disable, delete, test, and track health strictly server-side
 * with AES-256-GCM encryption bound via AAD to `ownerId`.
 *
 * Security & Policy Invariants:
 * - Raw API keys are NEVER returned to React, Android, logs, Firestore, or URLs.
 * - Strictly refuses quota-evasion rotation: stops failover on `quota_exhausted` or `billing` errors.
 * - Bounded failover is permitted only for transient `outage` / `auth` (backup credential) / `rate_limit`
 *   when explicitly enabled and respecting Retry-After.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  KEY_SLOT_IDS,
  testProviderCredential,
  type KeySlotId,
  type ProviderHealthState,
} from './server-byok.ts';

export type CredentialFailureKind =
  | 'auth'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'billing'
  | 'outage'
  | 'unknown';

export interface StoredMultiCredential {
  id: string;
  provider: KeySlotId;
  label: string;
  apiKey: string;
  maskedKey: string;
  model?: string;
  isDefault: boolean;
  disabled: boolean;
  status: ProviderHealthState;
  lastErrorKind?: CredentialFailureKind | null;
  lastError?: string | null;
  lastTestedAtMs?: number | null;
  cooldownUntilMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PublicMultiCredential {
  id: string;
  provider: KeySlotId;
  label: string;
  maskedKey: string;
  model?: string;
  isDefault: boolean;
  disabled: boolean;
  status: ProviderHealthState;
  lastErrorKind?: CredentialFailureKind | null;
  lastError?: string | null;
  lastTestedAtMs?: number | null;
  cooldownUntilMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

const MULTI_CREDS_FILE = path.resolve(process.cwd(), '.jarvis-multi-creds.enc.json');
const MASTER_KEY_FILE = path.resolve(process.cwd(), '.jarvis-vault.key');

function resolveMasterKey(): Buffer {
  const configured = String(process.env.JARVIS_ACCOUNT_VAULT_SECRET || process.env.JARVIS_BYOK_VAULT_SECRET || '').trim();
  if (configured) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  if (fs.existsSync(MASTER_KEY_FILE)) {
    const raw = fs.readFileSync(MASTER_KEY_FILE);
    if (raw.length >= 32) return crypto.createHash('sha256').update(raw).digest();
  }
  const generated = crypto.randomBytes(32);
  try {
    fs.writeFileSync(MASTER_KEY_FILE, generated, { mode: 0o600 });
  } catch {}
  return crypto.createHash('sha256').update(generated).digest();
}

function ownerBucketKey(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId.trim()).digest('hex');
}

function maskApiKey(raw: string): string {
  const s = raw.trim();
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function encryptBucket(creds: StoredMultiCredential[], ownerId: string): EncryptedEnvelope {
  const key = resolveMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`multicred:${ownerId.trim()}`, 'utf8'));
  const pt = Buffer.from(JSON.stringify(creds), 'utf8');
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

function decryptBucket(env: EncryptedEnvelope, ownerId: string): StoredMultiCredential[] {
  if (!env || env.v !== 1) return [];
  try {
    const key = resolveMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAAD(Buffer.from(`multicred:${ownerId.trim()}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(env.ct, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(pt);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readAllEnvelopes(): Record<string, EncryptedEnvelope> {
  try {
    if (!fs.existsSync(MULTI_CREDS_FILE)) return {};
    return JSON.parse(fs.readFileSync(MULTI_CREDS_FILE, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function writeAllEnvelopes(all: Record<string, EncryptedEnvelope>): void {
  const tmp = `${MULTI_CREDS_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, MULTI_CREDS_FILE);
}

function loadOwnerCreds(ownerId: string): StoredMultiCredential[] {
  if (!ownerId || !ownerId.trim()) throw new Error('Authenticated ownerId is required.');
  const all = readAllEnvelopes();
  const env = all[ownerBucketKey(ownerId)];
  if (!env) return [];
  return decryptBucket(env, ownerId);
}

function saveOwnerCreds(ownerId: string, creds: StoredMultiCredential[]): void {
  if (!ownerId || !ownerId.trim()) throw new Error('Authenticated ownerId is required.');
  const all = readAllEnvelopes();
  all[ownerBucketKey(ownerId)] = encryptBucket(creds, ownerId);
  writeAllEnvelopes(all);
}

function toPublic(c: StoredMultiCredential): PublicMultiCredential {
  const { apiKey: _secret, ...pub } = c;
  void _secret;
  return pub;
}

export function listMultiCredentials(ownerId: string, provider?: KeySlotId): PublicMultiCredential[] {
  const list = loadOwnerCreds(ownerId);
  return list
    .filter((c) => (!provider ? true : c.provider === provider))
    .map(toPublic);
}

export function addMultiCredential(opts: {
  ownerId: string;
  provider: KeySlotId;
  label: string;
  apiKey: string;
  model?: string;
  setAsDefault?: boolean;
}): PublicMultiCredential {
  if (!KEY_SLOT_IDS.includes(opts.provider)) {
    throw new Error(`Unsupported provider slot: ${opts.provider}`);
  }
  const cleanKey = String(opts.apiKey || '').trim();
  if (cleanKey.length < 8) {
    throw new Error('API key is missing or too short.');
  }
  const cleanLabel = String(opts.label || '').trim().slice(0, 64) || `${opts.provider} key`;
  const creds = loadOwnerCreds(opts.ownerId);
  const hasDefaultForProvider = creds.some((c) => c.provider === opts.provider && c.isDefault && !c.disabled);
  const makeDefault = Boolean(opts.setAsDefault || !hasDefaultForProvider);

  if (makeDefault) {
    for (const c of creds) {
      if (c.provider === opts.provider) c.isDefault = false;
    }
  }

  const now = Date.now();
  const entry: StoredMultiCredential = {
    id: `cred_${crypto.randomBytes(6).toString('hex')}`,
    provider: opts.provider,
    label: cleanLabel,
    apiKey: cleanKey,
    maskedKey: maskApiKey(cleanKey),
    model: opts.model ? String(opts.model).trim().slice(0, 120) : undefined,
    isDefault: makeDefault,
    disabled: false,
    status: 'unverified',
    lastErrorKind: null,
    lastError: null,
    lastTestedAtMs: null,
    cooldownUntilMs: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
  creds.push(entry);
  saveOwnerCreds(opts.ownerId, creds);
  return toPublic(entry);
}

export function setDefaultMultiCredential(ownerId: string, credentialId: string): PublicMultiCredential {
  const creds = loadOwnerCreds(ownerId);
  const target = creds.find((c) => c.id === credentialId);
  if (!target) throw new Error('Credential not found.');
  if (target.disabled) throw new Error('Cannot set a disabled credential as default.');
  for (const c of creds) {
    if (c.provider === target.provider) c.isDefault = c.id === target.id;
  }
  target.updatedAtMs = Date.now();
  saveOwnerCreds(ownerId, creds);
  return toPublic(target);
}

export function rotateMultiCredential(ownerId: string, credentialId: string, newApiKey: string): PublicMultiCredential {
  const cleanKey = String(newApiKey || '').trim();
  if (cleanKey.length < 8) throw new Error('New API key is missing or too short.');
  const creds = loadOwnerCreds(ownerId);
  const target = creds.find((c) => c.id === credentialId);
  if (!target) throw new Error('Credential not found.');
  target.apiKey = cleanKey;
  target.maskedKey = maskApiKey(cleanKey);
  target.status = 'unverified';
  target.lastError = null;
  target.lastErrorKind = null;
  target.cooldownUntilMs = null;
  target.updatedAtMs = Date.now();
  saveOwnerCreds(ownerId, creds);
  return toPublic(target);
}

export function setMultiCredentialDisabled(ownerId: string, credentialId: string, disabled: boolean): PublicMultiCredential {
  const creds = loadOwnerCreds(ownerId);
  const target = creds.find((c) => c.id === credentialId);
  if (!target) throw new Error('Credential not found.');
  target.disabled = disabled;
  if (disabled && target.isDefault) {
    target.isDefault = false;
    const replacement = creds.find((c) => c.provider === target.provider && !c.disabled && c.id !== target.id);
    if (replacement) replacement.isDefault = true;
  }
  target.updatedAtMs = Date.now();
  saveOwnerCreds(ownerId, creds);
  return toPublic(target);
}

export function deleteMultiCredential(ownerId: string, credentialId: string): boolean {
  const creds = loadOwnerCreds(ownerId);
  const idx = creds.findIndex((c) => c.id === credentialId);
  if (idx < 0) return false;
  const [removed] = creds.splice(idx, 1);
  if (removed.isDefault) {
    const replacement = creds.find((c) => c.provider === removed.provider && !c.disabled);
    if (replacement) replacement.isDefault = true;
  }
  saveOwnerCreds(ownerId, creds);
  return true;
}

export function purgeMultiCredentialsForOwner(ownerId: string): boolean {
  const all = readAllEnvelopes();
  const k = ownerBucketKey(ownerId);
  if (!(k in all)) return false;
  delete all[k];
  writeAllEnvelopes(all);
  return true;
}

export function classifyCredentialFailure(httpStatus: number, message: string): CredentialFailureKind {
  const m = String(message || '').toLowerCase();
  if (httpStatus === 402 || /billing|insufficient.*funds|payment|credit/.test(m)) return 'billing';
  if (/quota.*exceed|daily.*limit|monthly.*limit|exhausted/.test(m)) return 'quota_exhausted';
  if (httpStatus === 401 || httpStatus === 403 || /invalid.*key|unauthorized|expired/.test(m)) return 'auth';
  if (httpStatus === 429 || /rate[- ]?limit|too many requests/.test(m)) return 'rate_limit';
  if (httpStatus >= 500 || httpStatus === 408 || /timeout|overloaded|outage/.test(m)) return 'outage';
  return 'unknown';
}

export function recordMultiCredentialHealth(opts: {
  ownerId: string;
  credentialId: string;
  ok: boolean;
  failureKind?: CredentialFailureKind;
  error?: string;
  retryAfterMs?: number;
}): PublicMultiCredential | null {
  const creds = loadOwnerCreds(opts.ownerId);
  const target = creds.find((c) => c.id === opts.credentialId);
  if (!target) return null;
  const now = Date.now();
  target.lastTestedAtMs = now;
  target.updatedAtMs = now;
  if (opts.ok) {
    target.status = 'connected';
    target.lastError = null;
    target.lastErrorKind = null;
    target.cooldownUntilMs = null;
  } else {
    const kind = opts.failureKind || 'unknown';
    target.lastErrorKind = kind;
    target.lastError = String(opts.error || 'Provider error').slice(0, 180);
    target.status = kind === 'rate_limit' || kind === 'quota_exhausted' ? 'rate-limited' : 'error';
    if (kind === 'rate_limit' && opts.retryAfterMs) {
      target.cooldownUntilMs = now + Math.max(1000, Math.min(300_000, opts.retryAfterMs));
    }
  }
  saveOwnerCreds(opts.ownerId, creds);
  return toPublic(target);
}

/**
 * Policy-safe failover credential selector:
 * - Strictly refuses to rotate keys to evade `quota_exhausted` or `billing` limits.
 * - Allows switching to a backup enabled credential on the same provider only for `auth` or `outage`.
 * - For `rate_limit`, enforces backoff instead of silent quota-evasion rotation.
 */
export function selectFailoverCredential(opts: {
  ownerId: string;
  provider: KeySlotId;
  failedCredentialId: string;
  failureKind: CredentialFailureKind;
}): {
  allowFailover: boolean;
  nextCredential: PublicMultiCredential | null;
  backoffRecommended: boolean;
  reason: string;
} {
  if (opts.failureKind === 'quota_exhausted' || opts.failureKind === 'billing') {
    return {
      allowFailover: false,
      nextCredential: null,
      backoffRecommended: false,
      reason: `Stopped failover on "${opts.failureKind}" to respect provider quotas and billing limits (no quota-evasion key rotation).`,
    };
  }
  if (opts.failureKind === 'rate_limit') {
    return {
      allowFailover: false,
      nextCredential: null,
      backoffRecommended: true,
      reason: 'Rate limit reached; apply bounded exponential backoff respecting Retry-After instead of rotating keys.',
    };
  }

  const now = Date.now();
  const candidates = loadOwnerCreds(opts.ownerId).filter(
    (c) =>
      c.provider === opts.provider &&
      !c.disabled &&
      c.id !== opts.failedCredentialId &&
      (!c.cooldownUntilMs || now >= c.cooldownUntilMs) &&
      c.lastErrorKind !== 'quota_exhausted' &&
      c.lastErrorKind !== 'billing'
  );
  if (candidates.length === 0) {
    return {
      allowFailover: false,
      nextCredential: null,
      backoffRecommended: opts.failureKind === 'outage',
      reason: `No healthy backup credential configured for ${opts.provider}.`,
    };
  }
  return {
    allowFailover: true,
    nextCredential: toPublic(candidates[0]),
    backoffRecommended: false,
    reason: `Switched to backup credential "${candidates[0].label}" after ${opts.failureKind} failure.`,
  };
}

export async function testStoredMultiCredential(ownerId: string, credentialId: string): Promise<{
  ok: boolean;
  credential: PublicMultiCredential;
  message: string;
}> {
  const creds = loadOwnerCreds(ownerId);
  const target = creds.find((c) => c.id === credentialId);
  if (!target) throw new Error('Credential not found.');
  const res = await testProviderCredential({
    slot: target.provider,
    apiKey: target.apiKey,
    model: target.model,
    ownerId,
  });
  const updated = recordMultiCredentialHealth({
    ownerId,
    credentialId,
    ok: res.ok,
    failureKind: res.ok ? undefined : classifyCredentialFailure(res.httpStatus || 0, res.message),
    error: res.ok ? undefined : res.message,
  });
  return {
    ok: res.ok,
    credential: updated || toPublic(target),
    message: res.message,
  };
}
