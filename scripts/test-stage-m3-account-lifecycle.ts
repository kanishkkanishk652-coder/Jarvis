import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';

process.env.JARVIS_DISABLE_TELEMETRY_PERSIST = 'true';
process.env.NODE_ENV = 'production';
process.env.JARVIS_PLATFORM_OWNER_UIDS = 'owner-platform-1';
process.env.JARVIS_AUDIT_RETENTION_DAYS = '90';
process.env.JARVIS_REAUTH_MAX_AGE_SEC = '300';

// Redirect all local vault/disk paths into an isolated temp directory before importing server modules.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m3-test-'));
const originalCwd = process.cwd();
const testTelemetryPath = path.join(originalCwd, 'data', 'jarvis_ai_telemetry.json');
const telemetryBefore = fs.existsSync(testTelemetryPath)
  ? fs.readFileSync(testTelemetryPath, 'utf8')
  : null;

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeMockRes() {
  const headers: Record<string, string | string[]> = {};
  let statusCode = 200;
  let body: unknown = undefined;
  const clearedCookies: string[] = [];
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      body = data;
      return res;
    },
    setHeader(k: string, v: string | string[]) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    cookie() {
      return res;
    },
    clearCookie(name: string) {
      clearedCookies.push(name);
      return res;
    },
    headersSent: false,
  } as unknown as ExpressResponse;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
    getClearedCookies: () => clearedCookies,
  };
}

