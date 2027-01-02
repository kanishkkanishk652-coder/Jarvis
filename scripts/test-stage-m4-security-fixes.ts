import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Request as ExpressRequest } from 'express';

process.env.JARVIS_SKIP_AUTO_LISTEN = '1';
process.env.JARVIS_DISABLE_TELEMETRY_PERSIST = 'true';
process.env.NODE_ENV = 'production';
process.env.JARVIS_PLATFORM_OWNER_UIDS = 'owner-platform-1';
process.env.JARVIS_BYOK_SECRET = 'm4-test-byok-secret-key';
process.env.JARVIS_BYOK_STRICT_PROD = 'true';
process.env.GEMINI_API_KEY = 'shared-plat-gemini-key-do-not-leak';
process.env.RUNWAYML_API_SECRET = 'shared-plat-runway-key-do-not-leak';
process.env.LUMAAI_API_KEY = 'shared-plat-luma-key-do-not-leak';
process.env.ELEVENLABS_API_KEY = 'shared-plat-eleven-key-do-not-leak';

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m4-test-'));
const firebaseCfgSrc = path.join(originalCwd, 'firebase-applet-config.json');
if (fs.existsSync(firebaseCfgSrc)) {
  fs.copyFileSync(firebaseCfgSrc, path.join(tempRoot, 'firebase-applet-config.json'));
}
process.chdir(tempRoot);

const realFetch = globalThis.fetch.bind(globalThis);
const MOCK_USERS: Record<
  string,
  { localId: string; emailVerified: boolean; disabled?: boolean; providerUserInfo?: Array<{ providerId: string }> }
> = {
  'token-user-a': {
    localId: 'uid-user-a',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'password' }],
  },
  'token-user-b': {
    localId: 'uid-user-b',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'google.com' }],
  },
  'token-platform-owner': {
    localId: 'owner-platform-1',
    emailVerified: true,
    disabled: false,
    providerUserInfo: [{ providerId: 'google.com' }],
  },
};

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

