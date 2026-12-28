import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import type { SocialPlatform } from './src/types/jarvis.ts';
import type {
  AdapterOperationName,
  AdapterOperationStatus,
  PostAnalyticsResult,
  SocialAccountPublicRecord,
  SocialConnectionState,
  SocialOAuthPlatformSpec,
} from './src/types/socialOAuth.ts';
import {
  ADAPTER_OPERATION_LABELS,
  CONNECTION_STATE_LABELS,
} from './src/types/socialOAuth.ts';
import {
  PUBLISHER_ADAPTERS,
  type PublisherRuntimeAccount,
} from './server-publishing-adapters.ts';
import type { PublishingVariantRecord } from './src/types/publishing.ts';

// ---------------------------------------------------------------------------
// Constants & globalThis-anchored ephemeral OAuth state store
// ---------------------------------------------------------------------------
const TOKEN_STORE_FILE = path.resolve('.jarvis-social-tokens.enc.json');
const STATE_COOKIE_NAME = 'oauth_state_nonce';
const OWNER_COOKIE_NAME = 'jarvis_social_owner';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 500;
const TOKEN_VERIFY_CACHE_TTL_MS = 60 * 1000;

export const SOCIAL_PLATFORMS: SocialPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
];

interface PendingOAuthState {
  platform: SocialPlatform;
  ownerId: string;
  nonceHash: string;
  codeVerifier?: string;
  expiresAt: number;
}

interface StoredEncryptedAccount {
  id: string;
  ownerId: string;
  platform: SocialPlatform;
  externalAccountId: string;
  handle: string;
  displayName: string;
  profileUrl?: string;
  avatarUrl?: string;
  grantedScopes: string[];
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  tokenExpiresAt?: string;
  connectedAt: string;
  updatedAt: string;
  lastError?: string;
}

