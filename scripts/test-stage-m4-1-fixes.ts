import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { Request as ExpressRequest } from 'express';

process.env.JARVIS_SKIP_AUTO_LISTEN = '1';
process.env.JARVIS_DISABLE_TELEMETRY_PERSIST = 'true';
process.env.NODE_ENV = 'production';
process.env.JARVIS_PLATFORM_OWNER_UIDS = 'owner-platform-1';
process.env.JARVIS_BYOK_SECRET = 'm41-test-byok-secret';
process.env.JARVIS_VAULT_SECRET = 'm41-test-vault-signing-secret';
process.env.JARVIS_BYOK_STRICT_PROD = 'true';
process.env.GEMINI_API_KEY = 'shared-plat-gemini-key-do-not-leak';
process.env.OPENAI_API_KEY = 'shared-plat-openai-key-do-not-leak';

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m41-test-'));
const sessionDbPath = path.join(tempRoot, 'data', 'jarvis_sessions.db');
process.env.JARVIS_SESSION_DB_PATH = sessionDbPath;

const firebaseCfgSrc = path.join(originalCwd, 'firebase-applet-config.json');
if (fs.existsSync(firebaseCfgSrc)) {
  fs.copyFileSync(firebaseCfgSrc, path.join(tempRoot, 'firebase-applet-config.json'));
}
process.chdir(tempRoot);

const nodeRequire = createRequire(import.meta.url);

function makeFakeJwt(uid: string, authTimeSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: uid, user_id: uid, auth_time: authTimeSec }), 'utf8').toString('base64url');
  return `${header}.${payload}.fakesig`;
}

const TOKEN_USER_A = makeFakeJwt('uid-m41-user-a', Math.floor(Date.now() / 1000) - 10);
const TOKEN_USER_DELETE = makeFakeJwt('uid-m41-delete-user', Math.floor(Date.now() / 1000) - 5);
const TOKEN_PLATFORM_OWNER = makeFakeJwt('owner-platform-1', Math.floor(Date.now() / 1000) - 10);

const MOCK_USERS: Record<
  string,
  { localId: string; email?: string; emailVerified: boolean; disabled?: boolean; providerUserInfo?: Array<{ providerId: string }> }
> = {
  [TOKEN_USER_A]: {
    localId: 'uid-m41-user-a',
    email: 'a@example.com',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'password' }],
  },
  [TOKEN_USER_DELETE]: {
    localId: 'uid-m41-delete-user',
    email: 'delete-me@example.com',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'password' }],
  },
  [TOKEN_PLATFORM_OWNER]: {
    localId: 'owner-platform-1',
    email: 'owner@example.com',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'google.com' }],
  },
};

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:lookup')) {
    let idToken = '';
    try {
      idToken = String((JSON.parse(String(init?.body || '{}')) as { idToken?: string }).idToken || '');
    } catch {
      idToken = '';
    }
    const user = MOCK_USERS[idToken];
    if (!user) {
      return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ users: [user] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return realFetch(input, init);
}) as typeof fetch;

function extractCookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const h of setCookieHeaders) {
    if (h.startsWith(`${name}=`)) {
      const semi = h.indexOf(';');
      const rawVal = h.slice(name.length + 1, semi >= 0 ? semi : undefined);
      return decodeURIComponent(rawVal);
    }
  }
  return null;
}