function signSessionCookie(name: string, val: string): string {
  const secret = process.env.JARVIS_SESSION_SECRET || process.env.GEMINI_API_KEY || 'jarvis-studio-session-key';
  const sig = crypto.createHmac('sha256', secret).update(val).digest('hex').slice(0, 16);
  return `${name}=${encodeURIComponent(`${val}.${sig}`)}`;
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
  const {
    isLoopbackHostHeader,
    isEnvFallbackAllowedForRequest,
    writeAccountVault,
  } = await import(path.join(originalCwd, 'server-byok.ts'));
  const {
    __createMediaJobForTest,
    __getMediaJobForTest,
    purgeMediaJobsForOwner,
  } = await import(path.join(originalCwd, 'server-media-engine.ts'));
  const {
    runOwnerAccountDeletionCleanup,
  } = await import(path.join(originalCwd, 'server-account-lifecycle.ts')) as typeof import('../server-account-lifecycle.ts');

  await serverMod.serverInitReady;
  const srv: http.Server = await new Promise((resolve) => {
    const s = serverMod.app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // FIX 1: Studio Engine Authentication & BYOK isolation
    await test('Fix 1a: Studio routes reject unauthenticated & st:* cookies and never mint st:* cookies', async () => {
      const studioRoutes: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/studio/providers' },
        { method: 'POST', path: '/api/studio/estimate-cost', body: { provider: 'google_veo_31' } },
        { method: 'POST', path: '/api/studio/plan', body: { idea: 'Launch reel' } },
        { method: 'POST', path: '/api/studio/subtitles', body: { scenes: [] } },
        { method: 'POST', path: '/api/studio/scene-image', body: { confirmed: true, prompt: 'test' } },
        { method: 'POST', path: '/api/studio/generate-scene', body: { confirmed: true } },
        { method: 'POST', path: '/api/studio/voiceover', body: { confirmed: true } },
        { method: 'POST', path: '/api/studio/assemble', body: { confirmed: true } },
      ];

      for (const r of studioRoutes) {
        const res = await realFetch(`${baseUrl}${r.path}`, {
          method: r.method,
          headers: r.body ? { 'Content-Type': 'application/json' } : undefined,
          body: r.body ? JSON.stringify(r.body) : undefined,
        });
        assert.equal(res.status, 401, `Unauth ${r.method} ${r.path} expected 401, got ${res.status}`);
        const setCookie = res.headers.get('set-cookie') || '';
        assert.ok(!setCookie.includes('st%3A') && !setCookie.includes('st:'), `Must not mint st:* cookie on ${r.path}`);

        const stCookieRes = await realFetch(`${baseUrl}${r.path}`, {
          method: r.method,
          headers: {
            Cookie: signSessionCookie('jarvis_studio_sid', 'st:anon-hijack-123'),
            ...(r.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: r.body ? JSON.stringify(r.body) : undefined,
        });
        assert.equal(stCookieRes.status, 401, `st:* cookie on ${r.method} ${r.path} expected 401, got ${stCookieRes.status}`);
      }
    });

    await test('Fix 1b: Studio routes route keys via server-byok.ts (ordinary users BYOK-only; platform owner keeps shared keys)', async () => {
      // Ordinary user A without BYOK key -> sees configured: false for all env keys
      const resA1 = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      assert.equal(resA1.status, 200);
      const dataA1 = (await resA1.json()) as {
        videoProviders: Array<{ id: string; configured: boolean }>;
        voiceProviders: Array<{ id: string; configured: boolean }>;
      };
      assert.ok(dataA1.videoProviders.every((p) => !p.configured), 'Ordinary user without BYOK must not use server video env keys');
      assert.ok(dataA1.voiceProviders.every((p) => !p.configured), 'Ordinary user without BYOK must not use server voice env keys');

      // Save personal Gemini BYOK key ONLY for user A
      writeAccountVault('fb:uid-user-a', {
        keys: { gemini: 'byok-user-a-gemini-key' },
        models: {},
        updatedAt: Date.now(),
      });

      const resA2 = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      const dataA2 = (await resA2.json()) as typeof dataA1;
      const veoA = dataA2.videoProviders.find((p) => p.id === 'google_veo_31');
      const runwayA = dataA2.videoProviders.find((p) => p.id === 'runway');
      const lumaA = dataA2.videoProviders.find((p) => p.id === 'luma');
      const gemTtsA = dataA2.voiceProviders.find((p) => p.id === 'gemini_tts');
      const elevenA = dataA2.voiceProviders.find((p) => p.id === 'elevenlabs');
      assert.equal(veoA?.configured, true, 'User A personal Gemini BYOK key must enable Gemini Studio video providers');
      assert.equal(gemTtsA?.configured, true, 'User A personal Gemini BYOK key must enable Gemini Studio TTS');
      assert.equal(runwayA?.configured, false, 'Runway env key must not leak to ordinary user A');
      assert.equal(lumaA?.configured, false, 'Luma env key must not leak to ordinary user A');
      assert.equal(elevenA?.configured, false, 'ElevenLabs env key must not leak to ordinary user A');

      // Ordinary user B still sees configured: false
      const resB = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: { Authorization: 'Bearer token-user-b' },
      });
      const dataB = (await resB.json()) as typeof dataA1;
      assert.ok(dataB.videoProviders.every((p) => !p.configured), 'User A BYOK must stay isolated from user B');

      // Platform owner sees all shared server env keys
      const resOwner = await realFetch(`${baseUrl}/api/studio/providers`, {
        headers: { Authorization: 'Bearer token-platform-owner' },
      });
      const dataOwner = (await resOwner.json()) as typeof dataA1;
      assert.ok(dataOwner.videoProviders.every((p) => p.configured), 'Platform owner retains shared Studio video env keys');
      assert.ok(dataOwner.voiceProviders.every((p) => p.configured), 'Platform owner retains shared Studio voice env keys');

      // Authenticated POST /api/studio/subtitles & /api/studio/plan work (pass auth gate)
      const subRes = await realFetch(`${baseUrl}/api/studio/subtitles`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scenes: [{ title: 'Intro', durationSec: 3, voiceoverLine: 'Hello' }] }),
      });
      assert.equal(subRes.status, 200);

      const planRes = await realFetch(`${baseUrl}/api/studio/plan`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ idea: '' }),
      });
      assert.equal(planRes.status, 400, 'Authenticated empty plan triggers 400 validation, not 401');
    });

    // FIX 2: Control-Plane Auth Hardening
    await test('Fix 2: requireControlPlaneOwner rejects st:*, sess:*, and unauth in production while allowing verified Firebase users', async () => {
      const noAuth = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices`);
      assert.equal(noAuth.status, 401);

      const stCookie = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices`, {
        headers: { Cookie: signSessionCookie('jarvis_studio_sid', 'st:anon-cp-1') },
      });
      assert.equal(stCookie.status, 401);

      const sessCookie = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices`, {
        headers: { Cookie: signSessionCookie('jarvis_studio_sid', 'sess:anon-cp-2') },
      });
      assert.equal(sessCookie.status, 401);

      const validRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      assert.equal(validRes.status, 200);
    });

    // FIX 3: Five Unprotected AI Routes
    await test('Fix 3: All 5 AI routes enforce requireJarvisRouteOwner (401 unauth, non-401 when verified)', async () => {
      const fiveRoutes: Array<{ path: string; invalidBody: Record<string, unknown> }> = [
        { path: '/api/jarvis/website', invalidBody: {} },
        { path: '/api/jarvis/inspect-document', invalidBody: {} },
        { path: '/api/jarvis/memories/extract', invalidBody: { exchanges: [] } },
        { path: '/api/jarvis/workflows/compile', invalidBody: { events: [] } },
        { path: '/api/jarvis/workflows/verify-step', invalidBody: {} },
      ];

      for (const route of fiveRoutes) {
        const unauth = await realFetch(`${baseUrl}${route.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(route.invalidBody),
        });
        assert.equal(unauth.status, 401, `Expected 401 on unauthenticated ${route.path}, got ${unauth.status}`);

        const authRes = await realFetch(`${baseUrl}${route.path}`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(route.invalidBody),
        });
        assert.notEqual(authRes.status, 401, `Verified Firebase user should pass auth on ${route.path}`);
        assert.notEqual(authRes.status, 403, `Verified Firebase user should not hit 403 on ${route.path}`);
      }
    });

    // FIX 4: Media Engine Auth & Owner-Scoped Temp Job Cleanup
    await test('Fix 4: Media Engine enforces verified auth, rejects ms-* cookies, and purges only deleted owner jobs on deletion', async () => {
      const mediaNoAuth = await realFetch(`${baseUrl}/api/media/capabilities`);
      assert.equal(mediaNoAuth.status, 401);
      assert.ok(!(mediaNoAuth.headers.get('set-cookie') || '').includes('jarvis_media_sid'));

      const mediaAnonCookie = await realFetch(`${baseUrl}/api/media/capabilities`, {
        headers: { Cookie: 'jarvis_media_sid=ms-forged-1234' },
      });
      assert.equal(mediaAnonCookie.status, 401);

      const mediaInspectAnon = await realFetch(`${baseUrl}/api/media/inspect`, {
        method: 'POST',
        headers: { Cookie: 'jarvis_media_sid=ms-forged-1234', 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('test'),
      });
      assert.equal(mediaInspectAnon.status, 401);

      const mediaAuth = await realFetch(`${baseUrl}/api/media/capabilities`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      assert.equal(mediaAuth.status, 200);

      // Seed active media jobs for two users and verify account deletion removes only target owner's job/dir
      const mediaJobsRoot = path.resolve(os.tmpdir(), 'jarvis-media-jobs');
      const jobIdA = `m4testa_${Date.now()}`;
      const jobIdB = `m4testb_${Date.now()}`;
      const dirA = path.join(mediaJobsRoot, jobIdA);
      const dirB = path.join(mediaJobsRoot, jobIdB);
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      const srcA = path.join(dirA, 'user-a.mp4');
      const srcB = path.join(dirB, 'user-b.mp4');
      fs.writeFileSync(srcA, 'stub-a');
      fs.writeFileSync(srcB, 'stub-b');

      __createMediaJobForTest({
        jobId: jobIdA,
        ownerId: 'fb:uid-user-a',
        dirPath: dirA,
        sourcePath: srcA,
        sourceFileName: 'user-a.mp4',
        sourceSizeBytes: 6,
        sourceSha256: 'sha-a',
        createdAtMs: Date.now(),
        outputs: new Map(),
      });
      __createMediaJobForTest({
        jobId: jobIdB,
        ownerId: 'fb:uid-user-b',
        dirPath: dirB,
        sourcePath: srcB,
        sourceFileName: 'user-b.mp4',
        sourceSizeBytes: 6,
        sourceSha256: 'sha-b',
        createdAtMs: Date.now(),
        outputs: new Map(),
      });
      assert.ok(fs.existsSync(dirA));
      assert.ok(fs.existsSync(dirB));

      const noop = () => ({ removed: 0 });
      const cleanupReport = await runOwnerAccountDeletionCleanup(
        'fb:uid-user-a',
        {
          purgeSupervisorTasks: noop,
          purgeControlPlane: noop,
          purgeSocialOAuth: noop,
          purgePushTokens: noop,
          purgeByokVault: noop,
          purgePublishing: noop,
          purgeHands: noop,
          purgeAdminOps: noop,
          purgeBrowserCdp: noop,
          purgePerception: noop,
          purgeAiState: noop,
          purgeStudioJobs: noop,
          purgeMediaJobs: (oid: string) => purgeMediaJobsForOwner(oid),
          evictTokenCaches: noop,
        },
        { retentionDays: 90 }
      );
      assert.equal(cleanupReport.ok, true);
      const mediaStep = cleanupReport.steps.find((s) => s.step === 'media_temp_jobs');
      assert.equal(mediaStep?.status, 'completed');
      assert.equal(__getMediaJobForTest(jobIdA), undefined);
      assert.equal(fs.existsSync(dirA), false, 'User A temp media dir must be removed');
      assert.ok(__getMediaJobForTest(jobIdB), 'User B active media job must stay untouched');
      assert.equal(fs.existsSync(dirB), true, 'User B temp media dir must stay untouched');

      // Idempotent repeat call
      const repeat = purgeMediaJobsForOwner('fb:uid-user-a');
      assert.equal(repeat.removedJobs, 0);
      purgeMediaJobsForOwner('fb:uid-user-b');
    });

    // FIX 5: Loopback Host Header & Forwarded Spoofing Security
    await test('Fix 5: Loopback bypass rejects spoofed Host, X-Forwarded-*, non-loopback sockets, and production runtime', async () => {
      const savedNodeEnv = process.env.NODE_ENV;
      const savedBypass = process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS;
      const savedKService = process.env.K_SERVICE;

      const mkReq = (headers: Record<string, string>, remoteAddress: string) =>
        ({
          headers,
          socket: { remoteAddress },
        }) as unknown as ExpressRequest;

      try {
        // 1. Production blocks loopback fallback even if bypass flag is set
        process.env.NODE_ENV = 'production';
        process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = 'true';
        const genuineLoopback = mkReq({ host: 'localhost:3000' }, '127.0.0.1');
        assert.equal(isLoopbackHostHeader(genuineLoopback), false);
        assert.equal(isEnvFallbackAllowedForRequest(genuineLoopback), false);

        // 2. Development (non-Cloud-Run) + explicit bypass + genuine loopback + clean headers -> allowed
        process.env.NODE_ENV = 'development';
        delete process.env.K_SERVICE;
        process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = 'true';
        assert.equal(isLoopbackHostHeader(genuineLoopback), true);
        assert.equal(isLoopbackHostHeader(mkReq({ host: '127.0.0.1:3000' }, '::1')), true);
        assert.equal(isLoopbackHostHeader(mkReq({ host: '[::1]:3000' }, '::ffff:127.0.0.1')), true);

        // 3. Spoofed Host header on non-loopback remote socket -> rejected
        const spoofedHostRemoteSocket = mkReq({ host: 'localhost:3000' }, '203.0.113.42');
        assert.equal(isLoopbackHostHeader(spoofedHostRemoteSocket), false);
        assert.equal(isEnvFallbackAllowedForRequest(spoofedHostRemoteSocket), false);

        // 4. Forwarded headers on loopback socket (reverse-proxy / spoofing attempt) -> rejected
        const forwardedHost = mkReq({ host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000' }, '127.0.0.1');
        const forwardedFor = mkReq({ host: 'localhost:3000', 'x-forwarded-for': '203.0.113.42' }, '127.0.0.1');
        assert.equal(isLoopbackHostHeader(forwardedHost), false);
        assert.equal(isLoopbackHostHeader(forwardedFor), false);

        // 5. Bypass flag false -> rejected even on loopback socket
        process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = 'false';
        assert.equal(isLoopbackHostHeader(genuineLoopback), false);
        assert.equal(isEnvFallbackAllowedForRequest(genuineLoopback), false);
      } finally {
        process.env.NODE_ENV = savedNodeEnv;
        if (savedBypass === undefined) delete process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS;
        else process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = savedBypass;
        if (savedKService === undefined) delete process.env.K_SERVICE;
        else process.env.K_SERVICE = savedKService;
      }
    });

    // FIX 6: Android Firebase Storage Cleanup Contract Verification
    await test('Fix 6: Android account deletion validates owner Storage paths and deletes Storage before mediaAssets Firestore docs', () => {
      const firestoreRepoSrc = fs.readFileSync(
        path.join(originalCwd, 'android/app/src/main/java/com/jarvis/commandcenter/data/FirestoreSyncRepository.kt'),
        'utf8'
      );
      const authRepoSrc = fs.readFileSync(
        path.join(originalCwd, 'android/app/src/main/java/com/jarvis/commandcenter/data/AuthRepository.kt'),
        'utf8'
      );
      assert.ok(authRepoSrc.includes('fun validateOwnerMediaStoragePath('));
      assert.ok(firestoreRepoSrc.includes('FirebaseStorage'));
      assert.ok(firestoreRepoSrc.includes('AccountLifecycleRules.validateOwnerMediaStoragePath(uid, rawStoragePath)'));
      assert.ok(firestoreRepoSrc.includes('StorageException.ERROR_OBJECT_NOT_FOUND'));

      const storageDeletePos = firestoreRepoSrc.indexOf('storage.reference.child(safePath).delete().await()');
      const batchDeletePos = firestoreRepoSrc.indexOf('batch.delete(d.reference)');
      assert.ok(storageDeletePos > 0 && batchDeletePos > storageDeletePos, 'Storage delete must precede Firestore doc deletion');
    });
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    globalThis.fetch = realFetch;
    try {
      process.chdir(originalCwd);
    } catch {
      // ignore
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log(`\nStage M4 Security Fixes Test Summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