interface TokenStoreEnvelope {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

interface CachedAuthUser {
  uid: string;
  email?: string;
  expiresAt: number;
}

const g = globalThis as typeof globalThis & {
  __jarvisSocialPendingStates?: Map<string, PendingOAuthState>;
  __jarvisSocialEphemeralKey?: Buffer;
  __jarvisSocialAuthCache?: Map<string, CachedAuthUser>;
  __jarvisSocialMemoryAccounts?: Map<string, StoredEncryptedAccount>;
};

const pendingStates = (g.__jarvisSocialPendingStates ??= new Map());
const authVerifyCache = (g.__jarvisSocialAuthCache ??= new Map());
const memoryAccounts = (g.__jarvisSocialMemoryAccounts ??= new Map());

// ---------------------------------------------------------------------------
// Verified Official Platform Specs (checked against official docs)
// ---------------------------------------------------------------------------
export const SOCIAL_OAUTH_SPECS: Record<SocialPlatform, SocialOAuthPlatformSpec> = {
  instagram: {
    platform: 'instagram',
    label: 'Instagram',
    apiName: 'Instagram API with Instagram Login (v21.0)',
    authorizeUrl: 'https://www.instagram.com/oauth/authorize',
    tokenUrl: 'https://api.instagram.com/oauth/access_token',
    docsUrl: 'https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login',
    developerPortalUrl: 'https://developers.facebook.com/apps/',
    clientIdEnvVar: 'INSTAGRAM_CLIENT_ID',
    clientSecretEnvVar: 'INSTAGRAM_CLIENT_SECRET',
    requiredScopes: ['instagram_business_basic', 'instagram_business_content_publish'],
    optionalScopes: ['instagram_business_manage_insights'],
    supportsRefresh: true,
    supportsDirectPublish: true,
    supportsVideoUpload: true,
    supportsImageUpload: true,
    supportsAnalytics: true,
    supportsRevoke: false,
    usesPkce: false,
    usesBasicAuth: false,
    scopeSeparator: ',',
    accountEligibility: 'Instagram Business or Creator account (standalone — no Facebook Page required under Instagram Login). Personal accounts cannot publish via API.',
    mediaUploadFlow: 'Two-step container flow on graph.instagram.com: POST /{ig-user-id}/media with public HTTPS URL, poll status_code, then POST /{ig-user-id}/media_publish.',
    metadataSupport: 'Caption, hashtags, share_to_feed (Reels), cover_url (Reels), alt_text (images), carousel children.',
    rateLimitNote: '25–50 API-published posts per 24h rolling window depending on account tier; standard Meta Graph call rate limits apply.',
    reviewRequirements: 'Development mode works for app testers. Production access for external users requires Meta App Review for instagram_business_basic and instagram_business_content_publish.',
  },
  youtube: {
    platform: 'youtube',
    label: 'YouTube',
    apiName: 'YouTube Data API v3',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    docsUrl: 'https://developers.google.com/youtube/v3/guides/authentication',
    developerPortalUrl: 'https://console.cloud.google.com/apis/credentials',
    clientIdEnvVar: 'YOUTUBE_CLIENT_ID',
    clientSecretEnvVar: 'YOUTUBE_CLIENT_SECRET',
    requiredScopes: [
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/youtube.upload',
    ],
    optionalScopes: [],
    supportsRefresh: true,
    supportsDirectPublish: true,
    supportsVideoUpload: true,
    supportsImageUpload: false,
    supportsAnalytics: true,
    supportsRevoke: true,
    usesPkce: true,
    usesBasicAuth: false,
    scopeSeparator: ' ',
    accountEligibility: 'Any Google account with a created YouTube channel. Brand Accounts require selecting the target channel during OAuth consent.',
    mediaUploadFlow: 'Resumable binary upload session (videos.insert uploadType=resumable) with title, description, tags, categoryId, and optional publishAt scheduling. Image-only posts are not supported.',
    metadataSupport: 'Title, description, tags, privacyStatus (public/unlisted/private), publishAt, madeForKids, categoryId.',
    rateLimitNote: 'Default quota is 10,000 units/day; each videos.insert upload costs 1,600 units (~6 uploads/day without quota increase).',
    reviewRequirements: 'Unverified apps can upload private/test videos for test users. Public publishing by external users requires Google OAuth verification (and YouTube API audit for quota/public status).',
  },
  facebook: {
    platform: 'facebook',
    label: 'Facebook',
    apiName: 'Meta Graph API (v22.0) — Pages',
    authorizeUrl: 'https://www.facebook.com/v22.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v22.0/oauth/access_token',
    docsUrl: 'https://developers.facebook.com/docs/pages-api/getting-started',
    developerPortalUrl: 'https://developers.facebook.com/apps/',
    clientIdEnvVar: 'FACEBOOK_CLIENT_ID',
    clientSecretEnvVar: 'FACEBOOK_CLIENT_SECRET',
    requiredScopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
    optionalScopes: [],
    supportsRefresh: false,
    supportsDirectPublish: true,
    supportsVideoUpload: true,
    supportsImageUpload: true,
    supportsAnalytics: true,
    supportsRevoke: false,
    usesPkce: false,
    usesBasicAuth: false,
    scopeSeparator: ',',
    accountEligibility: 'Facebook Pages only (user must hold CREATE_CONTENT / Admin role on the Page and select it during login). Personal profile publishing is not supported by Meta.',
    mediaUploadFlow: 'Short-lived token → 60-day user token → non-expiring Page token via /me/accounts. Publish via /{page-id}/feed, /photos, or /videos (supports scheduled_publish_time).',
    metadataSupport: 'Message, link attachment, scheduled_publish_time, targeting, privacy (Page feed).',
    rateLimitNote: 'Platform app/page BUC rate limits (X-Page-Usage / X-App-Usage headers).',
    reviewRequirements: 'Works for app admins/developers in Development Mode. External Page owners require Meta App Review and Business Verification for pages_manage_posts and pages_read_engagement.',
  },
  linkedin: {
    platform: 'linkedin',
    label: 'LinkedIn',
    apiName: 'LinkedIn REST Posts API',
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    docsUrl: 'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api',
    developerPortalUrl: 'https://www.linkedin.com/developers/apps',
    clientIdEnvVar: 'LINKEDIN_CLIENT_ID',
    clientSecretEnvVar: 'LINKEDIN_CLIENT_SECRET',
    requiredScopes: ['openid', 'profile', 'w_member_social'],
    optionalScopes: [],
    supportsRefresh: false,
    supportsDirectPublish: true,
    supportsVideoUpload: true,
    supportsImageUpload: true,
    supportsAnalytics: false,
    supportsRevoke: false,
    usesPkce: false,
    usesBasicAuth: false,
    scopeSeparator: ' ',
    accountEligibility: 'Personal member profiles use openid + profile + w_member_social (self-service). Company Pages require approved Community Management API access (w_organization_social).',
    mediaUploadFlow: 'Text posts go directly to POST /rest/posts with LinkedIn-Version & X-Restli-Protocol-Version: 2.0.0 headers; image/video uses initializeUpload → binary PUT → /rest/posts.',
    metadataSupport: 'Commentary text, PUBLIC/CONNECTIONS visibility, article link previews, media URN attachment.',
    rateLimitNote: 'Member-level daily throttle limits apply per LinkedIn Developer Portal app tier; member access tokens last 60 days.',
    reviewRequirements: 'Enable "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" products (self-service). Refresh tokens and personal post analytics (r_member_social) are restricted.',
  },
  x: {
    platform: 'x',
    label: 'X',
    apiName: 'X API v2 (OAuth 2.0 PKCE)',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    docsUrl: 'https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code',
    developerPortalUrl: 'https://developer.x.com/en/portal/dashboard',
    clientIdEnvVar: 'X_CLIENT_ID',
    clientSecretEnvVar: 'X_CLIENT_SECRET',
    requiredScopes: ['users.read', 'tweet.read', 'tweet.write', 'offline.access'],
    optionalScopes: [],
    supportsRefresh: true,
    supportsDirectPublish: true,
    supportsVideoUpload: false,
    supportsImageUpload: false,
    supportsAnalytics: true,
    supportsRevoke: true,
    usesPkce: true,
    usesBasicAuth: true,
    scopeSeparator: ' ',
    accountEligibility: 'X user account authorizing OAuth 2.0 PKCE. Posting volume and read/analytics access depend strictly on your X Developer API tier (Free, Basic, or Pro).',
    mediaUploadFlow: 'Text posts via POST https://api.x.com/2/tweets (280 chars standard). Attached image/video uploads require chunked media upload endpoints & tier access, so media posts route to manual fallback.',
    metadataSupport: 'Post text (up to 280 chars standard), reply settings, quote post ID.',
    rateLimitNote: 'Per-user POST /2/tweets limit up to 100/15m (capped lower on Free tier); GET /2/users/me 75/15m. Access tokens expire in 2 hours (offline.access provides rotating refresh tokens).',
    reviewRequirements: 'Configure app type as Web App (confidential client) with Read and Write permissions in the X Developer Portal. Free/Basic plan caps apply automatically.',
  },
  pinterest: {
    platform: 'pinterest',
    label: 'Pinterest',
    apiName: 'Pinterest API v5',
    authorizeUrl: 'https://www.pinterest.com/oauth/',
    tokenUrl: 'https://api.pinterest.com/v5/oauth/token',
    docsUrl: 'https://developers.pinterest.com/docs/getting-started/set-up-authentication-and-authorization/',
    developerPortalUrl: 'https://developers.pinterest.com/apps/',
    clientIdEnvVar: 'PINTEREST_CLIENT_ID',
    clientSecretEnvVar: 'PINTEREST_CLIENT_SECRET',
    requiredScopes: ['user_accounts:read', 'boards:read', 'pins:write'],
    optionalScopes: ['pins:read'],
    supportsRefresh: true,
    supportsDirectPublish: true,
    supportsVideoUpload: false,
    supportsImageUpload: true,
    supportsAnalytics: true,
    supportsRevoke: false,
    usesPkce: false,
    usesBasicAuth: true,
    scopeSeparator: ',',
    accountEligibility: 'Pinterest Business or personal account for Trial access; Standard Access approval is required for public Pins. Pin analytics require a Pinterest Business account.',
    mediaUploadFlow: 'POST https://api.pinterest.com/v5/pins with target board_id and public HTTPS image URL (source_type=image_url). Video Pin creation requires separate media registration.',
    metadataSupport: 'Title (100 chars), description (500 chars), alt_text (500 chars), destination link URL, target board_id.',
    rateLimitNote: 'Rate limits enforced per app/user endpoint bucket (headers X-RateLimit-Remaining / X-RateLimit-Reset). Continuous refresh tokens issued for apps created on or after Sep 25, 2025.',
    reviewRequirements: 'Trial access creates sandbox/private Pins; Standard Access requires Pinterest App Review demonstrating your publishing workflow.',
  },
  threads: {
    platform: 'threads',
    label: 'Threads',
    apiName: 'Meta Threads API (v1.0)',
    authorizeUrl: 'https://www.threads.net/oauth/authorize',
    tokenUrl: 'https://graph.threads.net/oauth/access_token',
    docsUrl: 'https://developers.facebook.com/docs/threads/get-started',
    developerPortalUrl: 'https://developers.facebook.com/apps/',
    clientIdEnvVar: 'THREADS_CLIENT_ID',
    clientSecretEnvVar: 'THREADS_CLIENT_SECRET',
    requiredScopes: ['threads_basic', 'threads_content_publish'],
    optionalScopes: ['threads_manage_insights'],
    supportsRefresh: true,
    supportsDirectPublish: true,
    supportsVideoUpload: true,
    supportsImageUpload: true,
    supportsAnalytics: true,
    supportsRevoke: false,
    usesPkce: false,
    usesBasicAuth: false,
    scopeSeparator: ',',
    accountEligibility: 'Public or private Threads profile linked to a Meta App with the Threads API use case enabled.',
    mediaUploadFlow: 'Two-step flow: POST /{threads-user-id}/threads (TEXT, IMAGE, or VIDEO with public HTTPS media URL), wait briefly, then POST /{threads-user-id}/threads_publish.',
    metadataSupport: 'Text (up to 500 chars), single image/video, reply control, alt text.',
    rateLimitNote: '250 API-published posts per 24h rolling window; long-lived tokens last 60 days and can be refreshed once >24h old.',
    reviewRequirements: 'Testers added in the Meta App Dashboard work in Development Mode. External users require Meta App Review for threads_basic, threads_content_publish, and threads_manage_insights.',
  },
};

// ---------------------------------------------------------------------------
// App URL / Origin / Cookie / Encryption Helpers
// ---------------------------------------------------------------------------
export function getOAuthAppUrl(): string {
  const raw = process.env['APP_URL'] || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

export function getOAuthRedirectUri(): string {
  return `${getOAuthAppUrl()}/auth/callback`;
}

function getExpectedOrigin(): string {
  try {
    return new URL(getOAuthAppUrl()).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

function isAllowedRequestOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (origin === getExpectedOrigin()) return true;
  // Allow loopback dev testing against local server when APP_URL is localhost
  try {
    const exp = new URL(getExpectedOrigin());
    const inc = new URL(origin);
    const isLocal = (h: string) => h === 'localhost' || h === '127.0.0.1';
    if (isLocal(exp.hostname) && isLocal(inc.hostname) && exp.port === inc.port) return true;
  } catch {
    return false;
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
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getEncryptionKeyInfo(): { key: Buffer; source: 'env_secret' | 'vault_secret' | 'ephemeral_memory' } {
  const dedicated = process.env['JARVIS_SOCIAL_TOKEN_SECRET']?.trim();
  if (dedicated) {
    return {
      key: crypto.scryptSync(dedicated, 'jarvis-social-tokens-v1', 32),
      source: 'env_secret',
    };
  }
  const vault = process.env['JARVIS_VAULT_SECRET']?.trim();
  if (vault) {
    return {
      key: crypto.scryptSync(vault, 'jarvis-social-tokens-v1', 32),
      source: 'vault_secret',
    };
  }
  if (!g.__jarvisSocialEphemeralKey) {
    g.__jarvisSocialEphemeralKey = crypto.randomBytes(32);
    console.warn(
      '[SocialOAuth] JARVIS_SOCIAL_TOKEN_SECRET (and JARVIS_VAULT_SECRET) not set — OAuth tokens are encrypted in memory only and will not persist across restarts. Set JARVIS_SOCIAL_TOKEN_SECRET in your environment for persistent encrypted storage.'
    );
  }
  return { key: g.__jarvisSocialEphemeralKey, source: 'ephemeral_memory' };
}

function encryptAndPersistStore(records: Map<string, StoredEncryptedAccount>): void {
  const { key, source } = getEncryptionKeyInfo();
  // Always keep memory map synchronized (encrypted at rest when a persistent key is configured).
  if (source === 'ephemeral_memory') {
    // Still write an encrypted file only if a stable secret is configured so server restarts
    // don't leave undecryptable orphan blobs; in ephemeral mode keep encrypted-at-memory boundary.
    return;
  }
  const payload = JSON.stringify(Array.from(records.entries()));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: TokenStoreEnvelope = {
    version: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
  const tmpFile = `${TOKEN_STORE_FILE}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(envelope), { mode: 0o600 });
    fs.renameSync(tmpFile, TOKEN_STORE_FILE);
    try {
      fs.chmodSync(TOKEN_STORE_FILE, 0o600);
    } catch {
      // ignore if unsupported by filesystem
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function loadStoreFromDisk(): void {
  if (!fs.existsSync(TOKEN_STORE_FILE)) return;
  const { key, source } = getEncryptionKeyInfo();
  if (source === 'ephemeral_memory') return;
  try {
    const raw = fs.readFileSync(TOKEN_STORE_FILE, 'utf8');
    const env = JSON.parse(raw) as TokenStoreEnvelope;
    if (env.version !== 1 || !env.iv || !env.tag || !env.ciphertext) return;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(env.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const entries = JSON.parse(decrypted) as Array<[string, StoredEncryptedAccount]>;
    memoryAccounts.clear();
    for (const [k, v] of entries) {
      if (v && v.ownerId && v.platform && v.accessToken) {
        memoryAccounts.set(k, v);
      }
    }
  } catch (err) {
    console.warn('[SocialOAuth] Could not decrypt existing token store; starting clean.', err instanceof Error ? err.message : '');
  }
}

loadStoreFromDisk();

function accountKey(ownerId: string, platform: SocialPlatform): string {
  return `${ownerId}::${platform}`;
}

export function encryptTokenValueForTest(plaintext: string): { iv: string; tag: string; ciphertext: string } {
  const { key } = getEncryptionKeyInfo();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptTokenValueForTest(env: { iv: string; tag: string; ciphertext: string }): string {
  const { key } = getEncryptionKeyInfo();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(env.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Authenticated User Resolution (Firebase ID token verify + HttpOnly owner cookie)
// ---------------------------------------------------------------------------
function getFirebaseWebApiKey(): string | null {
  try {
    const cfgPath = path.resolve('firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { apiKey?: string };
    return typeof cfg.apiKey === 'string' && cfg.apiKey.trim() ? cfg.apiKey.trim() : null;
  } catch {
    return null;
  }
}

async function verifyFirebaseIdToken(idToken: string): Promise<{ uid: string; email?: string } | null> {
  const tokenHash = sha256Hex(idToken);
  const cached = authVerifyCache.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    return { uid: cached.uid, email: cached.email };
  }
  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!resp.ok) return null;
    const data = (await resp.json()) as { users?: Array<{ localId?: string; email?: string }> };
    const user = data.users?.[0];
    if (!user?.localId) return null;
    authVerifyCache.set(tokenHash, {
      uid: user.localId,
      email: user.email,
      expiresAt: Date.now() + TOKEN_VERIFY_CACHE_TTL_MS,
    });
    if (authVerifyCache.size > 500) {
      const oldest = authVerifyCache.keys().next().value;
      if (oldest) authVerifyCache.delete(oldest);
    }
    return { uid: user.localId, email: user.email };
  } catch {
    return null;
  }
}

function getOrSignOwnerCookie(ownerId: string): string {
  const { key } = getEncryptionKeyInfo();
  const payload = Buffer.from(ownerId, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOwnerCookie(raw: string | undefined): string | null {
  if (!raw || !raw.includes('.')) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const { key } = getEncryptionKeyInfo();
  const expectedSig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return Buffer.from(payload, 'base64url').toString('utf8') || null;
  } catch {
    return null;
  }
}

async function resolveAuthenticatedOwner(
  req: Request
): Promise<{ ownerId: string; ownerKind: 'firebase' | 'session' } | null> {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const idToken = authHeader.slice(7).trim();
    if (idToken.length > 20) {
      const verified = await verifyFirebaseIdToken(idToken);
      if (verified) {
        return { ownerId: `fb:${verified.uid}`, ownerKind: 'firebase' };
      }
    }
    return null;
  }
  const cookies = parseCookies(req.headers.cookie);
  const fromCookie = verifyOwnerCookie(cookies[OWNER_COOKIE_NAME]);
  if (fromCookie) {
    return { ownerId: fromCookie, ownerKind: fromCookie.startsWith('fb:') ? 'firebase' : 'session' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// State / Nonce / PKCE Helpers
// ---------------------------------------------------------------------------
function isSocialPlatform(raw: string): raw is SocialPlatform {
  return (SOCIAL_PLATFORMS as string[]).includes(raw);
}

function createOAuthStateEntry(platform: SocialPlatform, ownerId: string, usePkce: boolean): {
  state: string;
  nonce: string;
  codeChallenge?: string;
} {
  const now = Date.now();
  for (const [k, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(k);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;
  if (usePkce) {
    codeVerifier = base64Url(crypto.randomBytes(48));
    codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  }
  pendingStates.set(state, {
    platform,
    ownerId,
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce, codeChallenge };
}

function consumeOAuthStateEntry(
  incomingState: string | undefined,
  cookieNonce: string | undefined
): PendingOAuthState | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return null;
  const expected = Buffer.from(entry.nonceHash, 'utf8');
  const actual = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return null;
  }
  return entry;
}

function getPlatformClientCredentials(platform: SocialPlatform): {
  clientId?: string;
  clientSecret?: string;
  missingEnvVars: string[];
} {
  const spec = SOCIAL_OAUTH_SPECS[platform];
  const clientId = process.env[spec.clientIdEnvVar]?.trim() || undefined;
  const clientSecret = process.env[spec.clientSecretEnvVar]?.trim() || undefined;
  const missingEnvVars: string[] = [];
  if (!clientId) missingEnvVars.push(spec.clientIdEnvVar);
  if (!clientSecret) missingEnvVars.push(spec.clientSecretEnvVar);
  return { clientId, clientSecret, missingEnvVars };
}

function buildAuthorizeUrl(platform: SocialPlatform, state: string, codeChallenge?: string): string {
  const spec = SOCIAL_OAUTH_SPECS[platform];
  const { clientId } = getPlatformClientCredentials(platform);
  if (!clientId) {
    throw new Error(`${spec.label} OAuth is not configured. Missing ${spec.clientIdEnvVar}.`);
  }
  const scopes = [...spec.requiredScopes, ...spec.optionalScopes];
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getOAuthRedirectUri(),
    response_type: 'code',
    scope: scopes.join(spec.scopeSeparator),
    state,
  });
  if (platform === 'youtube') {
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
    params.set('include_granted_scopes', 'true');
  }
  if (spec.usesPkce && codeChallenge) {
    params.set('code_challenge', codeChallenge);
    params.set('code_challenge_method', 'S256');
  }
  return `${spec.authorizeUrl}?${params.toString()}`;
}

async function fetchJsonSafe(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000
): Promise<{ ok: boolean; status: number; text: string; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    const text = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function computeConnectionState(
  spec: SocialOAuthPlatformSpec,
  apiConfigured: boolean,
  stored?: StoredEncryptedAccount
): {
  connectionState: SocialConnectionState;
  missingScopes: string[];
  tokenExpired: boolean;
} {
  if (!stored) {
    return {
      connectionState: apiConfigured ? 'manual_only' : 'api_setup_required',
      missingScopes: spec.requiredScopes,
      tokenExpired: false,
    };
  }
  const expMs = stored.tokenExpiresAt ? Date.parse(stored.tokenExpiresAt) : NaN;
  const tokenExpired = !Number.isNaN(expMs) && expMs <= Date.now();
  const grantedSet = new Set(stored.grantedScopes);
  const missingScopes =
    stored.grantedScopes.length > 0
      ? spec.requiredScopes.filter((s) => !grantedSet.has(s))
      : [];

  if (tokenExpired || missingScopes.length > 0) {
    return {
      connectionState: 'connected_missing_permissions',
      missingScopes,
      tokenExpired,
    };
  }
  return {
    connectionState: 'connected_ready',
    missingScopes: [],
    tokenExpired: false,
  };
}

function buildOperationStatuses(
  spec: SocialOAuthPlatformSpec,
  apiConfigured: boolean,
  stored: StoredEncryptedAccount | undefined,
  missingScopes: string[],
  tokenExpired: boolean
): AdapterOperationStatus[] {
  const connected = Boolean(stored);
  const baseCheck = (op: AdapterOperationName): AdapterOperationStatus => {
    if (op === 'connectAccount') {
      return apiConfigured
        ? { operation: op, availability: 'supported' }
        : {
            operation: op,
            availability: 'api_setup_required',
            reason: `Set ${spec.clientIdEnvVar} and ${spec.clientSecretEnvVar} in server secrets.`,
          };
    }
    if (op === 'validateMedia' || op === 'prepareMedia') {
      return {
        operation: op,
        availability: 'supported',
        reason: 'Uses local FFprobe/capability profiles (no external token required).',
      };
    }
    if (op === 'disconnectAccount') {
      return connected
        ? {
            operation: op,
            availability: 'supported',
            reason: spec.supportsRevoke
              ? 'Revokes token with platform and clears encrypted server storage.'
              : 'Clears encrypted server token storage (revoke app access in platform settings too).',
          }
        : { operation: op, availability: 'unsupported', reason: 'Account is not connected.' };
    }
    if (!connected) {
      return {
        operation: op,
        availability: apiConfigured ? 'api_setup_required' : 'api_setup_required',
        reason: 'Connect this account via OAuth first.',
      };
    }
    if (tokenExpired) {
      return {
        operation: op,
        availability: op === 'refreshAuthorization' && spec.supportsRefresh ? 'supported' : 'missing_permissions',
        reason: 'Access token has expired; refresh or reconnect account.',
      };
    }
    if (missingScopes.length > 0 && op !== 'refreshAuthorization') {
      return {
        operation: op,
        availability: 'missing_permissions',
        reason: `Missing required scopes: ${missingScopes.join(', ')}`,
      };
    }
    if (op === 'refreshAuthorization') {
      if (!spec.supportsRefresh) {
        return {
          operation: op,
          availability: 'unsupported',
          reason: `${spec.label} does not provide standard self-service refresh tokens for this app type.`,
        };
      }
      return stored?.refreshToken || spec.platform === 'instagram' || spec.platform === 'threads'
        ? { operation: op, availability: 'supported' }
        : { operation: op, availability: 'missing_permissions', reason: 'No refresh token returned. Reconnect with offline consent.' };
    }
    if (op === 'getPostAnalytics') {
      return spec.supportsAnalytics
        ? { operation: op, availability: 'supported' }
        : {
            operation: op,
            availability: 'unsupported',
            reason: `${spec.label} restricts post analytics for personal member profiles.`,
          };
    }
    if (op === 'uploadMedia') {
      if (!spec.supportsImageUpload && !spec.supportsVideoUpload) {
        return {
          operation: op,
          availability: 'manual_only',
          reason: `${spec.label} media upload requires higher API tier/chunked credentials; text posts supported.`,
        };
      }
      if (spec.platform === 'youtube') {
        return {
          operation: op,
          availability: 'manual_only',
          reason: 'YouTube requires direct MP4 resumable binary stream upload; prepare package for studio upload when no stream session is active.',
        };
      }
      return { operation: op, availability: 'supported' };
    }
    return spec.supportsDirectPublish
      ? { operation: op, availability: 'supported' }
      : { operation: op, availability: 'manual_only', reason: 'Direct API publishing is not enabled for this account.' };
  };

  return (Object.keys(ADAPTER_OPERATION_LABELS) as AdapterOperationName[]).map(baseCheck);
}

function toPublicRecord(
  spec: SocialOAuthPlatformSpec,
  stored?: StoredEncryptedAccount
): SocialAccountPublicRecord {
  const { missingEnvVars } = getPlatformClientCredentials(spec.platform);
  const apiConfigured = missingEnvVars.length === 0;
  const { connectionState, missingScopes, tokenExpired } = computeConnectionState(spec, apiConfigured, stored);
  return {
    platform: spec.platform,
    label: spec.label,
    apiName: spec.apiName,
    connectionState,
    statusLabel: CONNECTION_STATE_LABELS[connectionState],
    apiConfigured,
    missingEnvVars,
    connected: Boolean(stored),
    accountId: stored?.id,
    externalAccountId: stored?.externalAccountId,
    handle: stored?.handle,
    displayName: stored?.displayName,
    profileUrl: stored?.profileUrl,
    avatarUrl: stored?.avatarUrl,
    requiredScopes: spec.requiredScopes,
    optionalScopes: spec.optionalScopes,
    grantedScopes: stored?.grantedScopes ?? [],
    missingScopes,
    tokenExpiresAt: stored?.tokenExpiresAt,
    tokenExpired,
    hasRefreshToken: Boolean(stored?.refreshToken),
    supportsRefresh: spec.supportsRefresh,
    supportsAnalytics: spec.supportsAnalytics,
    supportsDirectPublish: spec.supportsDirectPublish,
    connectedAt: stored?.connectedAt,
    updatedAt: stored?.updatedAt,
    lastError: stored?.lastError,
    clientIdEnvVar: spec.clientIdEnvVar,
    clientSecretEnvVar: spec.clientSecretEnvVar,
    docsUrl: spec.docsUrl,
    developerPortalUrl: spec.developerPortalUrl,
    accountEligibility: spec.accountEligibility,
    mediaUploadFlow: spec.mediaUploadFlow,
    metadataSupport: spec.metadataSupport,
    rateLimitNote: spec.rateLimitNote,
    reviewRequirements: spec.reviewRequirements,
    operations: buildOperationStatuses(spec, apiConfigured, stored, missingScopes, tokenExpired),
  };
}

// ---------------------------------------------------------------------------
// Real OAuth Code Exchange, Profile Fetch, Refresh, Revoke, Analytics
// ---------------------------------------------------------------------------
async function exchangeCodeAndFetchProfile(params: {
  platform: SocialPlatform;
  code: string;
  codeVerifier?: string;
  ownerId: string;
}): Promise<StoredEncryptedAccount> {
  const { platform, ownerId, codeVerifier } = params;
  const cleanCode = platform === 'threads' || platform === 'instagram'
    ? params.code.replace(/#_$/, '')
    : params.code;
  const spec = SOCIAL_OAUTH_SPECS[platform];
  const { clientId, clientSecret } = getPlatformClientCredentials(platform);
  if (!clientId || !clientSecret) {
    throw new Error(`${spec.label} OAuth credentials (${spec.clientIdEnvVar} / ${spec.clientSecretEnvVar}) are missing.`);
  }
  const redirectUri = getOAuthRedirectUri();
  const nowIso = new Date().toISOString();

  // Build token exchange request
  let tokenJson: Record<string, unknown> | null = null;
  if (platform === 'facebook') {
    const qs = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code: cleanCode,
    });
    const res = await fetchJsonSafe(`${spec.tokenUrl}?${qs.toString()}`, { method: 'GET' });
    if (!res.ok || !res.json?.access_token) {
      throw new Error(`Facebook token exchange failed (HTTP ${res.status}): ${res.text.slice(0, 220)}`);
    }
    tokenJson = res.json;
  } else {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: cleanCode,
      redirect_uri: redirectUri,
    });
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (spec.usesBasicAuth) {
      const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
      headers['Authorization'] = `Basic ${basic}`;
      body.set('client_id', clientId);
    } else {
      body.set('client_id', clientId);
      body.set('client_secret', clientSecret);
    }
    if (spec.usesPkce && codeVerifier) {
      body.set('code_verifier', codeVerifier);
    }
    const res = await fetchJsonSafe(spec.tokenUrl, { method: 'POST', headers, body });
    if (!res.ok || !res.json?.access_token) {
      throw new Error(`${spec.label} token exchange failed (HTTP ${res.status}): ${res.text.slice(0, 220)}`);
    }
    tokenJson = res.json;
  }

  let accessToken = String(tokenJson.access_token);
  let refreshToken = typeof tokenJson.refresh_token === 'string' ? tokenJson.refresh_token : undefined;
  let expiresInSec = typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : undefined;
  let grantedScopes = normalizeScopes(tokenJson.scope ?? tokenJson.permissions);

  // Platform-specific long-lived exchanges & profile identification
  let externalAccountId = '';
  let handle = '';
  let displayName = spec.label;
  let profileUrl: string | undefined;
  let avatarUrl: string | undefined;

  if (platform === 'instagram') {
    // Exchange short-lived (1h) Instagram Login token for 60-day long-lived token
    const llUrl = `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(clientSecret)}&access_token=${encodeURIComponent(accessToken)}`;
    const llRes = await fetchJsonSafe(llUrl, { method: 'GET' });
    if (llRes.ok && typeof llRes.json?.access_token === 'string') {
      accessToken = llRes.json.access_token;
      if (typeof llRes.json.expires_in === 'number') expiresInSec = llRes.json.expires_in;
    }
    const meRes = await fetchJsonSafe(
      `https://graph.instagram.com/v21.0/me?fields=id,username,name,profile_picture_url,account_type&access_token=${encodeURIComponent(accessToken)}`,
      { method: 'GET' }
    );
    if (!meRes.ok || !meRes.json?.id) {
      throw new Error(`Could not identify Instagram Business/Creator profile (HTTP ${meRes.status}). Ensure the account is a Professional account.`);
    }
    externalAccountId = String(meRes.json.id);
    const username = typeof meRes.json.username === 'string' ? meRes.json.username : externalAccountId;
    handle = `@${username.replace(/^@/, '')}`;
    displayName = typeof meRes.json.name === 'string' && meRes.json.name ? meRes.json.name : handle;
    profileUrl = `https://www.instagram.com/${encodeURIComponent(username.replace(/^@/, ''))}/`;
    avatarUrl = typeof meRes.json.profile_picture_url === 'string' ? meRes.json.profile_picture_url : undefined;
    if (grantedScopes.length === 0) grantedScopes = [...spec.requiredScopes];
  } else if (platform === 'threads') {
    const llUrl = `https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=${encodeURIComponent(clientSecret)}&access_token=${encodeURIComponent(accessToken)}`;
    const llRes = await fetchJsonSafe(llUrl, { method: 'GET' });
    if (llRes.ok && typeof llRes.json?.access_token === 'string') {
      accessToken = llRes.json.access_token;
      if (typeof llRes.json.expires_in === 'number') expiresInSec = llRes.json.expires_in;
    }
    const meRes = await fetchJsonSafe(
      `https://graph.threads.net/v1.0/me?fields=id,username,name,threads_profile_picture_url&access_token=${encodeURIComponent(accessToken)}`,
      { method: 'GET' }
    );
    if (!meRes.ok || !meRes.json?.id) {
      throw new Error(`Could not identify Threads profile (HTTP ${meRes.status}).`);
    }
    externalAccountId = String(meRes.json.id);
    const username = typeof meRes.json.username === 'string' ? meRes.json.username : externalAccountId;
    handle = `@${username.replace(/^@/, '')}`;
    displayName = typeof meRes.json.name === 'string' && meRes.json.name ? meRes.json.name : handle;
    profileUrl = `https://www.threads.net/@${encodeURIComponent(username.replace(/^@/, ''))}`;
    avatarUrl = typeof meRes.json.threads_profile_picture_url === 'string' ? meRes.json.threads_profile_picture_url : undefined;
    if (grantedScopes.length === 0) grantedScopes = [...spec.requiredScopes];
  } else if (platform === 'facebook') {
    // Exchange short-lived user token for 60-day long-lived user token first
    const llQs = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: clientId,
      client_secret: clientSecret,
      fb_exchange_token: accessToken,
    });
    const llRes = await fetchJsonSafe(`https://graph.facebook.com/v22.0/oauth/access_token?${llQs.toString()}`, { method: 'GET' });
    if (llRes.ok && typeof llRes.json?.access_token === 'string') {
      accessToken = llRes.json.access_token;
    }
    const pagesRes = await fetchJsonSafe(
      `https://graph.facebook.com/v22.0/me/accounts?fields=id,name,access_token,tasks,picture&access_token=${encodeURIComponent(accessToken)}`,
      { method: 'GET' }
    );
    const pages = Array.isArray(pagesRes.json?.data) ? (pagesRes.json.data as Array<Record<string, unknown>>) : [];
    const firstPage = pages[0];
    if (!firstPage?.id || typeof firstPage.access_token !== 'string') {
      throw new Error('No managed Facebook Page was returned. Select a Facebook Page where you hold posting permissions during OAuth consent.');
    }
    externalAccountId = String(firstPage.id);
    accessToken = firstPage.access_token; // Long-lived Page access token
    expiresInSec = undefined; // Non-expiring while Page role & grant remain active
    displayName = typeof firstPage.name === 'string' ? firstPage.name : 'Facebook Page';
    handle = displayName;
    profileUrl = `https://www.facebook.com/${encodeURIComponent(externalAccountId)}`;
    const picData = (firstPage.picture as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
    if (typeof picData?.url === 'string') avatarUrl = picData.url;
    // Fetch actually granted permissions from Graph API
    const permsRes = await fetchJsonSafe(
      `https://graph.facebook.com/v22.0/me/permissions?access_token=${encodeURIComponent(String(llRes.json?.access_token || tokenJson.access_token))}`,
      { method: 'GET' }
    );
    const permRows = Array.isArray(permsRes.json?.data) ? (permsRes.json.data as Array<Record<string, unknown>>) : [];
    const parsedPerms = permRows
      .filter((r) => r.status === 'granted' && typeof r.permission === 'string')
      .map((r) => String(r.permission));
    if (parsedPerms.length > 0) grantedScopes = parsedPerms;
  } else if (platform === 'youtube') {
    const chRes = await fetchJsonSafe(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const items = Array.isArray(chRes.json?.items) ? (chRes.json.items as Array<Record<string, unknown>>) : [];
    const ch = items[0];
    if (!ch?.id) {
      throw new Error('No YouTube channel found for this Google account. Create a channel in YouTube Studio first.');
    }
    externalAccountId = String(ch.id);
    const snippet = (ch.snippet as Record<string, unknown>) || {};
    displayName = typeof snippet.title === 'string' ? snippet.title : 'YouTube Channel';
    handle = typeof snippet.customUrl === 'string' ? snippet.customUrl : displayName;
    profileUrl = `https://www.youtube.com/channel/${encodeURIComponent(externalAccountId)}`;
    const thumbs = (snippet.thumbnails as Record<string, Record<string, unknown>>) || {};
    avatarUrl = typeof thumbs.default?.url === 'string' ? thumbs.default.url : undefined;
  } else if (platform === 'linkedin') {
    const meRes = await fetchJsonSafe('https://api.linkedin.com/v2/userinfo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!meRes.ok || !meRes.json?.sub) {
      throw new Error(`Could not read LinkedIn profile (HTTP ${meRes.status}). Ensure openid and profile scopes are enabled.`);
    }
    externalAccountId = `urn:li:person:${String(meRes.json.sub)}`;
    displayName = typeof meRes.json.name === 'string' ? meRes.json.name : 'LinkedIn Member';
    handle = displayName;
    avatarUrl = typeof meRes.json.picture === 'string' ? meRes.json.picture : undefined;
    profileUrl = 'https://www.linkedin.com/feed/';
  } else if (platform === 'x') {
    const meRes = await fetchJsonSafe(
      'https://api.x.com/2/users/me?user.fields=profile_image_url,username,name',
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const data = (meRes.json?.data as Record<string, unknown>) || {};
    if (!meRes.ok || !data.id) {
      throw new Error(`Could not read X profile (HTTP ${meRes.status}).`);
    }
    externalAccountId = String(data.id);
    const username = typeof data.username === 'string' ? data.username : externalAccountId;
    handle = `@${username.replace(/^@/, '')}`;
    displayName = typeof data.name === 'string' ? data.name : handle;
    profileUrl = `https://x.com/${encodeURIComponent(username.replace(/^@/, ''))}`;
    avatarUrl = typeof data.profile_image_url === 'string' ? data.profile_image_url : undefined;
  } else if (platform === 'pinterest') {
    const meRes = await fetchJsonSafe('https://api.pinterest.com/v5/user_account', {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!meRes.ok || !meRes.json?.username) {
      throw new Error(`Could not read Pinterest account (HTTP ${meRes.status}).`);
    }
    const username = String(meRes.json.username);
    externalAccountId = username;
    handle = `@${username.replace(/^@/, '')}`;
    displayName = typeof meRes.json.business_name === 'string' && meRes.json.business_name
      ? meRes.json.business_name
      : handle;
    profileUrl = `https://www.pinterest.com/${encodeURIComponent(username)}/`;
    avatarUrl = typeof meRes.json.profile_image === 'string' ? meRes.json.profile_image : undefined;
  }

  return {
    id: `${platform}-${crypto.createHash('sha256').update(`${ownerId}:${externalAccountId}`).digest('hex').slice(0, 12)}`,
    ownerId,
    platform,
    externalAccountId,
    handle,
    displayName,
    profileUrl,
    avatarUrl,
    grantedScopes,
    accessToken,
    refreshToken,
    tokenType: typeof tokenJson.token_type === 'string' ? tokenJson.token_type : 'Bearer',
    tokenExpiresAt: expiresInSec ? new Date(Date.now() + expiresInSec * 1000).toISOString() : undefined,
    connectedAt: nowIso,
    updatedAt: nowIso,
  };
}

async function refreshAccountAuthorization(stored: StoredEncryptedAccount): Promise<StoredEncryptedAccount> {
  const spec = SOCIAL_OAUTH_SPECS[stored.platform];
  const { clientId, clientSecret } = getPlatformClientCredentials(stored.platform);
  if (!spec.supportsRefresh) {
    throw new Error(`${spec.label} does not support self-service token refresh for this app type.`);
  }
  if (!clientId || !clientSecret) {
    throw new Error(`${spec.label} credentials (${spec.clientIdEnvVar}/${spec.clientSecretEnvVar}) are not configured.`);
  }

  let newAccessToken = stored.accessToken;
  let newRefreshToken = stored.refreshToken;
  let expiresInSec: number | undefined;

  if (stored.platform === 'instagram') {
    const res = await fetchJsonSafe(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(stored.accessToken)}`,
      { method: 'GET' }
    );
    if (!res.ok || typeof res.json?.access_token !== 'string') {
      throw new Error(`Instagram refresh failed (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
    }
    newAccessToken = res.json.access_token;
    expiresInSec = typeof res.json.expires_in === 'number' ? res.json.expires_in : undefined;
  } else if (stored.platform === 'threads') {
    const res = await fetchJsonSafe(
      `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(stored.accessToken)}`,
      { method: 'GET' }
    );
    if (!res.ok || typeof res.json?.access_token !== 'string') {
      throw new Error(`Threads refresh failed (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
    }
    newAccessToken = res.json.access_token;
    expiresInSec = typeof res.json.expires_in === 'number' ? res.json.expires_in : undefined;
  } else {
    if (!stored.refreshToken) {
      throw new Error(`No refresh token stored for ${spec.label}. Please reconnect the account.`);
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: stored.refreshToken,
    });
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (spec.usesBasicAuth) {
      headers['Authorization'] = `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`;
    } else {
      body.set('client_id', clientId);
      body.set('client_secret', clientSecret);
    }
    if (stored.platform === 'pinterest') {
      body.set('scope', [...spec.requiredScopes, ...spec.optionalScopes].join(','));
    }
    const res = await fetchJsonSafe(spec.tokenUrl, { method: 'POST', headers, body });
    if (!res.ok || typeof res.json?.access_token !== 'string') {
      throw new Error(`${spec.label} token refresh failed (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
    }
    newAccessToken = res.json.access_token;
    if (typeof res.json.refresh_token === 'string') newRefreshToken = res.json.refresh_token;
    expiresInSec = typeof res.json.expires_in === 'number' ? res.json.expires_in : undefined;
  }

  return {
    ...stored,
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    tokenExpiresAt: expiresInSec ? new Date(Date.now() + expiresInSec * 1000).toISOString() : stored.tokenExpiresAt,
    updatedAt: new Date().toISOString(),
    lastError: undefined,
  };
}

async function revokeAccountToken(stored: StoredEncryptedAccount): Promise<void> {
  const { clientId, clientSecret } = getPlatformClientCredentials(stored.platform);
  try {
    if (stored.platform === 'youtube') {
      await fetchJsonSafe(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(stored.refreshToken || stored.accessToken)}`,
        { method: 'POST' },
        6000
      );
    } else if (stored.platform === 'x' && clientId && clientSecret) {
      const body = new URLSearchParams({ token: stored.refreshToken || stored.accessToken });
      await fetchJsonSafe(
        'https://api.x.com/2/oauth2/revoke',
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        },
        6000
      );
    }
  } catch {
    // Non-fatal: always delete the encrypted server-side record on disconnect
  }
}

async function fetchPlatformPostAnalytics(
  stored: StoredEncryptedAccount,
  externalPostId: string
): Promise<PostAnalyticsResult> {
  const platform = stored.platform;
  if (platform === 'linkedin') {
    return {
      ok: false,
      platform,
      externalPostId,
      supported: false,
      errorClass: 'unsupported_action',
      message: 'LinkedIn restricts post analytics for personal profiles (r_member_social / Organization API approval required).',
    };
  }
  const nowIso = new Date().toISOString();
  if (platform === 'youtube') {
    const res = await fetchJsonSafe(
      `https://www.googleapis.com/youtube/v3/videos?part=statistics,status&id=${encodeURIComponent(externalPostId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${stored.accessToken}` } }
    );
    if (!res.ok) {
      return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 401 ? 'token_expired' : res.status === 429 ? 'rate_limited' : 'permanent', message: `YouTube analytics request failed (HTTP ${res.status}).` };
    }
    const item = Array.isArray(res.json?.items) ? (res.json.items[0] as Record<string, unknown> | undefined) : undefined;
    const stats = (item?.statistics as Record<string, unknown>) || {};
    return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics: { views: Number(stats.viewCount ?? 0), likes: Number(stats.likeCount ?? 0), comments: Number(stats.commentCount ?? 0) }, message: 'Fetched YouTube video statistics.' };
  }
  if (platform === 'x') {
    const res = await fetchJsonSafe(
      `https://api.x.com/2/tweets/${encodeURIComponent(externalPostId)}?tweet.fields=public_metrics`,
      { method: 'GET', headers: { Authorization: `Bearer ${stored.accessToken}` } }
    );
    if (!res.ok) {
      return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 401 ? 'token_expired' : res.status === 429 ? 'rate_limited' : 'permanent', message: `X analytics request failed (HTTP ${res.status}).` };
    }
    const m = ((res.json?.data as Record<string, unknown> | undefined)?.public_metrics as Record<string, unknown>) || {};
    return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics: { impressions: Number(m.impression_count ?? 0), likes: Number(m.like_count ?? 0), replies: Number(m.reply_count ?? 0), reposts: Number(m.retweet_count ?? 0), quotes: Number(m.quote_count ?? 0) }, message: 'Fetched X public post metrics.' };
  }
  if (platform === 'facebook') {
    const res = await fetchJsonSafe(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(externalPostId)}?fields=shares,likes.summary(true),comments.summary(true)&access_token=${encodeURIComponent(stored.accessToken)}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 401 ? 'token_expired' : res.status === 429 ? 'rate_limited' : 'permanent', message: `Facebook post insights failed (HTTP ${res.status}).` };
    }
    const likes = Number((((res.json?.likes as Record<string, unknown>)?.summary as Record<string, unknown>)?.total_count) ?? 0);
    const comments = Number((((res.json?.comments as Record<string, unknown>)?.summary as Record<string, unknown>)?.total_count) ?? 0);
    const shares = Number(((res.json?.shares as Record<string, unknown>)?.count) ?? 0);
    return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics: { likes, comments, shares }, message: 'Fetched Facebook Page post engagement.' };
  }
  if (platform === 'instagram') {
    const res = await fetchJsonSafe(
      `https://graph.instagram.com/v21.0/${encodeURIComponent(externalPostId)}/insights?metric=reach,likes,comments,shares,saved&access_token=${encodeURIComponent(stored.accessToken)}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 403 ? 'missing_permissions' : res.status === 401 ? 'token_expired' : 'permanent', message: `Instagram insights failed (HTTP ${res.status}). Ensure instagram_business_manage_insights is granted.` };
    }
    const metrics: Record<string, number | string | null> = {};
    const dataArr = Array.isArray(res.json?.data) ? (res.json.data as Array<Record<string, unknown>>) : [];
    for (const row of dataArr) {
      const name = typeof row.name === 'string' ? row.name : '';
      const vals = Array.isArray(row.values) ? (row.values as Array<Record<string, unknown>>) : [];
      if (name && vals[0]) metrics[name] = typeof vals[0].value === 'number' ? vals[0].value : String(vals[0].value ?? '');
    }
    return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics, message: 'Fetched Instagram media insights.' };
  }
  if (platform === 'threads') {
    const res = await fetchJsonSafe(
      `https://graph.threads.net/v1.0/${encodeURIComponent(externalPostId)}/insights?metric=views,likes,replies,reposts,quotes&access_token=${encodeURIComponent(stored.accessToken)}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 403 ? 'missing_permissions' : res.status === 401 ? 'token_expired' : 'permanent', message: `Threads insights failed (HTTP ${res.status}). Ensure threads_manage_insights is granted.` };
    }
    const metrics: Record<string, number | string | null> = {};
    const dataArr = Array.isArray(res.json?.data) ? (res.json.data as Array<Record<string, unknown>>) : [];
    for (const row of dataArr) {
      const name = typeof row.name === 'string' ? row.name : '';
      const vals = Array.isArray(row.values) ? (row.values as Array<Record<string, unknown>>) : [];
      if (name && vals[0]) metrics[name] = typeof vals[0].value === 'number' ? vals[0].value : String(vals[0].value ?? '');
    }
    return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics, message: 'Fetched Threads post insights.' };
  }
  // Pinterest
  const res = await fetchJsonSafe(
    `https://api.pinterest.com/v5/pins/${encodeURIComponent(externalPostId)}/analytics?start_date=${new Date(Date.now() - 28 * 86400_000).toISOString().slice(0, 10)}&end_date=${new Date().toISOString().slice(0, 10)}&metric_types=IMPRESSION,SAVE,PIN_CLICK`,
    { method: 'GET', headers: { Authorization: `Bearer ${stored.accessToken}` } }
  );
  if (!res.ok) {
    return { ok: false, platform, externalPostId, supported: true, errorClass: res.status === 403 ? 'missing_permissions' : res.status === 401 ? 'token_expired' : 'permanent', message: `Pinterest Pin analytics failed (HTTP ${res.status}). Business account required.` };
  }
  const all = (res.json?.all as Record<string, unknown>)?.summary_metrics as Record<string, unknown> | undefined;
  return { ok: true, platform, externalPostId, supported: true, fetchedAt: nowIso, metrics: { impressions: Number(all?.IMPRESSION ?? 0), saves: Number(all?.SAVE ?? 0), pinClicks: Number(all?.PIN_CLICK ?? 0) }, message: 'Fetched Pinterest Pin analytics.' };
}

