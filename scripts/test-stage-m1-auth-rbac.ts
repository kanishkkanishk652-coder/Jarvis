import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Request } from 'express';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  __clearStudioTokenCacheForTests,
  extractFirebaseUid,
  isExplicitLocalDevMode,
  isPlatformOwner,
  isProductionRuntime,
  parsePlatformOwnerUids,
  resolveStudioOwner,
  verifyStudioFirebaseBearer,
} from '../server-studio-engine.ts';
import {
  __resetAccountVaultsForTests,
  getEffectiveKey,
  getPublicProvidersStatus,
  getVaultMode,
  isEnvFallbackAllowedForRequest,
  setRequestByokOwner,
  writeAccountVault,
} from '../server-byok.ts';
import {
  AdminOpsEngine,
  PLATFORM_OWNER_ONLY_CAPABILITIES,
  isPlatformOwnerCapability,
  type AdminProviderBridge,
} from '../server-admin-ops.ts';
import { CapabilityRegistry } from '../server-capability-registry.ts';
import { TaskSupervisor, type SqliteLike } from '../server-task-supervisor.ts';

async function loadSqlite(): Promise<new (filePath: string) => SqliteLike & { close?: () => void }> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike & { close?: () => void };
  };
  return mod.DatabaseSync;
}

function makeMockReq(opts: {
  headers?: Record<string, string>;
  remoteAddress?: string;
  url?: string;
  method?: string;
}): IncomingMessage {
  return {
    headers: opts.headers ?? {},
    method: opts.method ?? 'GET',
    url: opts.url ?? '/api/test',
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
  } as unknown as IncomingMessage;
}

function snapshotEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: process.env.NODE_ENV,
    K_SERVICE: process.env.K_SERVICE,
    JARVIS_PLATFORM_OWNER_UIDS: process.env.JARVIS_PLATFORM_OWNER_UIDS,
    JARVIS_DEV_ALLOW_LOCAL_BYPASS: process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS,
    JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL: process.env.JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL,
    ALLOW_SHARED_ENV_KEYS: process.env.ALLOW_SHARED_ENV_KEYS,
    ALLOW_PUBLIC_SHARED_ENV_KEYS: process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    BYOK_ENCRYPTION_KEY: process.env.BYOK_ENCRYPTION_KEY,
  };
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function run(): Promise<void> {
  const savedEnv = snapshotEnv();
  const originalFetch = globalThis.fetch;
  const DatabaseSync = await loadSqlite();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m1-auth-'));
  const dbPath = path.join(tmpDir, 'm1-test.db');
  const db = new DatabaseSync(dbPath);
  const supervisor = new TaskSupervisor();
  supervisor.init(db);
  const registry = new CapabilityRegistry();
  const adminOps = new AdminOpsEngine();

  const fakeBridge: AdminProviderBridge = {
    getPublicStatus: () => null,
    getSnapshot: () => ({
      activeTextProvider: 'gemini',
      secondaryTextProvider: 'none',
      tertiaryTextProvider: 'none',
      freeOnlyMode: false,
      models: { gemini: 'gemini-2.5-flash' },
    }),
    isProviderConfigured: () => true,
    applyProviderSwitch: () => {
      const snap = {
        activeTextProvider: 'gemini' as const,
        secondaryTextProvider: 'none' as const,
        tertiaryTextProvider: 'none' as const,
        freeOnlyMode: false,
        models: {},
      };
      return { before: snap, after: snap };
    },
    applyRoutingUpdate: () => {
      const snap = {
        activeTextProvider: 'gemini' as const,
        secondaryTextProvider: 'none' as const,
        tertiaryTextProvider: 'none' as const,
        freeOnlyMode: false,
        models: {},
      };
      return { before: snap, after: snap };
    },
    restoreSnapshot: (_o, snap) => ({ before: snap, after: snap }),
    testConfiguredProvider: async () => ({ ok: true, status: 'connected', message: 'ok' }),
  };

  adminOps.init({ db, supervisor, registry, providerBridge: fakeBridge });

  const checks: string[] = [];

  try {
    // 1. Platform-owner helper fails closed when JARVIS_PLATFORM_OWNER_UIDS is unset
    delete process.env.JARVIS_PLATFORM_OWNER_UIDS;
    assert.equal(parsePlatformOwnerUids().size, 0);
    assert.equal(isPlatformOwner('fb:owner-uid-1'), false, 'Must fail closed when env unset');
    assert.equal(isPlatformOwner('st:anonymous-id'), false);
    assert.equal(extractFirebaseUid('fb:owner-uid-1'), 'owner-uid-1');
    assert.equal(extractFirebaseUid('st:anonymous-id'), null);
    assert.equal(extractFirebaseUid(''), null);

    process.env.JARVIS_PLATFORM_OWNER_UIDS = ' owner-uid-1 , owner-uid-2 ';
    assert.equal(isPlatformOwner('fb:owner-uid-1'), true);
    assert.equal(isPlatformOwner('fb:owner-uid-2'), true);
    assert.equal(isPlatformOwner('fb:regular-user'), false);
    assert.equal(isPlatformOwner('st:owner-uid-1'), false, 'Anonymous cookie must never match platform owner');
    assert.equal(isPlatformOwner('owner-uid-1'), false, 'Bare non-fb string must never match platform owner');
    checks.push('platform_owner_fail_closed_and_parsing');

    // 2. Runtime mode & explicit local dev bypass (strictly disabled in production)
    delete process.env.NODE_ENV;
    delete process.env.K_SERVICE;
    delete process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS;
    assert.equal(isProductionRuntime(), false);
    assert.equal(isExplicitLocalDevMode(), false, 'Local dev bypass must be off unless explicitly opted in');

    process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = 'true';
    assert.equal(isExplicitLocalDevMode(), true, 'Explicit local dev opt-in works outside production');

    process.env.NODE_ENV = 'production';
    assert.equal(isProductionRuntime(), true);
    assert.equal(isExplicitLocalDevMode(), false, 'Local dev bypass MUST be ignored when NODE_ENV=production');

    delete process.env.NODE_ENV;
    process.env.K_SERVICE = 'jarvis-cloud-run';
    assert.equal(isProductionRuntime(), true);
    assert.equal(isExplicitLocalDevMode(), false, 'Local dev bypass MUST be ignored when K_SERVICE is set');
    checks.push('local_dev_bypass_strictly_non_production');

    // 3. Firebase Bearer verification enforces emailVerified === true & !disabled
    __clearStudioTokenCacheForTests();
    delete process.env.NODE_ENV;
    delete process.env.K_SERVICE;
    delete process.env.JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { idToken?: string };
      if (body.idToken === 'tok-verified') {
        return new Response(
          JSON.stringify({ users: [{ localId: 'uid-verified', emailVerified: true, disabled: false }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.idToken === 'tok-unverified') {
        return new Response(
          JSON.stringify({ users: [{ localId: 'uid-unverified', emailVerified: false, disabled: false }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.idToken === 'tok-disabled') {
        return new Response(
          JSON.stringify({ users: [{ localId: 'uid-disabled', emailVerified: true, disabled: true }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), { status: 400 });
    }) as typeof fetch;

    assert.equal(await verifyStudioFirebaseBearer('tok-verified'), 'uid-verified');
    assert.equal(await verifyStudioFirebaseBearer('tok-unverified'), null, 'Unverified email must be rejected');
    assert.equal(await verifyStudioFirebaseBearer('tok-disabled'), null, 'Disabled user must be rejected');
    assert.equal(await verifyStudioFirebaseBearer('tok-invalid'), null);

    // Production ignores JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL
    __clearStudioTokenCacheForTests();
    process.env.NODE_ENV = 'production';
    process.env.JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL = 'true';
    assert.equal(
      await verifyStudioFirebaseBearer('tok-unverified'),
      null,
      'Production must ALWAYS enforce emailVerified === true'
    );

    // Non-production honors explicit dev override
    __clearStudioTokenCacheForTests();
    delete process.env.NODE_ENV;
    delete process.env.K_SERVICE;
    assert.equal(await verifyStudioFirebaseBearer('tok-unverified'), 'uid-unverified');
    delete process.env.JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL;
    checks.push('firebase_email_verified_and_disabled_enforcement');

    // 4. resolveStudioOwner rejects anonymous/unauthenticated and invalid Bearer without minting cookies
    const unauthReq = makeMockReq({ headers: {} });
    const unauthRes = await resolveStudioOwner(unauthReq as unknown as Request, undefined, false);
    assert.equal(unauthRes.ownerId, '');
    assert.equal(Boolean(unauthRes.authRejected), false);

    const badBearerReq = makeMockReq({ headers: { authorization: 'Bearer tok-unverified' } });
    const badBearerRes = await resolveStudioOwner(badBearerReq as unknown as Request, undefined, false);
    assert.equal(badBearerRes.ownerId, '');
    assert.equal(badBearerRes.authRejected, true);

    const goodBearerReq = makeMockReq({ headers: { authorization: 'Bearer tok-verified' } });
    const goodBearerRes = await resolveStudioOwner(goodBearerReq as unknown as Request, undefined, false);
    assert.equal(goodBearerRes.ownerId, 'fb:uid-verified');
    assert.equal(Boolean(goodBearerRes.authRejected), false);
    checks.push('resolve_studio_owner_bearer_and_no_anon_mint');

    // 5. Platform-owner vs ordinary-user permission separation in AdminOpsEngine & CapabilityRegistry
    for (const capId of PLATFORM_OWNER_ONLY_CAPABILITIES) {
      assert.equal(isPlatformOwnerCapability(capId), true);
      const userExec = await registry.execute(capId, {}, {
        ownerId: 'fb:regular-user',
        source: 'api',
        approvalVerified: false,
      });
      assert.equal(userExec.ok, false, `Ordinary user must be blocked from ${capId}`);
      assert.equal(userExec.status, 'blocked');
    }

    const platformHealthUser = await registry.execute('admin.platform.health', {}, {
      ownerId: 'fb:regular-user',
      source: 'api',
    });
    assert.equal(platformHealthUser.ok, false);
    assert.equal(platformHealthUser.status, 'blocked');

    const platformHealthOwner = await registry.execute('admin.platform.health', {}, {
      ownerId: 'fb:owner-uid-1',
      source: 'api',
      grantedPermissions: new Set(['platform_owner']),
    });
    assert.equal(platformHealthOwner.ok, true);

    const userOverview = adminOps.getOverview('fb:regular-user', {}, { isPlatformOwner: false });
    assert.equal(userOverview.scope, 'workspace');
    assert.equal(userOverview.providers.circuitBreakers.length, 0, 'Global circuit breakers must be redacted for workspace users');
    assert.equal(userOverview.providers.telemetrySession.totalRequests, 0, 'Global telemetry must be zeroed for workspace users');
    assert.equal(userOverview.platform, undefined, 'Platform health must not leak to ordinary users');
    assert.equal(userOverview.extensions, undefined, 'Extensions must not leak to ordinary users');

    const ownerOverview = adminOps.getOverview('fb:owner-uid-1', {}, { isPlatformOwner: true });
    assert.equal(ownerOverview.scope, 'platform');
    assert.ok(ownerOverview.platform, 'Platform owner sees platform health');
    assert.ok(ownerOverview.extensions, 'Platform owner sees extensions metadata');

    // Cross-account approval isolation
    const taskReqA = adminOps.submitApprovalRequest({
      ownerId: 'fb:user-a',
      source: 'web',
      capabilityId: 'admin.providers.switch',
      reason: 'Switch A',
      args: { provider: 'gemini' },
    });
    assert.equal(taskReqA.ok, true);
    const crossApprove = await adminOps.approveRequest({
      ownerId: 'fb:user-b',
      approvalId: taskReqA.data!.id,
      source: 'web',
    });
    assert.equal(crossApprove.ok, false);
    assert.equal(crossApprove.status, 404);
    assert.equal(adminOps.listApprovals('fb:user-b').length, 0);
    assert.equal(adminOps.listApprovals('fb:user-a').length, 1);

    // Non-owner cannot submit or approve platform-owner-only approval even with spoofed client flags
    const spoofedPolicy = adminOps.submitApprovalRequest({
      ownerId: 'fb:regular-user',
      source: 'web',
      capabilityId: 'admin.security.policy_change_request',
      reason: 'Spoofed role',
      args: { policyChange: 'TTL 15m', role: 'platform_owner', isPlatformOwner: true },
      isPlatformOwner: false,
    });
    assert.equal(spoofedPolicy.ok, false);
    assert.equal(spoofedPolicy.status, 403);
    assert.equal(spoofedPolicy.errorCode, 'PLATFORM_OWNER_REQUIRED');

    const ownerPolicy = adminOps.submitApprovalRequest({
      ownerId: 'fb:owner-uid-1',
      source: 'web',
      capabilityId: 'admin.security.policy_change_request',
      reason: 'Owner tightening TTL',
      args: { policyChange: 'Tighten TTL to 15m' },
      isPlatformOwner: true,
    });
    assert.equal(ownerPolicy.ok, true);
    const ordinaryApproveOwnerPolicy = await adminOps.approveRequest({
      ownerId: 'fb:owner-uid-1',
      approvalId: ownerPolicy.data!.id,
      source: 'web',
      isPlatformOwner: false,
    });
    assert.equal(ordinaryApproveOwnerPolicy.ok, false);
    assert.equal(ordinaryApproveOwnerPolicy.status, 403);
    assert.equal(ordinaryApproveOwnerPolicy.errorCode, 'PLATFORM_OWNER_REQUIRED');
    checks.push('workspace_vs_platform_owner_rbac_and_cross_account_isolation');

    // 6. BYOK isolation & shared environment API key restrictions
    __resetAccountVaultsForTests();
    process.env.GEMINI_API_KEY = 'env-shared-gemini-key-test-only';
    process.env.BYOK_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.JARVIS_PLATFORM_OWNER_UIDS = 'owner-uid-1';
    delete process.env.ALLOW_SHARED_ENV_KEYS;
    delete process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS;
    process.env.NODE_ENV = 'production';
    delete process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS;

    // Vault mode never falls back to local-encrypted in production
    const prodUserReq = makeMockReq({ headers: { host: 'jarvis.example.com' }, remoteAddress: '203.0.113.10' });
    setRequestByokOwner(prodUserReq, 'fb:regular-user');
    assert.equal(getVaultMode(prodUserReq), 'account-encrypted');

    const prodAnonReq = makeMockReq({ headers: { host: 'jarvis.example.com' }, remoteAddress: '203.0.113.10' });
    assert.notEqual(getVaultMode(prodAnonReq), 'local-encrypted', 'Production must never use local-encrypted vault');

    // Ordinary user is strictly BYOK-only even when GEMINI_API_KEY is present
    assert.equal(isEnvFallbackAllowedForRequest(prodUserReq), false);
    assert.equal(getEffectiveKey(prodUserReq, 'gemini').key, undefined);
    assert.equal(getPublicProvidersStatus(prodUserReq).envFallbackAllowed, false);

    // Ordinary user's own BYOK key works and is isolated from another user
    writeAccountVault('fb:regular-user', {
      updatedAt: Date.now(),
      keys: { gemini: 'user-a-byok-key' },
      models: {},
    });
    const prodOtherReq = makeMockReq({ headers: { host: 'jarvis.example.com' }, remoteAddress: '203.0.113.11' });
    setRequestByokOwner(prodOtherReq, 'fb:other-user');
    assert.equal(getEffectiveKey(prodUserReq, 'gemini').key, 'user-a-byok-key');
    assert.equal(getEffectiveKey(prodUserReq, 'gemini').source, 'account');
    assert.equal(getEffectiveKey(prodOtherReq, 'gemini').key, undefined, 'User B must not see User A BYOK key');

    // Platform owner receives env fallback unless ALLOW_SHARED_ENV_KEYS === 'false'
    const prodOwnerReq = makeMockReq({ headers: { host: 'jarvis.example.com' }, remoteAddress: '203.0.113.12' });
    setRequestByokOwner(prodOwnerReq, 'fb:owner-uid-1');
    assert.equal(isEnvFallbackAllowedForRequest(prodOwnerReq), true);
    assert.equal(getEffectiveKey(prodOwnerReq, 'gemini').key, 'env-shared-gemini-key-test-only');
    assert.equal(getEffectiveKey(prodOwnerReq, 'gemini').source, 'env');

    process.env.ALLOW_SHARED_ENV_KEYS = 'false';
    assert.equal(isEnvFallbackAllowedForRequest(prodOwnerReq), false);
    assert.equal(getEffectiveKey(prodOwnerReq, 'gemini').key, undefined);

    // Global kill-switch blocks ordinary users even if ALLOW_PUBLIC_SHARED_ENV_KEYS === 'true'
    process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS = 'true';
    assert.equal(isEnvFallbackAllowedForRequest(prodUserReq), false);
    delete process.env.ALLOW_SHARED_ENV_KEYS;
    assert.equal(isEnvFallbackAllowedForRequest(prodUserReq), true);
    delete process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS;

    // Unauthenticated loopback rejected in prod and only allowed with explicit local dev bypass outside prod
    const loopbackReq = makeMockReq({ headers: { host: 'localhost:3000' }, remoteAddress: '127.0.0.1' });
    assert.equal(isEnvFallbackAllowedForRequest(loopbackReq), false);
    delete process.env.NODE_ENV;
    delete process.env.K_SERVICE;
    assert.equal(isEnvFallbackAllowedForRequest(loopbackReq), false, 'Loopback still blocked without opt-in');
    process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS = 'true';
    assert.equal(isEnvFallbackAllowedForRequest(loopbackReq), true, 'Explicit dev opt-in permits local loopback env key');
    checks.push('byok_isolation_and_shared_env_key_restrictions');

    console.log(
      JSON.stringify(
        {
          ok: true,
          suite: 'stage-m1-auth-rbac',
          checksPassed: checks.length,
          checks,
        },
        null,
        2
      )
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(savedEnv);
    __clearStudioTokenCacheForTests();
    __resetAccountVaultsForTests();
    db.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Stage M1 auth/RBAC test failed:', err);
  process.exit(1);
});
