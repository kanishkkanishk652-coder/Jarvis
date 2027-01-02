import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IncomingMessage } from 'http';
import type express from 'express';
import {
  createProviderAdapter,
  detectModelCapabilities,
  type AdapterConfig,
  type AiErrorKind,
  type ModelCapabilities,
} from './server-ai-providers.ts';
import {
  getTelemetrySummary,
  recordProviderTestDiagnostic,
} from './server-ai-router.ts';

export type TextProviderId =
  | 'gemini'
  | 'openrouter'
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'ollama';

export type SearchProviderId = 'google_search' | 'tavily' | 'serper' | 'openrouter_online';

export type KeySlotId =
  | 'gemini'
  | 'openrouter'
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'tavily'
  | 'serper';

export type ProviderHealthState = 'connected' | 'unverified' | 'missing' | 'rate-limited' | 'error';

export type KeySource = 'vault' | 'account' | 'session' | 'env' | 'none';

export type VaultMode = 'local-encrypted' | 'account-encrypted' | 'session-isolated';

export interface ResolvedTextConfig {
  provider: TextProviderId;
  apiKey: string;
  baseUrl?: string;
  model: string;
  source: KeySource;
  openRouterOnlineActive?: boolean;
  openRouterOnlineWarning?: string;
}

export interface ProviderSlotPublicStatus {
  slot: KeySlotId | 'ollama';
  label: string;
  configured: boolean;
  status: ProviderHealthState;
  source: KeySource;
  maskedKey: string | null;
  model: string;
  defaultModel: string;
  baseUrl?: string;
  lastError?: string;
  lastErrorKind?: AiErrorKind | null;
  lastSuccessfulTest?: number | null;
  avgResponseMs?: number;
  lastReturnedModel?: string | null;
  rateLimitedUntil?: number;
  capabilities?: ModelCapabilities;
  note?: string;
}

export interface PublicProvidersStatus {
  vaultMode: VaultMode;
  activeTextProvider: TextProviderId | 'auto';
  secondaryTextProvider: TextProviderId | 'none';
  tertiaryTextProvider: TextProviderId | 'none';
  freeOnlyMode: boolean;
  effectiveTextProvider: TextProviderId | null;
  effectiveTextModel: string | null;
  aiConfigured: boolean;
  geminiLiveReady: boolean;
  geminiStatus: ProviderHealthState;
  openRouterOnlineEnabled: boolean;
  openRouterOnlineWarning?: string;
  webSearchConfigured: boolean;
  webSearchProviders: SearchProviderId[];
  webSearchProvider: SearchProviderId | null;
  envFallbackAllowed: boolean;
  providers: ProviderSlotPublicStatus[];
}