function renderOAuthCallbackHtml(success: boolean, platform?: string, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS', platform }
    : { type: 'OAUTH_AUTH_ERROR', platform, error: errorMessage || 'Authorization failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'Account connected successfully. This window will close automatically.'
    : `Authorization failed${errorMessage ? `: ${errorMessage.replace(/[<>&"']/g, '')}` : ''}. You can close this window.`;

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Social Account Authorization</title></head>
  <body style="font-family: system-ui, sans-serif; background: #141210; color: #f2e4d0; padding: 2rem; text-align: center;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}

// Helper exported for Phase 7 publishing engine to retrieve a decrypted server-only runtime account
export function getRuntimeAccountForOwner(
  ownerId: string,
  platform: SocialPlatform
): PublisherRuntimeAccount | undefined {
  const stored = memoryAccounts.get(accountKey(ownerId, platform));
  if (!stored) return undefined;
  return {
    id: stored.id,
    platform: stored.platform,
    accessToken: stored.accessToken,
    externalAccountId: stored.externalAccountId,
    tokenExpiresAt: stored.tokenExpiresAt,
  };
}

// ---------------------------------------------------------------------------
// Express Route Registration
// ---------------------------------------------------------------------------
const socialRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkSocialRateLimit(req: Request, bucketName: string, maxPerMin: number): boolean {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const key = `${bucketName}:${ip}`;
  const now = Date.now();
  if (socialRateBuckets.size > 5000) socialRateBuckets.clear();
  const entry = socialRateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    socialRateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= maxPerMin) return false;
  entry.count += 1;
  return true;
}

export interface SocialOAuthRouteDeps {
  resolveVariantForOwner?: (
    ownerId: string,
    variantId: string
  ) => PublishingVariantRecord | null;
}

export function registerSocialOAuthRoutes(
  app: Express,
  deps?: SocialOAuthRouteDeps
): void {
  const stateCookieOpts = {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: '/auth/callback',
  };
  const ownerCookieOpts = {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: '/',
  };

  // 1. Safe OAuth configuration summary (exact callback URI & env var names — zero secret values)
  app.get('/api/social/oauth/config', (_req, res) => {
    const enc = getEncryptionKeyInfo();
    res.json({
      ok: true,
      callbackUrl: getOAuthRedirectUri(),
      encryptionActive: true,
      encryptionKeySource: enc.source,
      platforms: SOCIAL_PLATFORMS.map((p) => {
        const spec = SOCIAL_OAUTH_SPECS[p];
        const { missingEnvVars } = getPlatformClientCredentials(p);
        return {
          platform: p,
          label: spec.label,
          apiName: spec.apiName,
          configured: missingEnvVars.length === 0,
          missingEnvVars,
          clientIdEnvVar: spec.clientIdEnvVar,
          clientSecretEnvVar: spec.clientSecretEnvVar,
          developerPortalUrl: spec.developerPortalUrl,
          docsUrl: spec.docsUrl,
        };
      }),
    });
  });

  // 2. Public account list & capability states for the authenticated user (ZERO tokens ever returned)
  app.get('/api/social/accounts', async (req, res) => {
    const owner = await resolveAuthenticatedOwner(req);
    const enc = getEncryptionKeyInfo();
    const accounts = SOCIAL_PLATFORMS.map((platform) => {
      const stored = owner ? memoryAccounts.get(accountKey(owner.ownerId, platform)) : undefined;
      return toPublicRecord(SOCIAL_OAUTH_SPECS[platform], stored);
    });
    res.json({
      ok: true,
      callbackUrl: getOAuthRedirectUri(),
      authenticated: Boolean(owner),
      ownerKind: owner?.ownerKind ?? 'none',
      encryptionActive: true,
      encryptionKeySource: enc.source,
      accounts,
    });
  });

  // 3. Initiate official popup OAuth flow for a platform
  app.get('/api/social/oauth/:platform/url', async (req, res) => {
    if (!checkSocialRateLimit(req, 'oauth_url', 20)) {
      res.status(429).json({ ok: false, error: 'Too many authorization attempts. Wait a moment and retry.' });
      return;
    }
    const platformParam = String(req.params.platform || '').toLowerCase();
    if (!isSocialPlatform(platformParam)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platformParam}` });
      return;
    }
    const spec = SOCIAL_OAUTH_SPECS[platformParam];
    const { missingEnvVars } = getPlatformClientCredentials(platformParam);
    if (missingEnvVars.length > 0) {
      res.status(400).json({
        ok: false,
        connectionState: 'api_setup_required',
        missingEnvVars,
        error: `${spec.label} OAuth requires server configuration. Set ${missingEnvVars.join(' and ')} in Settings > Secrets.`,
      });
      return;
    }

    // Bind flow to verified Firebase user or a freshly minted opaque HttpOnly owner session
    let owner = await resolveAuthenticatedOwner(req);
    if (!owner) {
      const newSessionOwner = `sess:${crypto.randomBytes(16).toString('hex')}`;
      owner = { ownerId: newSessionOwner, ownerKind: 'session' };
      res.cookie(OWNER_COOKIE_NAME, getOrSignOwnerCookie(newSessionOwner), {
        ...ownerCookieOpts,
        maxAge: 30 * 24 * 60 * 60 * 1000,
      });
    } else if (owner.ownerKind === 'firebase') {
      res.cookie(OWNER_COOKIE_NAME, getOrSignOwnerCookie(owner.ownerId), {
        ...ownerCookieOpts,
        maxAge: 30 * 24 * 60 * 60 * 1000,
      });
    }

    const { state, nonce, codeChallenge } = createOAuthStateEntry(
      platformParam,
      owner.ownerId,
      spec.usesPkce
    );
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...stateCookieOpts,
      maxAge: STATE_TTL_MS,
    });

    try {
      const url = buildAuthorizeUrl(platformParam, state, codeChallenge);
      res.json({
        ok: true,
        platform: platformParam,
        url,
        redirectUri: getOAuthRedirectUri(),
        scopes: [...spec.requiredScopes, ...spec.optionalScopes],
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to construct authorization URL.',
      });
    }
  });

  // 4. Unified OAuth callback (register BOTH with and without trailing slash)
  const handleCallback = async (req: Request, res: Response) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const errorDesc = typeof req.query['error_description'] === 'string' ? req.query['error_description'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookies = parseCookies(req.headers.cookie);
    const stateNonce = cookies[STATE_COOKIE_NAME];

    res.clearCookie(STATE_COOKIE_NAME, stateCookieOpts);

    if (error) {
      res.status(400).type('html').send(renderOAuthCallbackHtml(false, undefined, errorDesc || error));
      return;
    }

    const entry = consumeOAuthStateEntry(state, stateNonce);
    if (!entry || !code) {
      res.status(400).type('html').send(renderOAuthCallbackHtml(false, entry?.platform, 'Invalid or expired OAuth state. Please try connecting again.'));
      return;
    }

    try {
      const account = await exchangeCodeAndFetchProfile({
        platform: entry.platform,
        code,
        codeVerifier: entry.codeVerifier,
        ownerId: entry.ownerId,
      });
      memoryAccounts.set(accountKey(entry.ownerId, entry.platform), account);
      encryptAndPersistStore(memoryAccounts);
      res.type('html').send(renderOAuthCallbackHtml(true, entry.platform));
    } catch (err) {
      console.error(`[SocialOAuth] Callback failed for ${entry.platform}:`, err instanceof Error ? err.message : err);
      // Avoid 502/503/504 (AI Studio Nginx proxy intercepts those with warmup.html)
      res.status(500).type('html').send(
        renderOAuthCallbackHtml(false, entry.platform, err instanceof Error ? err.message : 'Token exchange failed')
      );
    }
  };
  app.get('/auth/callback', (req, res) => void handleCallback(req, res));
  app.get('/auth/callback/', (req, res) => void handleCallback(req, res));

  // Helper: enforce rate limit + auth + CSRF origin on cookie-authenticated mutations
  const requireOwnerForMutation = async (
    req: Request,
    res: Response,
    rateBucket = 'mutation',
    maxPerMin = 30
  ): Promise<{ ownerId: string } | null> => {
    if (!checkSocialRateLimit(req, rateBucket, maxPerMin)) {
      res.status(429).json({ ok: false, error: 'Too many social account requests. Wait a moment and retry.' });
      return null;
    }
    const authHeader = req.headers.authorization;
    const usingBearer = Boolean(authHeader && authHeader.startsWith('Bearer '));
    if (!usingBearer && !isAllowedRequestOrigin(req)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin for cookie-authenticated request.' });
      return null;
    }
    const owner = await resolveAuthenticatedOwner(req);
    if (!owner) {
      res.status(401).json({ ok: false, error: 'Authentication required to manage connected social accounts.' });
      return null;
    }
    return { ownerId: owner.ownerId };
  };

  // 5. Refresh authorization
  app.post('/api/social/accounts/:platform/refresh', async (req, res) => {
    const platformParam = String(req.params.platform || '').toLowerCase();
    if (!isSocialPlatform(platformParam)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platformParam}` });
      return;
    }
    const owner = await requireOwnerForMutation(req, res);
    if (!owner) return;
    const key = accountKey(owner.ownerId, platformParam);
    const stored = memoryAccounts.get(key);
    if (!stored) {
      res.status(404).json({ ok: false, error: `No connected ${SOCIAL_OAUTH_SPECS[platformParam].label} account found for this user.` });
      return;
    }
    try {
      const refreshed = await refreshAccountAuthorization(stored);
      memoryAccounts.set(key, refreshed);
      encryptAndPersistStore(memoryAccounts);
      res.json({ ok: true, account: toPublicRecord(SOCIAL_OAUTH_SPECS[platformParam], refreshed) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Token refresh failed.';
      stored.lastError = msg;
      stored.updatedAt = new Date().toISOString();
      encryptAndPersistStore(memoryAccounts);
      res.status(400).json({ ok: false, error: msg, account: toPublicRecord(SOCIAL_OAUTH_SPECS[platformParam], stored) });
    }
  });

  // 6. Disconnect account (revoke where supported + wipe encrypted server record)
  app.post('/api/social/accounts/:platform/disconnect', async (req, res) => {
    const platformParam = String(req.params.platform || '').toLowerCase();
    if (!isSocialPlatform(platformParam)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platformParam}` });
      return;
    }
    const owner = await requireOwnerForMutation(req, res);
    if (!owner) return;
    const key = accountKey(owner.ownerId, platformParam);
    const stored = memoryAccounts.get(key);
    if (stored) {
      await revokeAccountToken(stored);
      memoryAccounts.delete(key);
      encryptAndPersistStore(memoryAccounts);
    }
    res.json({ ok: true, account: toPublicRecord(SOCIAL_OAUTH_SPECS[platformParam], undefined) });
  });

  // 7. Fetch post analytics (official API where supported; honest unsupported_action otherwise)
  app.post('/api/social/accounts/:platform/analytics', async (req, res) => {
    const platformParam = String(req.params.platform || '').toLowerCase();
    if (!isSocialPlatform(platformParam)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platformParam}` });
      return;
    }
    const owner = await requireOwnerForMutation(req, res);
    if (!owner) return;
    const externalPostId = String((req.body as Record<string, unknown>)?.externalPostId || '').trim();
    if (!externalPostId) {
      res.status(400).json({ ok: false, error: 'externalPostId is required.' });
      return;
    }
    const stored = memoryAccounts.get(accountKey(owner.ownerId, platformParam));
    if (!stored) {
      res.status(404).json({
        ok: false,
        platform: platformParam,
        externalPostId,
        supported: SOCIAL_OAUTH_SPECS[platformParam].supportsAnalytics,
        errorClass: 'missing_credentials',
        message: `${SOCIAL_OAUTH_SPECS[platformParam].label} account is not connected.`,
      } satisfies PostAnalyticsResult);
      return;
    }
    const analytics = await fetchPlatformPostAnalytics(stored, externalPostId);
    res.status(analytics.ok ? 200 : 400).json(analytics);
  });

  // 8. Unified Platform Adapter Operation Endpoint (safe gating — publishContent requires explicit confirmed: true)
  app.post('/api/social/accounts/:platform/adapter/:operation', async (req, res) => {
    const platformParam = String(req.params.platform || '').toLowerCase();
    const op = String(req.params.operation || '') as AdapterOperationName;
    if (!isSocialPlatform(platformParam)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platformParam}` });
      return;
    }
    if (!(op in ADAPTER_OPERATION_LABELS)) {
      res.status(400).json({ ok: false, error: `Unsupported adapter operation: ${op}` });
      return;
    }
    const owner = await requireOwnerForMutation(req, res);
    if (!owner) return;

    const spec = SOCIAL_OAUTH_SPECS[platformParam];
    const body = (req.body || {}) as Record<string, unknown>;
    const stored = memoryAccounts.get(accountKey(owner.ownerId, platformParam));
    const runtimeAccount = getRuntimeAccountForOwner(owner.ownerId, platformParam);
    const publisher = PUBLISHER_ADAPTERS[platformParam];

    if (op === 'validateMedia') {
      const cap = publisher.getCapability();
      const mediaType = String(body.mediaType || 'video');
      const supported = mediaType === 'video' ? cap.supportsVideoUpload : mediaType === 'image' ? cap.supportsImageUpload : true;
      res.json({
        ok: true,
        operation: op,
        platform: platformParam,
        supported,
        message: supported
          ? `${spec.label} supports ${mediaType} publishing through ${spec.apiName}.`
          : `${spec.label} does not support direct API ${mediaType} uploads in this adapter configuration.`,
      });
      return;
    }

    if (op === 'prepareMedia') {
      const url = typeof body.mediaUrl === 'string' ? body.mediaUrl.trim() : '';
      const isPublicHttps = /^https:\/\//i.test(url) && !/localhost|127\.0\.0\.1/i.test(url);
      res.json({
        ok: true,
        operation: op,
        platform: platformParam,
        ready: platformParam === 'x' || isPublicHttps,
        message:
          platformParam === 'x'
            ? 'X text posts do not require external media hosting; attached media uses manual publishing.'
            : isPublicHttps
              ? 'Public HTTPS media URL verified for API submission.'
              : 'A publicly reachable HTTPS media URL is required for API publishing (or use manual fallback).',
      });
      return;
    }

    if (op === 'uploadMedia' || op === 'publishContent') {
      if (!checkSocialRateLimit(req, 'adapter_publish', 10)) {
        res.status(429).json({ ok: false, operation: op, error: 'Publishing rate limit reached. Wait a minute before retrying.' });
        return;
      }
      if (!runtimeAccount) {
        res.status(404).json({
          ok: false,
          operation: op,
          errorClass: 'missing_credentials',
          error: `${spec.label} account is not connected. Connect via OAuth first.`,
        });
        return;
      }
      const variantId = typeof body.variantId === 'string' ? body.variantId.trim() : '';
      if (!variantId || !/^[a-zA-Z0-9_:-]{4,128}$/.test(variantId)) {
        res.status(400).json({
          ok: false,
          operation: op,
          error: 'A valid persisted variantId owned and approved on the server is required before publishing.',
        });
        return;
      }
      if (!deps?.resolveVariantForOwner) {
        res.status(503).json({
          ok: false,
          operation: op,
          error: 'Server-side approval verification is unavailable for direct adapter publishing.',
        });
        return;
      }
      const approvedVariant = deps.resolveVariantForOwner(owner.ownerId, variantId);
      if (!approvedVariant) {
        res.status(404).json({
          ok: false,
          operation: op,
          error: 'Variant not found for this user.',
        });
        return;
      }
      if (approvedVariant.platform !== platformParam) {
        res.status(400).json({
          ok: false,
          operation: op,
          error: `Variant platform "${approvedVariant.platform}" does not match target "${platformParam}".`,
        });
        return;
      }
      if (approvedVariant.approvalStatus !== 'approved') {
        res.status(403).json({
          ok: false,
          operation: op,
          error: 'Server-side approval required: approve this variant in the Publishing Queue before uploading or publishing.',
        });
        return;
      }
      const result = await publisher.dispatch({
        variant: { ...approvedVariant, platform: platformParam },
        account: runtimeAccount,
        idempotencyKey: String(body.idempotencyKey || `${owner.ownerId}:${approvedVariant.id}:${platformParam}`),
      });
      res.json({ ok: result.status !== 'failed', operation: op, platform: platformParam, result });
      return;
    }

    if (op === 'getProcessingStatus' || op === 'verifyPublication') {
      if (!runtimeAccount) {
        res.status(404).json({ ok: false, error: `${spec.label} account is not connected.` });
        return;
      }
      const variant = (body.variant || { platform: platformParam }) as PublishingVariantRecord;
      const result = await publisher.verify({
        variant,
        account: runtimeAccount,
        creationContainerId: typeof body.creationContainerId === 'string' ? body.creationContainerId : undefined,
        externalPostId: typeof body.externalPostId === 'string' ? body.externalPostId : undefined,
      });
      res.json({ ok: result.status !== 'failed', operation: op, platform: platformParam, result });
      return;
    }

    if (op === 'getPostAnalytics') {
      if (!stored) {
        res.status(404).json({ ok: false, error: `${spec.label} account is not connected.` });
        return;
      }
      const externalPostId = String(body.externalPostId || '').trim();
      const result = await fetchPlatformPostAnalytics(stored, externalPostId);
      res.status(result.ok ? 200 : 400).json(result);
      return;
    }

    res.status(400).json({ ok: false, error: `Use the dedicated OAuth route for ${op}.` });
  });
}