async function run() {
  let passed = 0;
  let failed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL  ${name}`);
      console.error(err);
    }
  };

  const serverMod = await import(path.join(originalCwd, 'server.ts'));
  const studioMod = (await import(
    path.join(originalCwd, 'server-studio-engine.ts')
  )) as typeof import('../server-studio-engine.ts');
  const byokMod = (await import(
    path.join(originalCwd, 'server-byok.ts')
  )) as typeof import('../server-byok.ts');
  const cleanupMod = (await import(
    path.join(originalCwd, 'src', 'lib', 'accountCleanup.ts')
  )) as typeof import('../src/lib/accountCleanup.ts');
  const mediaMod = (await import(
    path.join(originalCwd, 'src', 'lib', 'authenticatedMedia.ts')
  )) as typeof import('../src/lib/authenticatedMedia.ts');

  await serverMod.serverInitReady;
  const srv: http.Server = await new Promise((resolve) => {
    const s = serverMod.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = srv.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // -------------------------------------------------------------------------
    // ITEM 1: Persistent Session Revocation (Studio & Social Cookies)
    // -------------------------------------------------------------------------
    await test('M4.1-1a: signed cookies include iat/exp/epoch/jti and reject tamper/expiry/wrong-type', () => {
      const ownerId = 'fb:uid-m41-cookie-unit';
      const now = Date.now();
      const studioCookie = studioMod.signOwnerSessionCookie(ownerId, 'studio_session', 60_000, { nowMs: now });
      const verified = studioMod.verifyOwnerSessionCookie(studioCookie, 'studio_session', now + 1000);
      assert.ok(verified);
      assert.equal(verified.typ, 'studio_session');
      assert.equal(verified.ownerId, ownerId);
      assert.equal(verified.iat, now);
      assert.equal(verified.exp, now + 60_000);
      assert.equal(verified.epoch, 1);
      assert.ok(verified.jti.length >= 8);

      // Cross-type mismatch rejected
      assert.equal(studioMod.verifyOwnerSessionCookie(studioCookie, 'social_session', now + 1000), null);

      // Expired cookie rejected
      assert.equal(studioMod.verifyOwnerSessionCookie(studioCookie, 'studio_session', now + 61_000), null);

      // Tampered cookie rejected
      const [p, s] = studioCookie.split('.');
      assert.equal(studioMod.verifyOwnerSessionCookie(`${p}.${s}X`, 'studio_session', now + 1000), null);
    });

    await test('M4.1-1b: global logout revokes Studio & Social cookies and survives server restart', async () => {
      const rLogin = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Authorization: `Bearer ${TOKEN_USER_A}`,
        },
      });
      assert.equal(rLogin.status, 200);
      const setCookies = typeof rLogin.headers.getSetCookie === 'function' ? rLogin.headers.getSetCookie() : [];
      const studioCookieVal = extractCookieValue(setCookies, 'jarvis_studio_sid');
      assert.ok(studioCookieVal, 'Expected Bearer request to mint jarvis_studio_sid cookie');

      const socialCookieVal = studioMod.signOwnerSessionCookie('fb:uid-m41-user-a', 'social_session');
      assert.ok(studioMod.verifyOwnerSessionCookie(socialCookieVal, 'social_session'));

      // Cookie works before logout
      const beforeLogout = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Cookie: `jarvis_studio_sid=${encodeURIComponent(studioCookieVal!)}`,
        },
      });
      assert.equal(beforeLogout.status, 200);

      // Global logout revokes sessions persistently
      const logoutRes = await realFetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `jarvis_studio_sid=${encodeURIComponent(studioCookieVal!)}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(logoutRes.status, 200);

      // Old Studio cookie rejected immediately
      const afterLogout = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Cookie: `jarvis_studio_sid=${encodeURIComponent(studioCookieVal!)}`,
        },
      });
      assert.equal(afterLogout.status, 401);

      // Old Social cookie also rejected
      assert.equal(studioMod.verifyOwnerSessionCookie(socialCookieVal, 'social_session'), null);

      // Simulate server restart by closing & reopening SQLite store handle
      studioMod.setSessionRevocationDbPathForTest(null);
      studioMod.setSessionRevocationDbPathForTest(sessionDbPath);

      const afterRestart = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Cookie: `jarvis_studio_sid=${encodeURIComponent(studioCookieVal!)}`,
        },
      });
      assert.equal(afterRestart.status, 401);

      // Verify persistent row across independent SQLite reader instance
      const sqlite = nodeRequire('node:sqlite') as {
        DatabaseSync: new (p: string) => {
          prepare: (s: string) => { get: (...a: unknown[]) => { session_epoch: number } | undefined };
          close: () => void;
        };
      };
      const peerDb = new sqlite.DatabaseSync(sessionDbPath);
      const row = peerDb
        .prepare('SELECT session_epoch FROM owner_session_revocations WHERE owner_id = ?')
        .get('fb:uid-m41-user-a');
      peerDb.close();
      assert.ok(row && row.session_epoch >= 2);

      // Re-login mints fresh epoch cookie that succeeds
      const rRelogin = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Authorization: `Bearer ${TOKEN_USER_A}`,
        },
      });
      assert.equal(rRelogin.status, 200);
      const newCookies = typeof rRelogin.headers.getSetCookie === 'function' ? rRelogin.headers.getSetCookie() : [];
      const newStudioCookieVal = extractCookieValue(newCookies, 'jarvis_studio_sid');
      assert.ok(newStudioCookieVal && newStudioCookieVal !== studioCookieVal);
      const withNewCookie = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Cookie: `jarvis_studio_sid=${encodeURIComponent(newStudioCookieVal!)}`,
        },
      });
      assert.equal(withNewCookie.status, 200);
    });

    await test('M4.1-1c: account deletion persists 30d revocation across restarts and rejects prior cookies & cached Bearer', async () => {
      const targetOwner = 'fb:uid-m41-delete-user';
      const issuedStudio = studioMod.signOwnerSessionCookie(targetOwner, 'studio_session');
      const issuedSocial = studioMod.signOwnerSessionCookie(targetOwner, 'social_session');

      // Seed usage for Item 4 verification too
      studioMod.setStudioUsageForTest(targetOwner, {
        dayUtc: new Date().toISOString().slice(0, 10),
        estimatedUsd: 3.5,
        videoClips: 2,
        images: 4,
        voiceovers: 1,
      });
      assert.ok(studioMod.getStudioUsageForTest(targetOwner));

      const delRes = await realFetch(`${baseUrl}/api/account/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TOKEN_USER_DELETE}`,
        },
        body: JSON.stringify({ confirmPhrase: 'DELETE' }),
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { ok: boolean; steps: Array<{ step: string; status: string }> };
      assert.equal(delBody.ok, true);
      assert.ok(delBody.steps.some((s) => s.step === 'session_revocation' && s.status === 'completed'));

      // Item 4: studioUsageByOwner cleared on deletion
      assert.equal(studioMod.getStudioUsageForTest(targetOwner), null);

      // Reopen DB (simulate restart)
      studioMod.setSessionRevocationDbPathForTest(null);
      studioMod.setSessionRevocationDbPathForTest(sessionDbPath);

      // Prior cookies rejected immediately and still rejected 29 days later (within 30d TTL retention)
      assert.equal(studioMod.verifyOwnerSessionCookie(issuedStudio, 'studio_session'), null);
      assert.equal(studioMod.verifyOwnerSessionCookie(issuedSocial, 'social_session'), null);
      const revState = studioMod.getOwnerSessionRevocationState(targetOwner);
      assert.ok(revState && revState.deletedAtMs !== null);
      assert.ok(revState.retainUntilMs >= Date.now() + 29 * 24 * 60 * 60 * 1000);
      const after29Days = Date.now() + 29 * 24 * 60 * 60 * 1000;
      assert.ok(studioMod.isOwnerSessionDeleted(targetOwner, after29Days));
      assert.equal(studioMod.verifyOwnerSessionCookie(issuedSocial, 'social_session', after29Days), null);

      // Cached or stale Bearer token for deleted account also rejected
      const staleBearer = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: {
          Authorization: `Bearer ${TOKEN_USER_DELETE}`,
        },
      });
      assert.equal(staleBearer.status, 401);
    });

    // -------------------------------------------------------------------------
    // ITEM 3: Capability Catalog Authentication & Visible Stats
    // -------------------------------------------------------------------------
    await test('M4.1-3: GET /api/jarvis/capabilities requires auth, filters admin stats, and blocks non-owner admin access', async () => {
      const unauth = await realFetch(`${baseUrl}/api/jarvis/capabilities`);
      assert.equal(unauth.status, 401);

      const unauthSingle = await realFetch(`${baseUrl}/api/jarvis/capabilities/create_task`);
      assert.equal(unauthSingle.status, 401);

      // Ordinary authenticated user: visible only, stats match visibleCaps (no hidden admin counts leaked)
      const userRes = await realFetch(`${baseUrl}/api/jarvis/capabilities`, {
        headers: { Authorization: `Bearer ${TOKEN_USER_A}` },
      });
      assert.equal(userRes.status, 200);
      const userData = (await userRes.json()) as {
        capabilities: Array<{ id: string; module: string }>;
        stats: { total: number; byModule: Record<string, number> };
      };
      assert.equal(userData.stats.total, userData.capabilities.length);
      assert.equal(userData.capabilities.some((c) => c.id === 'admin.platform.health'), false);
      assert.equal(userData.stats.byModule.admin ?? 0, userData.capabilities.filter((c) => c.module === 'admin').length);

      // Ordinary user blocked from platform-owner capability detail
      const forbiddenSingle = await realFetch(`${baseUrl}/api/jarvis/capabilities/admin.platform.health`, {
        headers: { Authorization: `Bearer ${TOKEN_USER_A}` },
      });
      assert.equal(forbiddenSingle.status, 403);

      // Platform owner sees admin capabilities and matching stats
      const ownerRes = await realFetch(`${baseUrl}/api/jarvis/capabilities`, {
        headers: { Authorization: `Bearer ${TOKEN_PLATFORM_OWNER}` },
      });
      assert.equal(ownerRes.status, 200);
      const ownerData = (await ownerRes.json()) as {
        capabilities: Array<{ id: string; module: string }>;
        stats: { total: number; byModule: Record<string, number> };
      };
      assert.equal(ownerData.stats.total, ownerData.capabilities.length);
      assert.ok(ownerData.capabilities.some((c) => c.id === 'admin.platform.health'));
      assert.ok(ownerData.stats.total > userData.stats.total);
    });

    // -------------------------------------------------------------------------
    // ITEM 5: Per-request getEffectiveModel() BYOK isolation
    // -------------------------------------------------------------------------
    await test('M4.1-5: getEffectiveModel respects per-request env fallback policy', () => {
      process.env.AI_PROVIDER = 'openai';
      process.env.AI_MODEL = 'gpt-4.1-platform-secret-default';

      const makeReq = (ownerId: string) => {
        const r = { headers: { host: 'app.jarvis.example' } } as unknown as ExpressRequest;
        byokMod.setRequestByokOwner(r, ownerId);
        return r;
      };

      const ordinaryOwner = 'fb:uid-m41-user-a';
      const ordinaryReq = makeReq(ordinaryOwner);
      byokMod.writeAccountVault(ordinaryOwner, {
        keys: { openai: 'sk-user-a-own-key' },
        models: {},
        updatedAt: Date.now(),
      });
      const ordinaryCfg = byokMod.getActiveTextProviderConfig(ordinaryReq);
      assert.ok(ordinaryCfg);
      assert.equal(ordinaryCfg.provider, 'openai');
      assert.equal(ordinaryCfg.model, byokMod.DEFAULT_MODELS.openai, 'Ordinary BYOK user must not inherit AI_MODEL env default');

      const ownerReq = makeReq('fb:owner-platform-1');
      byokMod.writeAccountVault('fb:owner-platform-1', {
        keys: {},
        models: {},
        activeTextProvider: 'openai',
        updatedAt: Date.now(),
      });
      const ownerCfg = byokMod.getActiveTextProviderConfig(ownerReq);
      assert.ok(ownerCfg);
      assert.equal(ownerCfg.provider, 'openai');
      assert.equal(ownerCfg.model, 'gpt-4.1-platform-secret-default', 'Platform owner should keep AI_MODEL env default');
    });

    // -------------------------------------------------------------------------
    // ITEM 2 & 4: Web & Android Account Switching & Preference Cleanup
    // -------------------------------------------------------------------------
    await test('M4.1-2&4: UID transition detection, namespaced Studio draft keys, deletion pref cleanup, and Android reset contract', () => {
      assert.equal(cleanupMod.shouldResetWorkspaceOnUidTransition(null, 'uidA'), false);
      assert.equal(cleanupMod.shouldResetWorkspaceOnUidTransition('uidA', 'uidA'), false);
      assert.equal(cleanupMod.shouldResetWorkspaceOnUidTransition('uidA', 'uidB'), true);
      assert.equal(cleanupMod.shouldResetWorkspaceOnUidTransition('uidA', null), true);

      const draftKeyA = cleanupMod.getStudioDraftStorageKey('uid-a');
      const draftKeyB = cleanupMod.getStudioDraftStorageKey('uid-b');
      assert.notEqual(draftKeyA, draftKeyB);

      const mockLocalMap = new Map<string, string>([
        [draftKeyA, '{"title":"A"}'],
        [draftKeyB, '{"title":"B"}'],
        ['jarvis_video_studio_draft_v1', '{"title":"legacy"}'],
        ['jarvis_sidebar_collapsed', '1'],
        ['jarvis_first_run_completed_v1', 'true'],
        ['jarvis_hands_run_policy_v1', 'approve'],
        ['jarvis_hands_speed_v1', 'precise'],
        ['jarvis_hands_saved_bridge_url_v2', 'ws://127.0.0.1:9999'],
        ['jarvis_hands_saved_bridge_v1', 'legacy'],
        ['jarvis_global_non_user_setting', 'keep-me'],
      ]);
      const mockSessionMap = new Map<string, string>([
        ['jarvis_rolling_summary', 'User A private summary'],
      ]);
      const wrapMap = (m: Map<string, string>) => ({
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => {
          m.set(k, v);
        },
        removeItem: (k: string) => {
          m.delete(k);
        },
      });

      cleanupMod.clearWebAccountDeletionPreferences('uid-a', {
        local: wrapMap(mockLocalMap),
        session: wrapMap(mockSessionMap),
      });

      assert.equal(mockLocalMap.has(draftKeyA), false);
      assert.equal(mockLocalMap.has('jarvis_video_studio_draft_v1'), false);
      assert.equal(mockLocalMap.has('jarvis_sidebar_collapsed'), false);
      assert.equal(mockLocalMap.has('jarvis_first_run_completed_v1'), false);
      assert.equal(mockLocalMap.has('jarvis_hands_run_policy_v1'), false);
      assert.equal(mockLocalMap.has('jarvis_hands_speed_v1'), false);
      assert.equal(mockLocalMap.has('jarvis_hands_saved_bridge_url_v2'), false);
      assert.equal(mockLocalMap.has('jarvis_hands_saved_bridge_v1'), false);
      assert.equal(mockSessionMap.has('jarvis_rolling_summary'), false);
      assert.equal(mockLocalMap.get(draftKeyB), '{"title":"B"}', 'Other user Studio draft must remain intact');
      assert.equal(mockLocalMap.get('jarvis_global_non_user_setting'), 'keep-me', 'Non-user global settings untouched');

      // Check Android ViewModel switching reset helper
      const androidVmSrc = fs.readFileSync(
        path.join(originalCwd, 'android/app/src/main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt'),
        'utf8'
      );
      assert.ok(androidVmSrc.includes('buildResetUserScopedState('));
      assert.ok(androidVmSrc.includes('val switchingAccounts = previousUid != null && previousUid != user.uid'));
      assert.ok(androidVmSrc.includes('intelligence = IntelligenceStatusSnapshot()'));
      assert.ok(androidVmSrc.includes('settings = JarvisUserSettings()'));
    });

    // -------------------------------------------------------------------------
    // ITEM 6: Authenticated Media Playback & Downloads
    // -------------------------------------------------------------------------
    await test('M4.1-6: AuthenticatedMediaCache deduplicates, passes Bearer auth, revokes on release/unmount, handles 401, and avoids raw media URLs in TSX', async () => {
      assert.equal(mediaMod.isProtectedJarvisMediaUrl('/api/media/jobs/123/files/out.mp4'), true);
      assert.equal(mediaMod.isProtectedJarvisMediaUrl('/api/studio/jobs/abc/files/clip.mp4'), true);
      assert.equal(mediaMod.isProtectedJarvisMediaUrl('https://firebasestorage.googleapis.com/v0/b/a/o/b'), false);
      assert.equal(mediaMod.isProtectedJarvisMediaUrl('data:image/png;base64,AAAA'), false);
      assert.equal(mediaMod.isProtectedJarvisMediaUrl('blob:https://app.local/1'), false);

      let fetchCalls = 0;
      const seenAuthHeaders: string[] = [];
      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      let objCounter = 0;

      const cache = new mediaMod.AuthenticatedMediaCache({
        getHeaders: async () => ({ Authorization: 'Bearer test-firebase-jwt' }),
        fetchFn: (async (_url, init) => {
          fetchCalls += 1;
          const h = init?.headers as Record<string, string>;
          seenAuthHeaders.push(h?.Authorization || '');
          assert.equal(init?.credentials, 'include');
          return new Response(new Blob(['video-bytes'], { type: 'video/mp4' }), { status: 200 });
        }) as typeof fetch,
        createObjectUrl: () => {
          const u = `blob:test/${++objCounter}`;
          createdUrls.push(u);
          return u;
        },
        revokeObjectUrl: (u: string) => {
          revokedUrls.push(u);
        },
      });

      const snapshotsA: Array<{ src: string | null; loading: boolean; error: string | null }> = [];
      const snapshotsB: Array<{ src: string | null; loading: boolean; error: string | null }> = [];
      const releaseA = cache.acquire('/api/studio/jobs/j1/files/f1.mp4', (s) => snapshotsA.push(s));
      const releaseB = cache.acquire('/api/studio/jobs/j1/files/f1.mp4', (s) => snapshotsB.push(s));
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(fetchCalls, 1, 'Concurrent consumers should share one authenticated fetch');
      assert.deepEqual(seenAuthHeaders, ['Bearer test-firebase-jwt']);
      assert.equal(snapshotsA.at(-1)?.src, 'blob:test/1');
      assert.equal(snapshotsB.at(-1)?.src, 'blob:test/1');
      assert.equal(revokedUrls.length, 0);

      // Releasing only A keeps blob alive for B
      releaseA();
      assert.equal(revokedUrls.length, 0);
      assert.equal(cache.getActiveEntryCount(), 1);

      // Releasing B revokes blob URL and frees cache entry
      releaseB();
      assert.deepEqual(revokedUrls, ['blob:test/1']);
      assert.equal(cache.getActiveEntryCount(), 0);

      // 401/403 failure test
      const errCache = new mediaMod.AuthenticatedMediaCache({
        getHeaders: async () => ({ Authorization: 'Bearer expired' }),
        fetchFn: (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch,
        createObjectUrl: () => 'blob:should-not-create',
        revokeObjectUrl: () => {},
      });
      const errSnaps: Array<{ src: string | null; loading: boolean; error: string | null }> = [];
      const relErr = errCache.acquire('/api/media/jobs/j1/files/out.mp4', (s) => errSnaps.push(s));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(errSnaps.at(-1)?.src, null);
      assert.equal(errSnaps.at(-1)?.loading, false);
      assert.match(errSnaps.at(-1)?.error || '', /Authentication required/i);
      relErr();

      // Authenticated download creates temp blob URL without token in URL and revokes it
      let downloadedUrl = '';
      let downloadedName = '';
      const dlRevoked: string[] = [];
      await mediaMod.downloadAuthenticatedMedia('/api/media/jobs/j1/files/final.mp4', 'final.mp4', {
        revokeDelayMs: 0,
        deps: {
          getHeaders: async () => ({ Authorization: 'Bearer dl-jwt' }),
          fetchFn: (async (u, init) => {
            assert.equal(String(u), '/api/media/jobs/j1/files/final.mp4');
            assert.equal((init?.headers as Record<string, string>)?.Authorization, 'Bearer dl-jwt');
            return new Response(new Blob(['mp4'], { type: 'video/mp4' }), { status: 200 });
          }) as typeof fetch,
          createObjectUrl: () => 'blob:test-download/1',
          revokeObjectUrl: (u: string) => {
            dlRevoked.push(u);
          },
        },
        triggerAnchorDownload: (objUrl: string, fName: string) => {
          downloadedUrl = objUrl;
          downloadedName = fName;
        },
      });
      assert.equal(downloadedUrl, 'blob:test-download/1');
      assert.equal(downloadedName, 'final.mp4');
      assert.equal(downloadedUrl.includes('dl-jwt'), false);
      assert.deepEqual(dlRevoked, ['blob:test-download/1']);

      // Static assertion that MediaIntelligencePanel & VideoProductionStudio have zero raw <video|audio|img src={...downloadUrl/outputUrl}> or <a href={...downloadUrl/outputUrl}>
      for (const relPath of [
        'src/components/social/MediaIntelligencePanel.tsx',
        'src/components/social/VideoProductionStudio.tsx',
      ]) {
        const src = fs.readFileSync(path.join(originalCwd, relPath), 'utf8');
        assert.equal(/<(video|audio|img)\s+[^>]*src=\{[^}]*(downloadUrl|outputUrl)/.test(src), false, `Raw media tag remains in ${relPath}`);
        assert.equal(/<a\s+[^>]*href=\{[^}]*(downloadUrl|outputUrl)/.test(src), false, `Raw download anchor remains in ${relPath}`);
      }
    });
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    studioMod.setSessionRevocationDbPathForTest(null);
    process.chdir(originalCwd);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log(`\nStage M4.1 summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.chdir(originalCwd);
  fs.rmSync(tempRoot, { recursive: true, force: true });
  process.exit(1);
});