function makeMockReq(opts: {
  headers?: Record<string, string>;
  method?: string;
  body?: Record<string, unknown>;
  params?: Record<string, string>;
  query?: Record<string, string>;
} = {}): ExpressRequest {
  return {
    headers: { host: 'localhost:3000', ...(opts.headers || {}) },
    method: opts.method || 'GET',
    body: opts.body || {},
    params: opts.params || {},
    query: opts.query || {},
    protocol: 'https',
    secure: true,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as ExpressRequest;
}

async function run() {
  let passed = 0;
  let failed = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => {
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

  // Switch cwd briefly so disk-persisted vaults in server-byok/fcm stay inside tempRoot if touched.
  const firebaseCfgSrc = path.join(originalCwd, 'firebase-applet-config.json');
  if (fs.existsSync(firebaseCfgSrc)) {
    fs.copyFileSync(firebaseCfgSrc, path.join(tempRoot, 'firebase-applet-config.json'));
  }

  const {
    verifyStudioFirebaseTokenDetails,
    verifyStudioFirebaseBearer,
    isRecentAuthTime,
    isPlatformOwner,
    evictStudioTokenFromCache,
    clearStudioOwnerCookie,
  } = await import('../server-studio-engine.ts');
  const {
    clearSocialOwnerCookie,
    registerSocialOAuthRoutes,
    purgeSocialAccountsForOwner,
  } = await import('../server-social-oauth.ts');
  const {
    initPublishingStorage,
    saveVariantRecord,
    listVariantsForOwner,
    saveJobRecord,
    listJobsForOwner,
    purgePublishingDataForOwner,
    runWorkerTick,
    registerPublishingEngineRoutes,
  } = await import('../server-publishing-engine.ts');
  const {
    __configureHandsRegistryForTests,
    compileSkillMetadata,
    upsertSkillSync,
    recordExecutionHistorySync,
    listSkillsSync,
    listExecutionHistorySync,
    purgeHandsDataForOwner,
  } = await import('../server-hands-engine.ts');
  const {
    registerPushToken,
    listPushRegisteredDeviceIds,
    purgePushTokensForOwner,
    __resetPushStoreForTests,
  } = await import('../server-fcm.ts');
  const {
    writeAccountVault,
    readAccountVault,
    deleteAccountVault,
  } = await import('../server-byok.ts');
  const { TaskSupervisor } = await import('../server-task-supervisor.ts');
  const { ControlPlaneEngine } = await import('../server-control-plane.ts');
  const { AdminOpsEngine } = await import('../server-admin-ops.ts');
  const { CapabilityRegistry } = await import('../server-capability-registry.ts');
  const {
    recordAiCallSuccess,
    recordCircuitFailure,
    hasOwnerTelemetryActivity,
    hasOwnerCircuitActivity,
    purgeOwnerAiState,
  } = await import('../server-ai-router.ts');
  const { UnifiedPerceptionEngine } = await import('../server-perception-engine.ts');
  const {
    getConfiguredAuditRetentionDays,
    runOwnerAccountDeletionCleanup,
  } = await import('../server-account-lifecycle.ts');

  const originalFetch = globalThis.fetch;
  const mockUsers = new Map<
    string,
    { localId: string; emailVerified: boolean; disabled?: boolean; providerUserInfo: Array<{ providerId: string }> }
  >();
  let fetchCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('identitytoolkit.googleapis.com') && urlStr.includes('accounts:lookup')) {
      fetchCalls += 1;
      const parsed = JSON.parse(String(init?.body || '{}')) as { idToken?: string };
      const token = String(parsed.idToken || '');
      const u = mockUsers.get(token);
      if (!u) {
        return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ users: [u] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. Token verification, emailVerified, disabled, providerIds, cache eviction
    await test('1. Verifies email/password & Google users, enforces emailVerified & disabled, and supports cache eviction', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const tokVerifiedPass = makeUnsignedJwt({ auth_time: nowSec - 10, sub: 'uid-pass-ok' });
      const tokVerifiedGoogle = makeUnsignedJwt({ auth_time: nowSec - 5, sub: 'uid-goog-ok' });
      const tokUnverified = makeUnsignedJwt({ auth_time: nowSec - 5, sub: 'uid-unverified' });
      const tokDisabled = makeUnsignedJwt({ auth_time: nowSec - 5, sub: 'uid-disabled' });

      mockUsers.set(tokVerifiedPass, {
        localId: 'uid-pass-ok',
        emailVerified: true,
        providerUserInfo: [{ providerId: 'password' }],
      });
      mockUsers.set(tokVerifiedGoogle, {
        localId: 'uid-goog-ok',
        emailVerified: true,
        providerUserInfo: [{ providerId: 'google.com' }],
      });
      mockUsers.set(tokUnverified, {
        localId: 'uid-unverified',
        emailVerified: false,
        providerUserInfo: [{ providerId: 'password' }],
      });
      mockUsers.set(tokDisabled, {
        localId: 'uid-disabled',
        emailVerified: true,
        disabled: true,
        providerUserInfo: [{ providerId: 'password' }],
      });

      const passDetails = await verifyStudioFirebaseTokenDetails(tokVerifiedPass, { bypassCache: true });
      assert.ok(passDetails);
      assert.equal(passDetails.uid, 'uid-pass-ok');
      assert.equal(passDetails.emailVerified, true);
      assert.deepEqual(passDetails.providerIds, ['password']);
      assert.equal(isRecentAuthTime(passDetails.authTimeSec), true);

      const googleUid = await verifyStudioFirebaseBearer(tokVerifiedGoogle);
      assert.equal(googleUid, 'uid-goog-ok');

      const unverified = await verifyStudioFirebaseTokenDetails(tokUnverified, { bypassCache: true });
      assert.equal(unverified, null);
      const disabled = await verifyStudioFirebaseTokenDetails(tokDisabled, { bypassCache: true });
      assert.equal(disabled, null);

      const callsBeforeCacheHit = fetchCalls;
      await verifyStudioFirebaseTokenDetails(tokVerifiedPass);
      assert.equal(fetchCalls, callsBeforeCacheHit, 'second call should hit cache');

      evictStudioTokenFromCache(tokVerifiedPass, 'fb:uid-pass-ok');
      await verifyStudioFirebaseTokenDetails(tokVerifiedPass);
      assert.equal(fetchCalls, callsBeforeCacheHit + 1, 'evicted token must re-verify against Firebase');
    });

    // 2. Reject anonymous st:* / sess:* cookies and clear cookies on logout helpers
    await test('2. Rejects anonymous st:* / sess:* cookies in social OAuth and publishing, and clears auth cookies', async () => {
      type RouteHandler = (req: ExpressRequest, res: ExpressResponse) => unknown;
      const socialRoutes = new Map<string, RouteHandler>();
      const pubRoutes = new Map<string, RouteHandler>();
      const makeFakeApp = (map: Map<string, RouteHandler>) => ({
        get: (p: string, ...handlers: RouteHandler[]) => map.set(`GET ${p}`, handlers[handlers.length - 1]),
        post: (p: string, ...handlers: RouteHandler[]) => map.set(`POST ${p}`, handlers[handlers.length - 1]),
        patch: (p: string, ...handlers: RouteHandler[]) => map.set(`PATCH ${p}`, handlers[handlers.length - 1]),
        delete: (p: string, ...handlers: RouteHandler[]) => map.set(`DELETE ${p}`, handlers[handlers.length - 1]),
      });

      registerSocialOAuthRoutes(makeFakeApp(socialRoutes) as never);
      registerPublishingEngineRoutes(makeFakeApp(pubRoutes) as never);

      // Social OAuth URL route must reject anonymous sess:* cookie (401)
      const socialHandler = socialRoutes.get('GET /api/social/oauth/:platform/url');
      assert.ok(socialHandler, 'social oauth url route registered');
      const sRes = makeMockRes();
      await socialHandler(
        makeMockReq({
          params: { platform: 'linkedin' },
          headers: { cookie: 'jarvis_social_owner=sess:anon-123' },
        }),
        sRes.res
      );
      assert.equal(sRes.getStatus(), 401);

      // Publishing mutation route must reject anonymous st:* cookie (401)
      const pubDbPath = path.join(tempRoot, 'pub-test.db');
      const pubJsonPath = path.join(tempRoot, 'pub-test.json');
      await initPublishingStorage({ sqlitePath: pubDbPath, jsonPath: pubJsonPath });
      const pubHandler = pubRoutes.get('POST /api/publishing/variants');
      assert.ok(pubHandler, 'publishing variant mutation route registered');
      const pRes = makeMockRes();
      const appOrigin = new URL(process.env.APP_URL || 'http://localhost:3000').origin;
      await pubHandler(
        makeMockReq({
          method: 'POST',
          headers: {
            origin: appOrigin,
            cookie: 'jarvis_studio_sid=st:anon-999',
          },
          body: { platform: 'linkedin', caption: 'should fail' },
        }),
        pRes.res
      );
      assert.equal(pRes.getStatus(), 401);

      // Logout cookie clearing helpers
      const logoutRes = makeMockRes();
      const logoutReq = makeMockReq();
      clearStudioOwnerCookie(logoutReq, logoutRes.res);
      clearSocialOwnerCookie(logoutReq, logoutRes.res);
      assert.ok(logoutRes.getClearedCookies().includes('jarvis_studio_sid'));
      assert.ok(logoutRes.getClearedCookies().includes('jarvis_social_owner'));
    });

    // 3. auth_time freshness & platform owner self-deletion protection
    await test('3. Enforces auth_time freshness and protects platform-owner accounts from self-deletion', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      assert.equal(isRecentAuthTime(nowSec - 30, 300), true);
      assert.equal(isRecentAuthTime(nowSec - 301, 300), false);
      assert.equal(isRecentAuthTime(nowSec + 120, 300), false);
      assert.equal(isRecentAuthTime(undefined, 300), false);

      assert.equal(isPlatformOwner('fb:owner-platform-1'), true);
      assert.equal(isPlatformOwner('fb:regular-user-a'), false);
      assert.equal(getConfiguredAuditRetentionDays(), 90);
    });

    // 4. Cross-account deletion isolation + audit anonymization + retention pruning
    await test('4. Isolates deletion across SQLite, BYOK vault, FCM, publishing, hands, AI telemetry, and anonymizes/prunes audits', async () => {
      const ownerA = 'fb:m3-user-a';
      const ownerB = 'fb:m3-user-b';
      const expectedAnonA = `deleted:${crypto.createHash('sha256').update(ownerA).digest('hex').slice(0, 16)}`;

      const mainDb = new DatabaseSync(path.join(tempRoot, 'main-m3.db'));
      const supervisor = new TaskSupervisor();
      supervisor.init(mainDb);
      const controlPlane = new ControlPlaneEngine();
      controlPlane.init(mainDb, supervisor);
      const registry = new CapabilityRegistry();
      const adminOps = new AdminOpsEngine();
      adminOps.init({ db: mainDb, supervisor, registry, controlPlane });

      // Seed tasks in TaskSupervisor
      supervisor.startTask({ ownerId: ownerA, name: 'A secret task', module: 'task-control', source: 'api' });
      supervisor.startTask({ ownerId: ownerB, name: 'B keep task', module: 'task-control', source: 'api' });

      // Seed control-plane devices, cloud tasks & audit logs (plus one expired deleted:* row)
      const regA = controlPlane.registerDevice(ownerA, {
        deviceId: 'dev-a-1',
        deviceType: 'android',
        displayName: 'Phone A',
        appVersion: '1.0.0',
        capabilities: [],
      });
      assert.equal(regA.ok, true, regA.ok ? '' : regA.error);
      const regB = controlPlane.registerDevice(ownerB, {
        deviceId: 'dev-b-1',
        deviceType: 'android',
        displayName: 'Phone B',
        appVersion: '1.0.0',
        capabilities: [],
      });
      assert.equal(regB.ok, true, regB.ok ? '' : regB.error);
      if (regA.ok && regA.data) {
        const ctA = controlPlane.createTask(ownerA, {
          createdByDeviceId: regA.data.device.deviceId,
          targetDeviceId: regA.data.device.deviceId,
          taskType: 'windows.health_check',
          payload: {},
        });
        assert.equal(ctA.ok, true, ctA.ok ? '' : ctA.error);
      }
      if (regB.ok && regB.data) {
        const ctB = controlPlane.createTask(ownerB, {
          createdByDeviceId: regB.data.device.deviceId,
          targetDeviceId: regB.data.device.deviceId,
          taskType: 'windows.health_check',
          payload: {},
        });
        assert.equal(ctB.ok, true, ctB.ok ? '' : ctB.error);
      }
      const expiredMs = Date.now() - 120 * 24 * 60 * 60 * 1000;
      const nowMs = Date.now();
      mainDb
        .prepare(
          `INSERT INTO jarvis_control_audit_logs (audit_id, owner_id, actor_device_id, action, target_type, target_id, outcome, detail, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('old-del-cp', 'deleted:deadbeef01234567', null, 'device_revoked', 'device', 'redacted', 'ok', 'redacted', expiredMs);

      // Seed admin approvals, proposals & audit logs (plus one expired deleted:* row)
      const insertApproval = mainDb.prepare(
        `INSERT INTO admin_approvals (
           id, owner_id, source, device_id, capability_id, risk_level, auto_approvable, state,
           action_label, reason, expected_impact, affected_resources_json, reversibility,
           estimated_cost, args_json, created_at_ms, updated_at_ms, expires_at_ms
         ) VALUES (?, ?, 'api', ?, 'ai.provider.switch', 'medium', 0, 'pending', ?, 'test', 'low', '[]', 'reversible', 'none', '{}', ?, ?, ?)`
      );
      insertApproval.run('ap-a', ownerA, 'dev-a-1', 'A approval', nowMs, nowMs, nowMs + 60000);
      insertApproval.run('ap-b', ownerB, 'dev-b-1', 'B approval', nowMs, nowMs, nowMs + 60000);

      mainDb
        .prepare(
          `INSERT INTO admin_extension_proposals (
             id, owner_id, capability_gap, rationale, proposed_implementation_summary,
             isolated_workspace_ref, test_plan, state, created_at_ms, updated_at_ms
           ) VALUES (?, ?, 'gap.a', 'Why', 'Summary', 'ws-ref', 'Plan', 'draft', ?, ?)`
        )
        .run('ex-a', ownerA, nowMs, nowMs);

      const insertAudit = mainDb.prepare(
        `INSERT INTO admin_audit_log (
           id, owner_id, actor_source, device_id, event_type, capability_id, risk_level,
           outcome, summary, reversible, before_snapshot_json, after_snapshot_json, created_at_ms
         ) VALUES (?, ?, 'api', ?, 'inspect', 'ai.status', 'low', 'ok', ?, 0, ?, ?, ?)`
      );
      insertAudit.run('au-a', ownerA, 'dev-a-1', 'A private detail', '{"secret":1}', '{"secret":2}', nowMs);
      insertAudit.run('au-old', 'deleted:deadbeef01234567', null, 'redacted', null, null, expiredMs);
      insertAudit.run('au-b', ownerB, 'dev-b-1', 'B intact detail', '{"b":1}', '{"b":2}', nowMs);

      // Seed FCM push tokens
      __resetPushStoreForTests();
      registerPushToken({ ownerId: ownerA, deviceId: 'dev-a-1', token: 'fcm_token_a_1234567890abcdef' });
      registerPushToken({ ownerId: ownerB, deviceId: 'dev-b-1', token: 'fcm_token_b_1234567890abcdef' });

      // Seed BYOK account vaults (in-memory + disk guard)
      const sharedVaultPath = path.join(originalCwd, '.jarvis-vault.enc.json');
      const sharedVaultExisted = fs.existsSync(sharedVaultPath);
      const sharedVaultBefore = sharedVaultExisted ? fs.readFileSync(sharedVaultPath, 'utf8') : null;
      writeAccountVault(ownerA, {
        keys: { gemini: 'AIzaTestOwnerA123456789012345678901' },
        models: {},
        updatedAt: Date.now(),
      });
      writeAccountVault(ownerB, {
        keys: { gemini: 'AIzaTestOwnerB123456789012345678901' },
        models: {},
        updatedAt: Date.now(),
      });

      // Seed publishing variants & jobs
      const pubNow = new Date().toISOString();
      saveVariantRecord(ownerA, {
        id: 'var-a-1',
        contentId: 'wi-a-1',
        platform: 'linkedin',
        status: 'draft',
        caption: 'Owner A draft',
        approvalStatus: 'draft',
        createdAt: pubNow,
        updatedAt: pubNow,
      } as never);
      saveVariantRecord(ownerB, {
        id: 'var-b-1',
        contentId: 'wi-b-1',
        platform: 'linkedin',
        status: 'draft',
        caption: 'Owner B draft',
        approvalStatus: 'draft',
        createdAt: pubNow,
        updatedAt: pubNow,
      } as never);
      saveJobRecord({
        id: 'job-a-1',
        ownerId: ownerA,
        contentId: 'wi-a-1',
        variantId: 'var-a-1',
        platform: 'linkedin',
        status: 'scheduled',
        scheduledAt: pubNow,
        timezone: 'UTC',
        idempotencyKey: 'idem-a-1',
        attempts: 0,
        maxAttempts: 3,
        createdAt: pubNow,
        updatedAt: pubNow,
      } as never);
      saveJobRecord({
        id: 'job-b-1',
        ownerId: ownerB,
        contentId: 'wi-b-1',
        variantId: 'var-b-1',
        platform: 'linkedin',
        status: 'scheduled',
        scheduledAt: pubNow,
        timezone: 'UTC',
        idempotencyKey: 'idem-b-1',
        attempts: 0,
        maxAttempts: 3,
        createdAt: pubNow,
        updatedAt: pubNow,
      } as never);

      // Seed Hands isolated owner-scoped DB
      await __configureHandsRegistryForTests({
        dataDir: path.join(tempRoot, 'hands-m3'),
        dbFileName: 'hands-m3.db',
        skillsDir: path.join(tempRoot, 'hands-skills'),
      });
      const makeSkill = (name: string, ownerId: string, trigger: string) => {
        const { skill } = compileSkillMetadata(
          {
            name,
            triggers: [trigger],
            steps: [{ id: 's1', mode: 'system', action: 'open_application', targetLabel: 'Open Notepad', appName: 'notepad' }],
            source: 'manual',
          },
          { system: true, browser: true, uia: true, vision: true },
          1
        );
        return { ...skill, ownerId };
      };
      const skillA = makeSkill('Skill A', ownerA, 'open a');
      const skillB = makeSkill('Skill B', ownerB, 'open b');
      upsertSkillSync(skillA, false, ownerA);
      upsertSkillSync(skillB, false, ownerB);
      recordExecutionHistorySync(
        {
          skillId: skillA.id,
          skillName: skillA.name,
          goal: 'Goal A',
          planSource: 'skill',
          status: 'completed',
          aiCalls: 0,
          intentMs: 0,
          skillLookupMs: 0,
          aiPlanMs: 0,
          compileMs: 0,
          dispatchMs: 0,
          totalMs: 0,
          recoveryAttempts: 0,
          stepsCompleted: 1,
          stepsTotal: 1,
        },
        ownerA
      );
      recordExecutionHistorySync(
        {
          skillId: skillB.id,
          skillName: skillB.name,
          goal: 'Goal B',
          planSource: 'skill',
          status: 'completed',
          aiCalls: 0,
          intentMs: 0,
          skillLookupMs: 0,
          aiPlanMs: 0,
          compileMs: 0,
          dispatchMs: 0,
          totalMs: 0,
          recoveryAttempts: 0,
          stepsCompleted: 1,
          stepsTotal: 1,
        },
        ownerB
      );

      // Seed AI owner telemetry & circuits
      recordAiCallSuccess(
        {
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          text: 'ok',
          latencyMs: 120,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        } as never,
        0,
        ownerA
      );
      recordCircuitFailure('gemini', 'server', 'boom', { ownerId: ownerA });
      recordAiCallSuccess(
        {
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          text: 'ok',
          latencyMs: 100,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        } as never,
        0,
        ownerB
      );
      assert.equal(hasOwnerTelemetryActivity(ownerA), true);
      assert.equal(hasOwnerCircuitActivity(ownerA), true);

      const perception = new UnifiedPerceptionEngine();

      // Run orchestrator for Owner A
      const report = await runOwnerAccountDeletionCleanup(
        ownerA,
        {
          purgeSupervisorTasks: (oid) => supervisor.purgeOwnerTasks(oid),
          purgeControlPlane: (oid, opts) => controlPlane.purgeOwnerData(oid, opts),
          purgeSocialOAuth: (oid) => purgeSocialAccountsForOwner(oid),
          purgePushTokens: (oid) => purgePushTokensForOwner(oid),
          purgeByokVault: (oid) => deleteAccountVault(oid),
          purgePublishing: (oid) => purgePublishingDataForOwner(oid),
          purgeHands: (oid) => purgeHandsDataForOwner(oid),
          purgeAdminOps: (oid, opts) => adminOps.purgeOwnerAdminData(oid, opts),
          purgeBrowserCdp: () => {},
          purgePerception: (oid) => perception.purgeOwnerPerceptionState(oid),
          purgeAiState: (oid) => purgeOwnerAiState(oid),
          purgeStudioJobs: () => ({ removedJobs: 0, failed: 0 }),
          evictTokenCaches: (oid) => evictStudioTokenFromCache(undefined, oid),
        },
        { retentionDays: 90 }
      );

      assert.equal(report.ok, true, JSON.stringify(report));
      assert.equal(report.partial, false);
      assert.deepEqual(report.failedSteps, []);

      // Verify Owner A purged & Owner B untouched
      assert.equal(supervisor.getActiveTasks(ownerA).length, 0);
      assert.equal(supervisor.getTaskHistory(ownerA).length, 0);
      assert.equal(supervisor.getActiveTasks(ownerB).length, 1);
      assert.equal(supervisor.getTaskHistory(ownerB).length, 1);

      const cpDevicesA = mainDb.prepare('SELECT COUNT(*) AS c FROM jarvis_devices WHERE owner_id = ?').get(ownerA) as { c: number };
      const cpDevicesB = mainDb.prepare('SELECT COUNT(*) AS c FROM jarvis_devices WHERE owner_id = ?').get(ownerB) as { c: number };
      assert.equal(Number(cpDevicesA.c), 0);
      assert.equal(Number(cpDevicesB.c), 1);

      // Verify control-plane audit anonymization & retention pruning
      const cpAuditRawA = mainDb.prepare('SELECT COUNT(*) AS c FROM jarvis_control_audit_logs WHERE owner_id = ?').get(ownerA) as { c: number };
      const cpAuditAnonA = mainDb.prepare('SELECT actor_device_id, target_id, detail FROM jarvis_control_audit_logs WHERE owner_id = ?').all(expectedAnonA) as Array<{ actor_device_id: string | null; target_id: string; detail: string }>;
      const cpAuditOld = mainDb.prepare('SELECT COUNT(*) AS c FROM jarvis_control_audit_logs WHERE audit_id = ?').get('old-del-cp') as { c: number };
      assert.equal(Number(cpAuditRawA.c), 0);
      assert.ok(cpAuditAnonA.length >= 1);
      assert.equal(cpAuditAnonA[0].actor_device_id, null);
      assert.equal(cpAuditAnonA[0].target_id, 'redacted');
      assert.equal(cpAuditAnonA[0].detail, 'redacted_on_account_deletion');
      assert.equal(Number(cpAuditOld.c), 0, 'expired deleted:* audit log must be pruned');

      // Verify admin approvals/proposals deleted & audit anonymized/pruned
      const apA = mainDb.prepare('SELECT COUNT(*) AS c FROM admin_approvals WHERE owner_id = ?').get(ownerA) as { c: number };
      const apB = mainDb.prepare('SELECT COUNT(*) AS c FROM admin_approvals WHERE owner_id = ?').get(ownerB) as { c: number };
      const exA = mainDb.prepare('SELECT COUNT(*) AS c FROM admin_extension_proposals WHERE owner_id = ?').get(ownerA) as { c: number };
      const auRawA = mainDb.prepare('SELECT COUNT(*) AS c FROM admin_audit_log WHERE owner_id = ?').get(ownerA) as { c: number };
      const auAnonA = mainDb.prepare('SELECT owner_id, device_id, summary, before_snapshot_json, after_snapshot_json FROM admin_audit_log WHERE id = ?').get('au-a') as {
        owner_id: string;
        device_id: string | null;
        summary: string;
        before_snapshot_json: string | null;
        after_snapshot_json: string | null;
      };
      const auOld = mainDb.prepare('SELECT COUNT(*) AS c FROM admin_audit_log WHERE id = ?').get('au-old') as { c: number };
      const auB = mainDb.prepare('SELECT summary FROM admin_audit_log WHERE id = ?').get('au-b') as { summary: string };
      assert.equal(Number(apA.c), 0);
      assert.equal(Number(apB.c), 1);
      assert.equal(Number(exA.c), 0);
      assert.equal(Number(auRawA.c), 0);
      assert.equal(auAnonA.owner_id, expectedAnonA);
      assert.equal(auAnonA.device_id, null);
      assert.equal(auAnonA.summary, 'redacted_on_account_deletion');
      assert.equal(auAnonA.before_snapshot_json, null);
      assert.equal(auAnonA.after_snapshot_json, null);
      assert.equal(Number(auOld.c), 0);
      assert.equal(auB.summary, 'B intact detail');

      // Verify FCM, BYOK, Publishing, Hands, AI telemetry isolation
      assert.deepEqual(listPushRegisteredDeviceIds(ownerA), []);
      assert.deepEqual(listPushRegisteredDeviceIds(ownerB), ['dev-b-1']);

      assert.equal(readAccountVault(ownerA)?.keys?.gemini, undefined);
      assert.equal(readAccountVault(ownerB)?.keys?.gemini, 'AIzaTestOwnerB123456789012345678901');
      if (sharedVaultExisted) {
        assert.equal(fs.readFileSync(sharedVaultPath, 'utf8'), sharedVaultBefore, 'shared vault must never be modified');
      }

      // Clean up test vault entry for Owner B from disk if persisted
      deleteAccountVault(ownerB);

      assert.equal(listVariantsForOwner(ownerA).length, 0);
      assert.equal(listVariantsForOwner(ownerB).length, 1);
      assert.equal(listJobsForOwner(ownerA).length, 0);
      assert.equal(listJobsForOwner(ownerB).length, 1);
      const ticked = await runWorkerTick();
      assert.equal(ticked, 1, 'worker tick must safely process partial job lacking attemptLogs');
      const ownerBJobsAfterTick = listJobsForOwner(ownerB);
      assert.equal(ownerBJobsAfterTick.length, 1);
      assert.ok(Array.isArray(ownerBJobsAfterTick[0].attemptLogs) && ownerBJobsAfterTick[0].attemptLogs.length >= 1);

      assert.equal(listSkillsSync(undefined, ownerA).length, 0);
      assert.equal(listSkillsSync(undefined, ownerB).length, 1);
      assert.equal(listExecutionHistorySync(undefined, 20, ownerA).length, 0);
      assert.equal(listExecutionHistorySync(undefined, 20, ownerB).length, 1);

      assert.equal(hasOwnerTelemetryActivity(ownerA), false);
      assert.equal(hasOwnerCircuitActivity(ownerA), false);
      assert.equal(hasOwnerTelemetryActivity(ownerB), true);

      // Re-running cleanup for Owner A must be completely idempotent
      const retryReport = await runOwnerAccountDeletionCleanup(
        ownerA,
        {
          purgeSupervisorTasks: (oid) => supervisor.purgeOwnerTasks(oid),
          purgeControlPlane: (oid, opts) => controlPlane.purgeOwnerData(oid, opts),
          purgeSocialOAuth: (oid) => purgeSocialAccountsForOwner(oid),
          purgePushTokens: (oid) => purgePushTokensForOwner(oid),
          purgeByokVault: (oid) => deleteAccountVault(oid),
          purgePublishing: (oid) => purgePublishingDataForOwner(oid),
          purgeHands: (oid) => purgeHandsDataForOwner(oid),
          purgeAdminOps: (oid, opts) => adminOps.purgeOwnerAdminData(oid, opts),
          purgeBrowserCdp: () => {},
          purgePerception: (oid) => perception.purgeOwnerPerceptionState(oid),
          purgeAiState: (oid) => purgeOwnerAiState(oid),
          purgeStudioJobs: () => ({ removedJobs: 0, failed: 0 }),
          evictTokenCaches: (oid) => evictStudioTokenFromCache(undefined, oid),
        },
        { retentionDays: 90 }
      );
      assert.equal(retryReport.ok, true);
      assert.deepEqual(retryReport.failedSteps, []);

      mainDb.close();
    });

    // 5. Blocked legacy Hands migration safety
    await test('5. Skips hands purge safely when legacy unscoped rows block migration', async () => {
      const legacyDir = path.join(tempRoot, 'hands-legacy-dir');
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacyDbPath = path.join(legacyDir, 'hands-legacy-blocked.db');
      const raw = new DatabaseSync(legacyDbPath);
      raw.exec(`
        CREATE TABLE skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          triggers_json TEXT NOT NULL,
          steps_json TEXT NOT NULL,
          use_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO skills (id, name, triggers_json, steps_json, use_count, created_at, updated_at)
        VALUES ('legacy-1', 'Legacy Skill', '["hi"]', '[]', 1, '2026-01-01', '2026-01-01');
      `);
      raw.close();

      await __configureHandsRegistryForTests({
        dataDir: legacyDir,
        dbFileName: 'hands-legacy-blocked.db',
        skillsDir: path.join(tempRoot, 'hands-legacy-skills'),
      });

      const res = purgeHandsDataForOwner('fb:m3-user-a');
      assert.equal(res.status, 'skipped_migration_blocked');

      const verifyDb = new DatabaseSync(legacyDbPath);
      const count = verifyDb.prepare('SELECT COUNT(*) AS c FROM skills').get() as { c: number };
      verifyDb.close();
      assert.equal(Number(count.c), 1, 'legacy unscoped skill row must remain untouched');
    });

    // 6. Partial failure reporting & retry behavior in orchestrator
    await test('6. Reports partial failures cleanly and succeeds on retry', async () => {
      let failSocial = true;
      const deps = {
        purgeSupervisorTasks: () => ({}),
        purgeControlPlane: () => ({}),
        purgeSocialOAuth: () => {
          if (failSocial) throw new Error('upstream revoke timeout');
          return {};
        },
        purgePushTokens: () => 0,
        purgeByokVault: () => false,
        purgePublishing: () => ({}),
        purgeHands: () => ({ status: 'skipped_migration_blocked' }),
        purgeAdminOps: () => ({}),
        purgeBrowserCdp: () => {},
        purgePerception: () => {},
        purgeAiState: () => {},
        purgeStudioJobs: () => ({ removedJobs: 0, failed: 1 }),
        evictTokenCaches: () => {},
      };

      const first = await runOwnerAccountDeletionCleanup('fb:retry-user', deps, { retentionDays: 60 });
      assert.equal(first.ok, false);
      assert.equal(first.partial, true);
      assert.equal(first.auditRetentionDays, 60);
      assert.deepEqual(first.failedSteps, ['social_oauth_credentials', 'studio_temp_jobs']);
      assert.equal(first.steps.find((s) => s.step === 'hands_skills_history')?.status, 'skipped');

      failSocial = false;
      deps.purgeStudioJobs = () => ({ removedJobs: 0, failed: 0 });
      const second = await runOwnerAccountDeletionCleanup('fb:retry-user', deps, { retentionDays: 60 });
      assert.equal(second.ok, true);
      assert.equal(second.partial, false);
      assert.deepEqual(second.failedSteps, []);
    });

    // 7. Verify shared telemetry file untouched
    await test('7. Does not mutate live shared AI telemetry file', () => {
      const telemetryAfter = fs.existsSync(testTelemetryPath)
        ? fs.readFileSync(testTelemetryPath, 'utf8')
        : null;
      assert.equal(telemetryAfter, telemetryBefore);
    });
  } finally {
    globalThis.fetch = originalFetch;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }

  console.log(`\nStage M3 tests completed: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void run();