interface StoredVaultData {
  keys: Partial<Record<KeySlotId, string>>;
  models: Partial<Record<TextProviderId, string>>;
  ollamaBaseUrl?: string;
  activeTextProvider?: TextProviderId | 'auto';
  secondaryTextProvider?: TextProviderId | 'none';
  tertiaryTextProvider?: TextProviderId | 'none';
  freeOnlyMode?: boolean;
  openRouterOnlineEnabled?: boolean;
  disabledEnvSlots?: Partial<Record<KeySlotId | 'ollama', boolean>>;
  updatedAt: number;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

interface RuntimeSlotHealth {
  status: 'verified' | 'rate-limited' | 'error' | 'ok';
  until?: number;
  error?: string;
}

export const TEXT_PROVIDER_IDS: readonly TextProviderId[] = [
  'gemini',
  'openrouter',
  'groq',
  'openai',
  'anthropic',
  'ollama',
];

export const KEY_SLOT_IDS: readonly KeySlotId[] = [
  'gemini',
  'openrouter',
  'groq',
  'openai',
  'anthropic',
  'tavily',
  'serper',
];

export const DEFAULT_MODELS: Record<TextProviderId, string> = {
  gemini: 'gemini-helium',
  openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
  groq: 'llama-3.3-70b-versatile',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  ollama: 'llama3.2',
};

const SLOT_LABELS: Record<KeySlotId | 'ollama', string> = {
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  ollama: 'Ollama / Local OpenAI',
  tavily: 'Tavily Search',
  serper: 'Serper Search',
};

const ENV_KEY_NAMES: Record<KeySlotId, string[]> = {
  gemini: ['GEMINI_API_KEY', 'API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  tavily: ['TAVILY_API_KEY'],
  serper: ['SERPER_API_KEY'],
};

const RETIRED_OPENROUTER_MODELS = new Set([
  'google/gemini-2.5-flash',
  'google/gemini-2.0-flash',
  'google/gemini-pro',
  'google/gemini-1.5-flash',
  'google/gemini-1.5-pro',
]);

const VAULT_FILE = path.resolve(process.cwd(), '.jarvis-vault.enc.json');
const ACCOUNT_VAULTS_FILE = path.resolve(process.cwd(), '.jarvis-account-vaults.enc.json');
const VAULT_KEY_FILE = path.resolve(process.cwd(), '.jarvis-vault.key');
const SESSION_COOKIE_NAME = 'jarvis_byok_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;

let cachedLocalKey: Buffer | null = null;
const memoryCipherKey = crypto.randomBytes(32);

const sessionVaultStore = new Map<string, { envelope: EncryptedEnvelope; lastAccess: number }>();
const accountVaultStore = new Map<string, EncryptedEnvelope>();
const requestByokOwnerMap = new WeakMap<IncomingMessage, string>();
const slotHealthMap = new Map<string, RuntimeSlotHealth>();

export function setRequestByokOwner(req: IncomingMessage, ownerId: string): void {
  if (typeof ownerId === 'string' && ownerId.trim()) {
    requestByokOwnerMap.set(req, ownerId.trim());
  }
}

export function getRequestByokOwner(req: IncomingMessage): string | undefined {
  return requestByokOwnerMap.get(req);
}

export function isAccountScopedOwner(ownerId: string | undefined): ownerId is string {
  return typeof ownerId === 'string' && ownerId.startsWith('fb:') && ownerId.length > 3;
}

function createEmptyVault(): StoredVaultData {
  return {
    keys: {},
    models: {},
    activeTextProvider: 'auto',
    secondaryTextProvider: 'none',
    tertiaryTextProvider: 'none',
    freeOnlyMode: false,
    openRouterOnlineEnabled: false,
    disabledEnvSlots: {},
    updatedAt: Date.now(),
  };
}

function getVaultCipherKey(mode: VaultMode): Buffer {
  const configuredSecret = process.env.JARVIS_VAULT_SECRET?.trim();
  if (configuredSecret) {
    return crypto.createHash('sha256').update(configuredSecret).digest();
  }
  if (mode === 'session-isolated') {
    return memoryCipherKey;
  }
  if (cachedLocalKey) return cachedLocalKey;
  try {
    if (fs.existsSync(VAULT_KEY_FILE)) {
      const hex = fs.readFileSync(VAULT_KEY_FILE, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedLocalKey = Buffer.from(hex, 'hex');
        return cachedLocalKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(VAULT_KEY_FILE, generated.toString('hex'), {
      encoding: 'utf8',
      mode: 0o600,
    });
    cachedLocalKey = generated;
    return generated;
  } catch {
    return memoryCipherKey;
  }
}

function getAccountCipherKey(): Buffer {
  const configuredSecret = process.env.JARVIS_VAULT_SECRET?.trim();
  if (configuredSecret) {
    return crypto.createHash('sha256').update(configuredSecret).digest();
  }
  return getVaultCipherKey('local-encrypted');
}

function accountStorageKey(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId).digest('hex');
}

function encryptVault(data: StoredVaultData, mode: VaultMode, aadOwnerId?: string): EncryptedEnvelope {
  const key = mode === 'account-encrypted' ? getAccountCipherKey() : getVaultCipherKey(mode);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (mode === 'account-encrypted' && aadOwnerId) {
    cipher.setAAD(Buffer.from(aadOwnerId, 'utf8'));
  }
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

function decryptVault(envelope: EncryptedEnvelope, mode: VaultMode, aadOwnerId?: string): StoredVaultData | null {
  try {
    if (!envelope || envelope.v !== 1) return null;
    const key = mode === 'account-encrypted' ? getAccountCipherKey() : getVaultCipherKey(mode);
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ct = Buffer.from(envelope.ct, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (mode === 'account-encrypted' && aadOwnerId) {
      decipher.setAAD(Buffer.from(aadOwnerId, 'utf8'));
    }
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(pt) as Partial<StoredVaultData>;
    return {
      keys: parsed.keys && typeof parsed.keys === 'object' ? { ...parsed.keys } : {},
      models: parsed.models && typeof parsed.models === 'object' ? { ...parsed.models } : {},
      ollamaBaseUrl: typeof parsed.ollamaBaseUrl === 'string' ? parsed.ollamaBaseUrl : undefined,
      activeTextProvider:
        parsed.activeTextProvider &&
        (parsed.activeTextProvider === 'auto' ||
          TEXT_PROVIDER_IDS.includes(parsed.activeTextProvider))
          ? parsed.activeTextProvider
          : 'auto',
      secondaryTextProvider:
        parsed.secondaryTextProvider &&
        (parsed.secondaryTextProvider === 'none' ||
          TEXT_PROVIDER_IDS.includes(parsed.secondaryTextProvider))
          ? parsed.secondaryTextProvider
          : 'none',
      tertiaryTextProvider:
        parsed.tertiaryTextProvider &&
        (parsed.tertiaryTextProvider === 'none' ||
          TEXT_PROVIDER_IDS.includes(parsed.tertiaryTextProvider))
          ? parsed.tertiaryTextProvider
          : 'none',
      freeOnlyMode: parsed.freeOnlyMode === true,
      openRouterOnlineEnabled: parsed.openRouterOnlineEnabled === true,
      disabledEnvSlots:
        parsed.disabledEnvSlots && typeof parsed.disabledEnvSlots === 'object'
          ? { ...parsed.disabledEnvSlots }
          : {},
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function isLoopbackRemoteSocket(req: IncomingMessage): boolean {
  const remote = String(req.socket?.remoteAddress || '').trim().toLowerCase();
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function isExplicitLocalDevByokMode(): boolean {
  return !isProductionByokRuntime() && process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS === 'true';
}

export function isLoopbackHostHeader(req: IncomingMessage): boolean {
  if (!isExplicitLocalDevByokMode()) return false;
  // Never trust proxy-forwarded headers or Host headers from non-loopback sockets.
  if (req.headers['x-forwarded-host'] || req.headers['x-forwarded-for']) return false;
  if (!isLoopbackRemoteSocket(req)) return false;
  const hostRaw = String(req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!hostRaw) return false;
  const hostNoPort = hostRaw.startsWith('[')
    ? hostRaw.slice(0, hostRaw.indexOf(']') + 1)
    : hostRaw.split(':')[0];
  return hostNoPort === 'localhost' || hostNoPort === '127.0.0.1' || hostNoPort === '[::1]' || hostNoPort === '::1';
}

function isProductionByokRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);
}

function isPlatformOwnerByok(ownerId: string | undefined): boolean {
  if (!isAccountScopedOwner(ownerId)) return false;
  const raw = String(process.env.JARVIS_PLATFORM_OWNER_UIDS || '').trim();
  if (!raw) return false;
  const uid = ownerId.slice(3).trim();
  if (!uid) return false;
  for (const part of raw.split(',')) {
    if (part.trim().replace(/^fb:/, '') === uid) return true;
  }
  return false;
}

export function getVaultMode(req: IncomingMessage): VaultMode {
  const ownerId = getRequestByokOwner(req);
  if (isAccountScopedOwner(ownerId)) return 'account-encrypted';
  if (process.env.BYOK_SESSION_ONLY === 'true') return 'session-isolated';
  if (isProductionByokRuntime()) return 'session-isolated';
  if (!isLoopbackHostHeader(req)) return 'session-isolated';
  return 'local-encrypted';
}

export function isEnvFallbackAllowed(): boolean {
  return process.env.ALLOW_SHARED_ENV_KEYS === 'true';
}

/**
 * Shared environment AI keys are strictly disabled for ordinary public users by default (BYOK-only).
 * Only verified platform owners (JARVIS_PLATFORM_OWNER_UIDS) or explicit local dev bypass sessions
 * on a genuine loopback socket may use server-side environment keys unless ALLOW_PUBLIC_SHARED_ENV_KEYS="true" is explicitly set.
 */
export function isEnvFallbackAllowedForRequest(req?: IncomingMessage): boolean {
  if (process.env.ALLOW_SHARED_ENV_KEYS === 'false') return false;
  const ownerId = req ? getRequestByokOwner(req) : undefined;
  if (isAccountScopedOwner(ownerId)) {
    if (isPlatformOwnerByok(ownerId)) {
      return process.env.ALLOW_SHARED_ENV_KEYS !== 'false';
    }
    return process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS === 'true';
  }
  if (req && isLoopbackHostHeader(req)) {
    return process.env.ALLOW_SHARED_ENV_KEYS !== 'false';
  }
  return false;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && v) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function isValidSessionId(sid: string | undefined): sid is string {
  return typeof sid === 'string' && /^[A-Za-z0-9_-]{24,64}$/.test(sid);
}

export function hasValidSessionCookie(req: IncomingMessage): boolean {
  pruneSessions();
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[SESSION_COOKIE_NAME];
  return isValidSessionId(existing) && sessionVaultStore.has(existing);
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (forwardedProto === 'https') return true;
  if (forwardedProto === 'http') return false;
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin.startsWith('https://')) return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function pruneSessions() {
  const now = Date.now();
  for (const [sid, entry] of sessionVaultStore) {
    if (now - entry.lastAccess > SESSION_TTL_MS) {
      sessionVaultStore.delete(sid);
    }
  }
  if (sessionVaultStore.size > MAX_SESSIONS) {
    const sorted = Array.from(sessionVaultStore.entries()).sort(
      (a, b) => a[1].lastAccess - b[1].lastAccess
    );
    for (const [sid] of sorted.slice(0, sessionVaultStore.size - MAX_SESSIONS)) {
      sessionVaultStore.delete(sid);
    }
  }
}

function getOrCreateSessionId(req: express.Request, res?: express.Response): string {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[SESSION_COOKIE_NAME];
  if (isValidSessionId(existing)) {
    return existing;
  }
  const sid = crypto.randomBytes(24).toString('base64url');
  if (res) {
    const secure = isHttpsRequest(req);
    const attrs = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(sid)}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      secure ? 'SameSite=None' : 'SameSite=Lax',
    ];
    if (secure) {
      attrs.push('Secure', 'Partitioned');
    }
    res.append('Set-Cookie', attrs.join('; '));
  }
  return sid;
}

function readLocalVault(): StoredVaultData {
  try {
    if (!fs.existsSync(VAULT_FILE)) return createEmptyVault();
    const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')) as EncryptedEnvelope;
    return decryptVault(raw, 'local-encrypted') ?? createEmptyVault();
  } catch {
    return createEmptyVault();
  }
}

function writeLocalVault(data: StoredVaultData): void {
  const envelope = encryptVault(data, 'local-encrypted');
  const tmpFile = `${VAULT_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, VAULT_FILE);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readSessionVault(req: IncomingMessage, sidOverride?: string): StoredVaultData {
  pruneSessions();
  const sid = sidOverride ?? parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
  if (!isValidSessionId(sid)) return createEmptyVault();
  const entry = sessionVaultStore.get(sid);
  if (!entry) return createEmptyVault();
  entry.lastAccess = Date.now();
  return decryptVault(entry.envelope, 'session-isolated') ?? createEmptyVault();
}

function shouldPersistAccountVaultToDisk(): boolean {
  return !Boolean(process.env.K_SERVICE) && process.env.BYOK_SESSION_ONLY !== 'true';
}

function loadAccountVaultDiskMap(): Record<string, EncryptedEnvelope> {
  if (!shouldPersistAccountVaultToDisk()) return {};
  try {
    if (!fs.existsSync(ACCOUNT_VAULTS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(ACCOUNT_VAULTS_FILE, 'utf8')) as {
      v?: number;
      accounts?: Record<string, EncryptedEnvelope>;
    };
    if (parsed?.v === 1 && parsed.accounts && typeof parsed.accounts === 'object') {
      return { ...parsed.accounts };
    }
  } catch {
    // ignore corrupt/unreadable vault file and fail empty
  }
  return {};
}

export function readAccountVault(ownerId: string): StoredVaultData {
  if (!isAccountScopedOwner(ownerId)) return createEmptyVault();
  const slotKey = accountStorageKey(ownerId);
  let envelope = accountVaultStore.get(slotKey);
  if (!envelope) {
    const diskMap = loadAccountVaultDiskMap();
    if (diskMap[slotKey]) {
      envelope = diskMap[slotKey];
      accountVaultStore.set(slotKey, envelope);
    }
  }
  if (!envelope) return createEmptyVault();
  return decryptVault(envelope, 'account-encrypted', ownerId) ?? createEmptyVault();
}

export function writeAccountVault(ownerId: string, data: StoredVaultData): void {
  if (!isAccountScopedOwner(ownerId)) {
    throw new Error('Account-scoped vault requires authenticated Firebase ownerId.');
  }
  const slotKey = accountStorageKey(ownerId);
  const envelope = encryptVault(data, 'account-encrypted', ownerId);
  accountVaultStore.set(slotKey, envelope);
  if (!shouldPersistAccountVaultToDisk()) return;

  const diskMap = loadAccountVaultDiskMap();
  diskMap[slotKey] = envelope;
  const tmpFile = `${ACCOUNT_VAULTS_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({ v: 1, accounts: diskMap }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpFile, ACCOUNT_VAULTS_FILE);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function deleteAccountVault(ownerId: string): boolean {
  if (!isAccountScopedOwner(ownerId)) return false;
  const slotKey = accountStorageKey(ownerId);
  const removedMem = accountVaultStore.delete(slotKey);
  if (!shouldPersistAccountVaultToDisk()) return removedMem;

  const diskMap = loadAccountVaultDiskMap();
  const hadDisk = Object.prototype.hasOwnProperty.call(diskMap, slotKey);
  if (!hadDisk) return removedMem;
  delete diskMap[slotKey];
  const tmpFile = `${ACCOUNT_VAULTS_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({ v: 1, accounts: diskMap }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpFile, ACCOUNT_VAULTS_FILE);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return true;
}

export function __resetAccountVaultsForTests(): void {
  accountVaultStore.clear();
  slotHealthMap.clear();
  if (shouldPersistAccountVaultToDisk()) {
    try {
      if (fs.existsSync(ACCOUNT_VAULTS_FILE)) fs.unlinkSync(ACCOUNT_VAULTS_FILE);
    } catch {
      // ignore
    }
  }
}

export function loadVault(
  req: IncomingMessage,
  sidOverride?: string
): { data: StoredVaultData; mode: VaultMode } {
  const mode = getVaultMode(req);
  if (mode === 'account-encrypted') {
    const ownerId = getRequestByokOwner(req);
    return { data: ownerId ? readAccountVault(ownerId) : createEmptyVault(), mode };
  }
  if (mode === 'local-encrypted') {
    return { data: readLocalVault(), mode };
  }
  return { data: readSessionVault(req, sidOverride), mode };
}

export function saveVault(
  req: express.Request,
  res: express.Response,
  updater: (data: StoredVaultData) => StoredVaultData
): { data: StoredVaultData; mode: VaultMode; sessionId?: string } {
  const mode = getVaultMode(req);
  if (mode === 'account-encrypted') {
    const ownerId = getRequestByokOwner(req);
    if (!isAccountScopedOwner(ownerId)) {
      throw new Error('Authenticated Firebase owner required for account-encrypted vault.');
    }
    const next = updater(readAccountVault(ownerId));
    next.updatedAt = Date.now();
    writeAccountVault(ownerId, next);
    return { data: next, mode };
  }
  if (mode === 'local-encrypted') {
    const next = updater(readLocalVault());
    next.updatedAt = Date.now();
    writeLocalVault(next);
    return { data: next, mode };
  }
  pruneSessions();
  const sid = getOrCreateSessionId(req, res);
  const currentEntry = sessionVaultStore.get(sid);
  const current = currentEntry
    ? decryptVault(currentEntry.envelope, 'session-isolated') ?? createEmptyVault()
    : createEmptyVault();
  const next = updater(current);
  next.updatedAt = Date.now();
  const envelope = encryptVault(next, 'session-isolated');
  sessionVaultStore.set(sid, { envelope, lastAccess: Date.now() });
  return { data: next, mode, sessionId: sid };
}

function getHealthScopeKey(req: IncomingMessage, slot: KeySlotId | 'ollama'): string {
  const mode = getVaultMode(req);
  if (mode === 'account-encrypted') {
    return `acct:${getRequestByokOwner(req) ?? 'none'}:${slot}`;
  }
  if (mode === 'local-encrypted') return `local:${slot}`;
  const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
  return `${isValidSessionId(sid) ? sid : 'anon'}:${slot}`;
}

export function recordSlotRateLimit(
  req: IncomingMessage,
  slot: KeySlotId | 'ollama',
  cooldownMs = 5 * 60 * 1000,
  message?: string
): void {
  const key = getHealthScopeKey(req, slot);
  slotHealthMap.set(key, {
    status: 'rate-limited',
    until: Date.now() + cooldownMs,
    error: message?.slice(0, 200) || 'Rate limit reached. Try again later or add another key.',
  });
}

export function recordSlotError(
  req: IncomingMessage,
  slot: KeySlotId | 'ollama',
  message: string
): void {
  const key = getHealthScopeKey(req, slot);
  slotHealthMap.set(key, {
    status: 'error',
    until: Date.now() + 2 * 60 * 1000,
    error: message.slice(0, 200),
  });
}

export function recordSlotVerified(
  req: IncomingMessage,
  slot: KeySlotId | 'ollama'
): void {
  const key = getHealthScopeKey(req, slot);
  slotHealthMap.set(key, { status: 'verified' });
}

export function clearSlotHealth(req: IncomingMessage, slot: KeySlotId | 'ollama'): void {
  slotHealthMap.delete(getHealthScopeKey(req, slot));
}

export function getSlotRuntimeHealth(
  req: IncomingMessage,
  slot: KeySlotId | 'ollama'
): RuntimeSlotHealth | null {
  const key = getHealthScopeKey(req, slot);
  const entry = slotHealthMap.get(key);
  if (!entry) return null;
  if (entry.until && Date.now() > entry.until) {
    slotHealthMap.delete(key);
    return null;
  }
  return entry;
}

export function isSlotRateLimited(req: IncomingMessage, slot: KeySlotId | 'ollama'): boolean {
  return getSlotRuntimeHealth(req, slot)?.status === 'rate-limited';
}

function readEnvKey(slot: KeySlotId, req?: IncomingMessage): string | undefined {
  if (!isEnvFallbackAllowedForRequest(req)) return undefined;
  for (const name of ENV_KEY_NAMES[slot]) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  return undefined;
}

export function maskApiKey(key: string | undefined, source: KeySource): string | null {
  if (!key || source === 'none') return null;
  if (source === 'env') return 'Server .env';
  const clean = key.trim();
  if (clean.length < 8) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function sanitizeApiKeyInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 8 || trimmed.length > 512) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeModelInput(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, '').trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 120 || !/^[a-zA-Z0-9._:/-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeOpenRouterModelId(
  raw: string | undefined,
  enableOnline: boolean
): {
  model: string;
  onlineApplied: boolean;
  warning?: string;
} {
  let candidate = (raw ?? '').trim();
  let warning: string | undefined;

  if (!candidate) {
    candidate = DEFAULT_MODELS.openrouter;
  }

  // Strip stray trailing colons (e.g. "model:free:")
  if (candidate.endsWith(':')) {
    candidate = candidate.replace(/:+$/, '');
    warning = 'Removed invalid trailing colon from OpenRouter model ID.';
  }

  if (!/^[a-zA-Z0-9._:/-]+$/.test(candidate) || candidate.length > 120) {
    return {
      model: DEFAULT_MODELS.openrouter,
      onlineApplied: false,
      warning: `Invalid OpenRouter model ID replaced with "${DEFAULT_MODELS.openrouter}".`,
    };
  }

  // Prevent stacking incompatible :free:online or :online:free suffixes
  const lower = candidate.toLowerCase();
  if (lower.includes(':free:online') || lower.includes(':online:free')) {
    candidate = candidate.replace(/:online/gi, '');
    warning =
      'Removed incompatible :online suffix from a :free OpenRouter model. Use Tavily or Serper for web search with free models.';
  }

  const baseWithoutOnline = candidate.replace(/:online$/i, '');
  if (RETIRED_OPENROUTER_MODELS.has(baseWithoutOnline.toLowerCase())) {
    return {
      model: DEFAULT_MODELS.openrouter,
      onlineApplied: false,
      warning: `Retired OpenRouter model "${baseWithoutOnline}" was replaced with "${DEFAULT_MODELS.openrouter}".`,
    };
  }

  const isFree = /:free$/i.test(candidate) || candidate.toLowerCase() === 'openrouter/free';
  if (enableOnline) {
    if (isFree) {
      return {
        model: candidate,
        onlineApplied: false,
        warning:
          warning ||
          'OpenRouter :online cannot be stacked onto :free models; configure Tavily or Serper for free-model web search.',
      };
    }
    const onlineModel = /:online$/i.test(candidate) ? candidate : `${candidate}:online`;
    return {
      model: onlineModel,
      onlineApplied: true,
      warning,
    };
  }

  return {
    model: baseWithoutOnline,
    onlineApplied: false,
    warning,
  };
}

function isPrivateOrMetadataIp(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h === 'metadata') {
    return true;
  }
  if (/^169\.254\./.test(h)) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) {
    return true;
  }
  if (/^0\./.test(h)) return true;
  return false;
}

export function sanitizeOllamaBaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (parsed.protocol === 'http:' && !isLoopback) {
      return undefined;
    }
    if (!isLoopback && isPrivateOrMetadataIp(host)) {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export function getEffectiveKey(
  req: IncomingMessage,
  slot: KeySlotId,
  sidOverride?: string
): { key: string | undefined; source: KeySource } {
  const { data, mode } = loadVault(req, sidOverride);
  const stored = data.keys[slot]?.trim();
  if (stored) {
    const source: KeySource =
      mode === 'account-encrypted' ? 'account' : mode === 'local-encrypted' ? 'vault' : 'session';
    return { key: stored, source };
  }
  if (data.disabledEnvSlots?.[slot]) {
    return { key: undefined, source: 'none' };
  }
  const envKey = readEnvKey(slot, req);
  if (envKey) {
    return { key: envKey, source: 'env' };
  }
  return { key: undefined, source: 'none' };
}

export function getGeminiVoiceKey(req: IncomingMessage): { key: string | undefined; source: KeySource } {
  // STRICT: Live Voice is locked exclusively to the Gemini key slot.
  return getEffectiveKey(req, 'gemini');
}

export function getEffectiveOllamaBaseUrl(
  req: IncomingMessage,
  sidOverride?: string
): { url: string | undefined; source: KeySource } {
  const { data, mode } = loadVault(req, sidOverride);
  const stored = sanitizeOllamaBaseUrl(data.ollamaBaseUrl);
  if (stored) {
    const source: KeySource =
      mode === 'account-encrypted' ? 'account' : mode === 'local-encrypted' ? 'vault' : 'session';
    return { url: stored, source };
  }
  if (data.disabledEnvSlots?.ollama) {
    return { url: undefined, source: 'none' };
  }
  if (isEnvFallbackAllowedForRequest(req)) {
    const envUrl = sanitizeOllamaBaseUrl(process.env.AI_BASE_URL);
    if (envUrl) return { url: envUrl, source: 'env' };
  }
  return { url: undefined, source: 'none' };
}

function getEffectiveModel(
  req: IncomingMessage,
  data: StoredVaultData,
  provider: TextProviderId
): string {
  const override = sanitizeModelInput(data.models[provider]);
  if (override) return override;
  const envProvider = (process.env.AI_PROVIDER || 'auto').trim().toLowerCase();
  const envModel = isEnvFallbackAllowedForRequest(req) ? sanitizeModelInput(process.env.AI_MODEL) : undefined;
  if (envModel && (envProvider === provider || envProvider === 'auto')) {
    if (provider === 'openrouter') {
      return normalizeOpenRouterModelId(envModel, false).model;
    }
    return envModel;
  }
  return DEFAULT_MODELS[provider];
}

export function isOpenRouterOnlineEnabled(req: IncomingMessage): boolean {
  const { data } = loadVault(req);
  if (typeof data.openRouterOnlineEnabled === 'boolean' && data.updatedAt > 0) {
    return data.openRouterOnlineEnabled;
  }
  return process.env.OPENROUTER_ONLINE_ENABLED === 'true';
}

export function getActiveTextProviderConfig(
  req: IncomingMessage,
  sidOverride?: string
): ResolvedTextConfig | null {
  const { data } = loadVault(req, sidOverride);
  const envReq = (process.env.AI_PROVIDER || 'auto').trim().toLowerCase();
  const requested: TextProviderId | 'auto' =
    data.activeTextProvider &&
    (data.activeTextProvider === 'auto' || TEXT_PROVIDER_IDS.includes(data.activeTextProvider))
      ? data.activeTextProvider
      : TEXT_PROVIDER_IDS.includes(envReq as TextProviderId)
        ? (envReq as TextProviderId)
        : 'auto';

  const onlineEnabled = data.openRouterOnlineEnabled === true || process.env.OPENROUTER_ONLINE_ENABLED === 'true';

  const build = (provider: TextProviderId): ResolvedTextConfig | null => {
    if (provider === 'ollama') {
      const { url, source } = getEffectiveOllamaBaseUrl(req, sidOverride);
      if (!url) return null;
      return {
        provider: 'ollama',
        apiKey: getEffectiveKey(req, 'openai', sidOverride).key || 'ollama',
        baseUrl: url,
        model: getEffectiveModel(req, data, 'ollama'),
        source,
      };
    }
    const { key, source } = getEffectiveKey(req, provider, sidOverride);
    if (!key) return null;
    if (provider === 'gemini') {
      return {
        provider: 'gemini',
        apiKey: key,
        model: getEffectiveModel(req, data, 'gemini'),
        source,
      };
    }
    if (provider === 'openrouter') {
      const normalized = normalizeOpenRouterModelId(getEffectiveModel(req, data, 'openrouter'), onlineEnabled);
      return {
        provider: 'openrouter',
        apiKey: key,
        baseUrl: 'https://openrouter.ai/api/v1',
        model: normalized.model,
        source,
        openRouterOnlineActive: normalized.onlineApplied,
        openRouterOnlineWarning: normalized.warning,
      };
    }
    if (provider === 'groq') {
      return {
        provider: 'groq',
        apiKey: key,
        baseUrl: 'https://api.groq.com/openai/v1',
        model: getEffectiveModel(req, data, 'groq'),
        source,
      };
    }
    if (provider === 'openai') {
      return {
        provider: 'openai',
        apiKey: key,
        baseUrl: 'https://api.openai.com/v1',
        model: getEffectiveModel(req, data, 'openai'),
        source,
      };
    }
    return {
      provider: 'anthropic',
      apiKey: key,
      baseUrl: 'https://api.anthropic.com/v1',
      model: getEffectiveModel(req, data, 'anthropic'),
      source,
    };
  };

  if (requested !== 'auto') {
    return build(requested);
  }

  for (const candidate of TEXT_PROVIDER_IDS) {
    const resolved = build(candidate);
    if (resolved) return resolved;
  }
  return null;
}

export function getRoutingPreferences(
  req: IncomingMessage,
  sidOverride?: string
): {
  primary: TextProviderId | 'auto';
  secondary: TextProviderId | 'none';
  tertiary: TextProviderId | 'none';
  freeOnlyMode: boolean;
} {
  const { data } = loadVault(req, sidOverride);
  return {
    primary:
      data.activeTextProvider &&
      (data.activeTextProvider === 'auto' || TEXT_PROVIDER_IDS.includes(data.activeTextProvider))
        ? data.activeTextProvider
        : 'auto',
    secondary:
      data.secondaryTextProvider &&
      (data.secondaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(data.secondaryTextProvider))
        ? data.secondaryTextProvider
        : 'none',
    tertiary:
      data.tertiaryTextProvider &&
      (data.tertiaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(data.tertiaryTextProvider))
        ? data.tertiaryTextProvider
        : 'none',
    freeOnlyMode: data.freeOnlyMode === true,
  };
}

/**
 * Returns an ordered, deduplicated list of configured AdapterConfigs
 * following Primary -> Secondary -> Tertiary -> remaining healthy providers.
 */
export function getAllCandidateTextConfigs(
  req: IncomingMessage,
  sidOverride?: string,
  origin?: string
): AdapterConfig[] {
  const { data } = loadVault(req, sidOverride);
  const prefs = getRoutingPreferences(req, sidOverride);
  const onlineEnabled = data.openRouterOnlineEnabled === true || process.env.OPENROUTER_ONLINE_ENABLED === 'true';

  const order: TextProviderId[] = [];
  const push = (p: TextProviderId | 'auto' | 'none') => {
    if (p === 'auto' || p === 'none') return;
    if (!order.includes(p)) order.push(p);
  };
  push(prefs.primary);
  push(prefs.secondary);
  push(prefs.tertiary);
  for (const p of TEXT_PROVIDER_IDS) push(p);

  const healthy: AdapterConfig[] = [];
  const degraded: AdapterConfig[] = [];

  for (const provider of order) {
    let cfg: AdapterConfig | null = null;
    if (provider === 'ollama') {
      const { url } = getEffectiveOllamaBaseUrl(req, sidOverride);
      if (url) {
        cfg = {
          provider: 'ollama',
          apiKey: getEffectiveKey(req, 'openai', sidOverride).key || 'ollama',
          baseUrl: url,
          model: getEffectiveModel(req, data, 'ollama'),
          origin,
        };
      }
    } else {
      const { key } = getEffectiveKey(req, provider, sidOverride);
      if (key) {
        const model =
          provider === 'openrouter'
            ? normalizeOpenRouterModelId(getEffectiveModel(req, data, 'openrouter'), onlineEnabled).model
            : getEffectiveModel(req, data, provider);
        const baseUrl =
          provider === 'openrouter'
            ? 'https://openrouter.ai/api/v1'
            : provider === 'groq'
              ? 'https://api.groq.com/openai/v1'
              : provider === 'openai'
                ? 'https://api.openai.com/v1'
                : provider === 'anthropic'
                  ? 'https://api.anthropic.com/v1'
                  : undefined;
        cfg = { provider, apiKey: key, baseUrl, model, origin };
      }
    }
    if (!cfg) continue;
    const rt = getSlotRuntimeHealth(req, provider);
    if (rt?.status === 'rate-limited' || rt?.status === 'error') {
      degraded.push(cfg);
    } else {
      healthy.push(cfg);
    }
  }
  return healthy.length > 0 ? healthy : degraded;
}

export function getAvailableWebSearchProviders(
  req: IncomingMessage,
  sidOverride?: string
): SearchProviderId[] {
  const providers: SearchProviderId[] = [];
  const gemini = getEffectiveKey(req, 'gemini', sidOverride);
  if (gemini.key) providers.push('google_search');
  if (getEffectiveKey(req, 'tavily', sidOverride).key) providers.push('tavily');
  if (getEffectiveKey(req, 'serper', sidOverride).key) providers.push('serper');
  const orKey = getEffectiveKey(req, 'openrouter', sidOverride);
  const { data } = loadVault(req, sidOverride);
  const orOnline = data.openRouterOnlineEnabled === true || process.env.OPENROUTER_ONLINE_ENABLED === 'true';
  if (orKey.key && orOnline) {
    const norm = normalizeOpenRouterModelId(getEffectiveModel(req, data, 'openrouter'), true);
    if (norm.onlineApplied) {
      providers.push('openrouter_online');
    }
  }
  return providers;
}

export function getPublicProvidersStatus(
  req: IncomingMessage,
  sidOverride?: string
): PublicProvidersStatus {
  const { data, mode } = loadVault(req, sidOverride);
  const activeTextProvider: TextProviderId | 'auto' =
    data.activeTextProvider &&
    (data.activeTextProvider === 'auto' || TEXT_PROVIDER_IDS.includes(data.activeTextProvider))
      ? data.activeTextProvider
      : 'auto';

  const effective = getActiveTextProviderConfig(req, sidOverride);
  const onlineEnabled = data.openRouterOnlineEnabled === true || process.env.OPENROUTER_ONLINE_ENABLED === 'true';
  const orNorm = normalizeOpenRouterModelId(getEffectiveModel(req, data, 'openrouter'), onlineEnabled);

  const requestOwnerId = getRequestByokOwner(req);
  const telemetry = requestOwnerId ? getTelemetrySummary(requestOwnerId) : null;
  const diagByProvider = new Map((telemetry?.providers ?? []).map((d) => [d.provider, d]));

  const slotStatus = (slot: KeySlotId): ProviderSlotPublicStatus => {
    const { key, source } = getEffectiveKey(req, slot, sidOverride);
    const runtime = getSlotRuntimeHealth(req, slot);
    const isText = TEXT_PROVIDER_IDS.includes(slot as TextProviderId);
    const textId = slot as TextProviderId;
    const rawModel = isText ? getEffectiveModel(req, data, textId) : '';
    const displayModel = slot === 'openrouter' ? orNorm.model : rawModel;
    const diag = isText ? diagByProvider.get(textId) : undefined;

    let status: ProviderHealthState = 'missing';
    if (key) {
      if (runtime?.status === 'rate-limited') status = 'rate-limited';
      else if (runtime?.status === 'error') status = 'error';
      else if (runtime?.status === 'verified' || diag?.lastTestOk === true) status = 'connected';
      else status = 'unverified';
    }

    return {
      slot,
      label: SLOT_LABELS[slot],
      configured: Boolean(key),
      status,
      source,
      maskedKey: maskApiKey(key, source),
      model: displayModel,
      defaultModel: isText ? DEFAULT_MODELS[textId] : '',
      lastError: runtime?.error || diag?.lastError || undefined,
      lastErrorKind: diag?.lastErrorKind ?? null,
      lastSuccessfulTest: diag?.lastSuccessfulTest ?? null,
      avgResponseMs: diag?.avgResponseMs ?? 0,
      lastReturnedModel: diag?.lastReturnedModel ?? null,
      rateLimitedUntil: runtime?.status === 'rate-limited' ? runtime.until : undefined,
      capabilities: isText ? detectModelCapabilities(textId, displayModel) : undefined,
      note:
        slot === 'gemini'
          ? 'Required for Live Voice (audio & screen-watch) and native Google Search grounding.'
          : slot === 'tavily'
            ? 'Fallback web search provider (checked first if Gemini search is missing or rate-limited).'
            : slot === 'serper'
              ? 'Fallback Google SERP search provider (checked after Tavily).'
              : slot === 'openrouter' && orNorm.warning
                ? orNorm.warning
                : slot === 'openrouter' && displayModel === 'openrouter/free'
                  ? 'Auto-router changes actual model per call. Select a specific free model for reliable tools & JSON.'
                  : undefined,
    };
  };

  const ollamaInfo = getEffectiveOllamaBaseUrl(req, sidOverride);
  const ollamaRuntime = getSlotRuntimeHealth(req, 'ollama');
  const ollamaDiag = diagByProvider.get('ollama');
  const ollamaModel = getEffectiveModel(req, data, 'ollama');
  const ollamaEntry: ProviderSlotPublicStatus = {
    slot: 'ollama',
    label: SLOT_LABELS.ollama,
    configured: Boolean(ollamaInfo.url),
    status: ollamaInfo.url
      ? ollamaRuntime?.status === 'rate-limited'
        ? 'rate-limited'
        : ollamaRuntime?.status === 'error'
          ? 'error'
          : ollamaRuntime?.status === 'verified' || ollamaDiag?.lastTestOk === true
            ? 'connected'
            : 'unverified'
      : 'missing',
    source: ollamaInfo.source,
    maskedKey: ollamaInfo.url ? ollamaInfo.url : null,
    model: ollamaModel,
    defaultModel: DEFAULT_MODELS.ollama,
    baseUrl: ollamaInfo.url,
    lastError: ollamaRuntime?.error || ollamaDiag?.lastError || undefined,
    lastErrorKind: ollamaDiag?.lastErrorKind ?? null,
    lastSuccessfulTest: ollamaDiag?.lastSuccessfulTest ?? null,
    avgResponseMs: ollamaDiag?.avgResponseMs ?? 0,
    capabilities: detectModelCapabilities('ollama', ollamaModel),
    note: 'Local loopback (http://localhost:11434/v1) or HTTPS OpenAI-compatible endpoints only.',
  };

  const geminiEntry = slotStatus('gemini');
  const webSearchProviders = getAvailableWebSearchProviders(req, sidOverride);
  const activeSearchProvider =
    webSearchProviders.find((p) => {
      if (p === 'google_search') return !isSlotRateLimited(req, 'gemini');
      if (p === 'tavily') return !isSlotRateLimited(req, 'tavily');
      if (p === 'serper') return !isSlotRateLimited(req, 'serper');
      if (p === 'openrouter_online') return !isSlotRateLimited(req, 'openrouter');
      return true;
    }) ??
    webSearchProviders[0] ??
    null;

  return {
    vaultMode: mode,
    activeTextProvider,
    secondaryTextProvider:
      data.secondaryTextProvider &&
      (data.secondaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(data.secondaryTextProvider))
        ? data.secondaryTextProvider
        : 'none',
    tertiaryTextProvider:
      data.tertiaryTextProvider &&
      (data.tertiaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(data.tertiaryTextProvider))
        ? data.tertiaryTextProvider
        : 'none',
    freeOnlyMode: data.freeOnlyMode === true,
    effectiveTextProvider: effective?.provider ?? null,
    effectiveTextModel: effective?.model ?? null,
    aiConfigured: Boolean(effective),
    geminiLiveReady: geminiEntry.configured && geminiEntry.status !== 'rate-limited' && geminiEntry.status !== 'error',
    geminiStatus: geminiEntry.status,
    openRouterOnlineEnabled: onlineEnabled,
    openRouterOnlineWarning: onlineEnabled ? orNorm.warning : undefined,
    webSearchConfigured: webSearchProviders.length > 0,
    webSearchProviders,
    webSearchProvider: activeSearchProvider,
    envFallbackAllowed: isEnvFallbackAllowedForRequest(req),
    providers: [
      geminiEntry,
      slotStatus('openrouter'),
      slotStatus('groq'),
      slotStatus('openai'),
      slotStatus('anthropic'),
      ollamaEntry,
      slotStatus('tavily'),
      slotStatus('serper'),
    ],
  };
}

export async function testProviderCredential(opts: {
  slot: KeySlotId | 'ollama';
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  openRouterOnline?: boolean;
  origin?: string;
  ownerId?: string;
}): Promise<{
  ok: boolean;
  status: ProviderHealthState;
  message: string;
  model?: string;
  returnedModel?: string;
  returnedProvider?: string;
  httpStatus?: number;
  errorKind?: AiErrorKind;
  latencyMs?: number;
  capabilities?: ModelCapabilities;
}> {
  const { slot } = opts;

  const mapHttpStatus = (httpStatus: number, detail: string): { status: ProviderHealthState; message: string; errorKind: AiErrorKind } => {
    const cleanDetail = detail.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 140);
    if (httpStatus === 400) return { status: 'error', errorKind: 'bad_request', message: `Invalid request (400). ${cleanDetail}`.trim() };
    if (httpStatus === 401) return { status: 'error', errorKind: 'auth', message: 'Authentication failed (401): invalid or expired API key.' };
    if (httpStatus === 402) return { status: 'error', errorKind: 'payment', message: `Payment or credit restriction (402). ${cleanDetail}`.trim() };
    if (httpStatus === 403) return { status: 'error', errorKind: 'permission', message: 'Permission denied (403): check key scopes/restrictions.' };
    if (httpStatus === 404) return { status: 'error', errorKind: 'not_found', message: `Model or endpoint not found (404). ${cleanDetail}`.trim() };
    if (httpStatus === 408) return { status: 'error', errorKind: 'timeout', message: 'Request timed out (408).' };
    if (httpStatus === 413) return { status: 'error', errorKind: 'too_large', message: 'Request too large (413).' };
    if (httpStatus === 429) return { status: 'rate-limited', errorKind: 'rate_limit', message: 'Rate-limited or quota exceeded (429).' };
    return { status: 'error', errorKind: 'server', message: `Provider failure (${httpStatus}). ${cleanDetail}`.trim() };
  };

  // Real minimal API completion validation for ALL 6 text providers
  if (TEXT_PROVIDER_IDS.includes(slot as TextProviderId)) {
    const textSlot = slot as TextProviderId;
    let resolvedKey = '';
    let resolvedBase: string | undefined;
    let resolvedModel = sanitizeModelInput(opts.model) || DEFAULT_MODELS[textSlot];
    let warning: string | undefined;

    if (textSlot === 'ollama') {
      const safeUrl = sanitizeOllamaBaseUrl(opts.baseUrl);
      if (!safeUrl) {
        return { ok: false, status: 'error', errorKind: 'bad_request', message: 'Enter a valid http://localhost URL or HTTPS OpenAI-compatible base URL.' };
      }
      resolvedBase = safeUrl;
      resolvedKey = 'ollama';
    } else {
      const key = sanitizeApiKeyInput(opts.apiKey);
      if (!key) {
        return { ok: false, status: 'missing', message: 'Enter a valid API key first.' };
      }
      resolvedKey = key;
      if (textSlot === 'openrouter') {
        const norm = normalizeOpenRouterModelId(opts.model, Boolean(opts.openRouterOnline));
        resolvedModel = norm.model;
        warning = norm.warning;
        resolvedBase = 'https://openrouter.ai/api/v1';
      } else if (textSlot === 'groq') {
        resolvedBase = 'https://api.groq.com/openai/v1';
      } else if (textSlot === 'openai') {
        resolvedBase = 'https://api.openai.com/v1';
      } else if (textSlot === 'anthropic') {
        resolvedBase = 'https://api.anthropic.com/v1';
      }
    }

    const adapter = createProviderAdapter({
      provider: textSlot,
      apiKey: resolvedKey,
      baseUrl: resolvedBase,
      model: resolvedModel,
      origin: opts.origin,
    });
    const res = await adapter.testConnection(12_000);
    recordProviderTestDiagnostic({
      provider: textSlot,
      model: resolvedModel,
      ok: res.ok,
      latencyMs: res.latencyMs,
      error: res.ok ? undefined : res.message,
      errorKind: res.errorKind,
      returnedModel: res.returnedModel,
      returnedProvider: res.returnedProvider,
      ownerId: opts.ownerId,
    });
    return {
      ok: res.ok,
      status: res.ok ? 'connected' : res.errorKind === 'rate_limit' ? 'rate-limited' : 'error',
      message: warning && res.ok ? `${res.message} Note: ${warning}` : res.message,
      model: resolvedModel,
      returnedModel: res.returnedModel,
      returnedProvider: res.returnedProvider,
      httpStatus: res.httpStatus,
      errorKind: res.errorKind,
      latencyMs: res.latencyMs,
      capabilities: res.capabilities,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    const key = sanitizeApiKeyInput(opts.apiKey);
    if (!key) {
      return { ok: false, status: 'missing', message: 'Enter a valid API key first.' };
    }

    if (slot === 'tavily') {
      const resp = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: key,
          query: 'test',
          max_results: 1,
          search_depth: 'basic',
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        const mapped = mapHttpStatus(resp.status, String(body?.detail?.error ?? body?.error ?? ''));
        return { ok: false, ...mapped };
      }
      return { ok: true, status: 'connected', message: 'Tavily web search key verified.' };
    }

    if (slot === 'serper') {
      const resp = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': key,
        },
        body: JSON.stringify({ q: 'test', num: 1 }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        const mapped = mapHttpStatus(resp.status, String(body?.message ?? body?.error ?? ''));
        return { ok: false, ...mapped };
      }
      return { ok: true, status: 'connected', message: 'Serper web search key verified.' };
    }

    return { ok: false, status: 'error', message: 'Unsupported provider.' };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, status: 'error', message: 'Connection timed out after 10 seconds.' };
    }
    return { ok: false, status: 'error', message: 'Could not reach provider API. Check your network.' };
  } finally {
    clearTimeout(timeout);
  }
}
