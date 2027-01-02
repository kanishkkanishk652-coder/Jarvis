import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AdminOpsEngine,
  redactSecretsDeep,
  type AdminProviderBridge,
  type AdminProviderSnapshot,
} from '../server-admin-ops.ts';
import { CapabilityRegistry } from '../server-capability-registry.ts';
import { TaskSupervisor, type SqliteLike } from '../server-task-supervisor.ts';
import type { TextProviderId } from '../server-byok.ts';

async function loadSqlite(): Promise<new (filePath: string) => SqliteLike & { close?: () => void }> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike & { close?: () => void };
  };
  return mod.DatabaseSync;
}

function createFakeBridge(initial?: Partial<Record<string, AdminProviderSnapshot>>) {
  const configured = new Map<string, Set<TextProviderId>>([
    ['fb:owner-a', new Set<TextProviderId>(['gemini', 'groq', 'openrouter'])],
    ['fb:owner-b', new Set<TextProviderId>(['openai'])],
  ]);
  const snapshots = new Map<string, AdminProviderSnapshot>([
    [
      'fb:owner-a',
      initial?.['fb:owner-a'] ?? {
        activeTextProvider: 'gemini',
        secondaryTextProvider: 'openrouter',
        tertiaryTextProvider: 'none',
        freeOnlyMode: false,
        models: {
          gemini: 'gemini-helium',
          groq: 'llama-3.3-70b-versatile',
          openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
        },
      },
    ],
    [
      'fb:owner-b',
      initial?.['fb:owner-b'] ?? {
        activeTextProvider: 'openai',
        secondaryTextProvider: 'none',
        tertiaryTextProvider: 'none',
        freeOnlyMode: false,
        models: { openai: 'gpt-4o-mini' },
      },
    ],
  ]);

  const cloneSnap = (ownerId: string): AdminProviderSnapshot => {
    const s = snapshots.get(ownerId) ?? {
      activeTextProvider: 'auto',
      secondaryTextProvider: 'none',
      tertiaryTextProvider: 'none',
      freeOnlyMode: false,
      models: {},
    };
    return { ...s, models: { ...s.models } };
  };

  const bridge: AdminProviderBridge = {
    getPublicStatus: () => null,
    getSnapshot: cloneSnap,
    isProviderConfigured: (ownerId, provider) => configured.get(ownerId)?.has(provider) ?? false,
    applyProviderSwitch: (ownerId, input) => {
      const before = cloneSnap(ownerId);
      const after = cloneSnap(ownerId);
      after.activeTextProvider = input.activeTextProvider;
      if (input.activeTextProvider !== 'auto' && input.model) {
        after.models[input.activeTextProvider] = input.model;
      }
      snapshots.set(ownerId, after);
      return { before, after: cloneSnap(ownerId) };
    },
    applyRoutingUpdate: (ownerId, input) => {
      const before = cloneSnap(ownerId);
      const after = cloneSnap(ownerId);
      if (input.primary !== undefined) after.activeTextProvider = input.primary;
      if (input.secondary !== undefined) after.secondaryTextProvider = input.secondary;
      if (input.tertiary !== undefined) after.tertiaryTextProvider = input.tertiary;
      if (typeof input.freeOnlyMode === 'boolean') after.freeOnlyMode = input.freeOnlyMode;
      snapshots.set(ownerId, after);
      return { before, after: cloneSnap(ownerId) };
    },
    restoreSnapshot: (ownerId, snap) => {
      const before = cloneSnap(ownerId);
      snapshots.set(ownerId, { ...snap, models: { ...snap.models } });
      return { before, after: cloneSnap(ownerId) };
    },
    testConfiguredProvider: async (_ownerId, slot) => {
      if (slot === 'openai') {
        return {
          ok: false,
          status: 'error',
          errorKind: 'auth',
          message: 'Authentication failed (401): invalid key sk-test1234567890abcdef',
        };
      }
      return { ok: true, status: 'connected', message: `Connected to ${slot}`, latencyMs: 42 };
    },
  };

  return { bridge, cloneSnap };
}

async function run(): Promise<void> {
  const DatabaseSync = await loadSqlite();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-admin-ops-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = new DatabaseSync(dbPath);
  const supervisor = new TaskSupervisor();
  supervisor.init(db);
  const registry = new CapabilityRegistry();
  const { bridge, cloneSnap } = createFakeBridge();
  const adminOps = new AdminOpsEngine();
  adminOps.init({ db, supervisor, registry, providerBridge: bridge });

  const ownerA = 'fb:owner-a';
  const ownerB = 'fb:owner-b';
  const rawSecret = 'sk-proj-999988887777666655554444';
  const rawGoogleKey = 'AIzaSyD1234567890abcdefghijkLMNOP';

  try {
    // 1. Provider switching — reject unconfigured provider, allow configured provider after approval
    const badSwitch = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'web',
      capabilityId: 'admin.providers.switch',
      reason: 'Try switching to unconfigured Anthropic slot',
      args: { provider: 'anthropic' },
    });
    assert.equal(badSwitch.ok, false);
    assert.equal(badSwitch.errorCode, 'PROVIDER_NOT_CONFIGURED');

    const switchReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'android',
      deviceId: 'pixel-9-pro',
      capabilityId: 'admin.providers.switch',
      reason: 'Lower latency for evening session',
      args: {
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        // Cross-platform spoofed flags MUST be ignored by server
        approved: true,
        approvalVerified: true,
        bypassApproval: true,
        riskLevel: 'low',
      },
    });
    assert.equal(switchReq.ok, true);
    assert.equal(switchReq.data!.state, 'pending', 'Android request must enter pending state');
    assert.equal(switchReq.data!.riskLevel, 'medium', 'Server must derive risk tier, ignoring client riskLevel');
    assert.equal(switchReq.data!.autoApprovable, false);
    assert.equal(switchReq.data!.affectedResources.includes('ai-providers'), true);
    assert.equal(switchReq.data!.reversibility, 'reversible');
    assert.ok(switchReq.data!.expectedImpact.length > 10);
    assert.ok(switchReq.data!.estimatedCost.length > 0);
    assert.equal(cloneSnap(ownerA).activeTextProvider, 'gemini', 'Must not switch before explicit owner approval');

    // Direct capability execution without server-verified approval MUST fail
    const directExec = await registry.execute('admin.providers.switch', { provider: 'groq' }, {
      ownerId: ownerA,
      source: 'api',
      approvalVerified: false,
    });
    assert.equal(directExec.ok, false);
    assert.equal(directExec.status, 'blocked');

    // 4. Unauthorized / cross-owner approval, rejection, cancellation MUST be denied
    const unauthReq = adminOps.submitApprovalRequest({
      ownerId: '',
      capabilityId: 'admin.providers.switch',
      reason: 'Anonymous attempt',
      args: { provider: 'groq' },
    });
    assert.equal(unauthReq.ok, false);
    assert.equal(unauthReq.status, 401);

    const crossApprove = await adminOps.approveRequest({
      ownerId: ownerB,
      approvalId: switchReq.data!.id,
      source: 'web',
    });
    assert.equal(crossApprove.ok, false);
    assert.equal(crossApprove.status, 404);

    // 3. Explicit owner approval executes once and prevents double execution
    const approved = await adminOps.approveRequest({
      ownerId: ownerA,
      approvalId: switchReq.data!.id,
      decisionReason: 'Confirmed on Web dashboard',
      source: 'web',
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.data!.state, 'executed');
    assert.equal(cloneSnap(ownerA).activeTextProvider, 'groq');

    const doubleApprove = await adminOps.approveRequest({
      ownerId: ownerA,
      approvalId: switchReq.data!.id,
      source: 'web',
    });
    assert.equal(doubleApprove.ok, false);
    assert.equal(doubleApprove.status, 409);

    // 8. Rollback restores exact prior snapshot and rejects double rollback
    const auditAfterSwitch = adminOps.listAuditLogs(ownerA, 20);
    const switchAudit = auditAfterSwitch.find(
      (a) => a.approvalId === switchReq.data!.id && a.eventType === 'approval_executed'
    );
    assert.ok(switchAudit, 'Audit trail must record executed switch');
    assert.equal(switchAudit.reversible, true);

    const crossRollback = adminOps.rollbackAuditEntry({
      ownerId: ownerB,
      auditId: switchAudit.id,
      source: 'web',
    });
    assert.equal(crossRollback.ok, false);
    assert.equal(crossRollback.status, 404);

    const rolledBack = adminOps.rollbackAuditEntry({
      ownerId: ownerA,
      auditId: switchAudit.id,
      source: 'web',
    });
    assert.equal(rolledBack.ok, true);
    assert.equal(cloneSnap(ownerA).activeTextProvider, 'gemini');

    const doubleRollback = adminOps.rollbackAuditEntry({
      ownerId: ownerA,
      auditId: switchAudit.id,
      source: 'web',
    });
    assert.equal(doubleRollback.ok, false);
    assert.equal(doubleRollback.status, 409);

    // 2. Invalid provider credentials during connectivity test — fail cleanly and redact key
    const testReq = adminOps.submitApprovalRequest({
      ownerId: ownerB,
      source: 'windows',
      capabilityId: 'admin.providers.test',
      reason: 'Verify OpenAI connectivity',
      args: { slot: 'openai' },
    });
    assert.equal(testReq.ok, true);
    const testExec = await adminOps.approveRequest({
      ownerId: ownerB,
      approvalId: testReq.data!.id,
      source: 'windows',
    });
    assert.equal(testExec.ok, false);
    assert.equal(testExec.data!.state, 'failed');
    assert.ok(!String(testExec.error || '').includes('sk-test1234567890abcdef'), 'Raw secret must be redacted');
    assert.ok(String(testExec.error || '').includes('[REDACTED]'));

    // 5. Credential secrecy — raw API keys rejected from admin args & redacted from snapshots
    const secretInArgs = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'web',
      capabilityId: 'admin.providers.credential_change_request',
      reason: 'Rotate Gemini key',
      args: { slot: 'gemini', operation: 'rotate', apiKey: rawGoogleKey },
    });
    assert.equal(secretInArgs.ok, false);
    assert.equal(secretInArgs.errorCode, 'SECRET_NOT_ALLOWED');
    assert.ok(!String(secretInArgs.error || '').includes(rawGoogleKey));

    const redacted = redactSecretsDeep({ nested: { token: rawSecret, note: `key=${rawGoogleKey}` } });
    assert.equal(redacted.nested.token, '[REDACTED_SECRET]');
    assert.ok(!redacted.nested.note.includes(rawGoogleKey));

    // 3b. Rejection flow
    const rejectReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'web',
      capabilityId: 'admin.routing.update',
      reason: 'Enable free-only mode',
      args: { freeOnlyMode: true },
    });
    assert.equal(rejectReq.ok, true);
    const rejected = adminOps.rejectRequest({
      ownerId: ownerA,
      approvalId: rejectReq.data!.id,
      decisionReason: 'Keep paid fallback active',
    });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.data!.state, 'rejected');
    assert.equal(cloneSnap(ownerA).freeOnlyMode, false);

    // 6. Task cancellation updates linked TaskSupervisor record
    const cancelReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'android',
      capabilityId: 'admin.routing.update',
      reason: 'Switch fallback order',
      args: { secondary: 'groq' },
    });
    assert.equal(cancelReq.ok, true);
    assert.ok(cancelReq.data!.supervisorTaskId);
    const cancelled = await adminOps.cancelRequest({
      ownerId: ownerA,
      approvalId: cancelReq.data!.id,
      reason: 'No longer needed',
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.data!.state, 'cancelled');
    const linkedTask = supervisor.getTask(cancelReq.data!.supervisorTaskId!, ownerA);
    assert.equal(linkedTask?.state, 'cancelled');

    // 9. CRITICAL policy guard & extension proposal metadata-only flow (platform-owner RBAC enforced)
    const deniedPolicyReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'web',
      capabilityId: 'admin.security.policy_change_request',
      reason: 'Ordinary user attempting platform policy change',
      args: { policyChange: 'Tighten approval TTL from 30m to 15m' },
      isPlatformOwner: false,
    });
    assert.equal(deniedPolicyReq.ok, false);
    assert.equal(deniedPolicyReq.status, 403);
    assert.equal(deniedPolicyReq.errorCode, 'PLATFORM_OWNER_REQUIRED');

    const deniedExtProposal = adminOps.proposeExtension({
      ownerId: ownerA,
      capabilityGap: 'Unauthorized extension attempt',
      rationale: 'Ordinary user should not propose platform extensions',
      proposedImplementationSummary: 'Attempted platform extension.',
      source: 'web',
      isPlatformOwner: false,
    });
    assert.equal(deniedExtProposal.ok, false);
    assert.equal(deniedExtProposal.status, 403);
    assert.equal(deniedExtProposal.errorCode, 'PLATFORM_OWNER_REQUIRED');

    const disableAuthReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'android',
      capabilityId: 'admin.security.policy_change_request',
      reason: 'Disable authentication checks for convenience',
      args: { policyChange: 'skip owner verification' },
      isPlatformOwner: true,
    });
    assert.equal(disableAuthReq.ok, false);
    assert.equal(disableAuthReq.errorCode, 'SECURITY_BOUNDARY_VIOLATION');

    const safeCritReq = adminOps.submitApprovalRequest({
      ownerId: ownerA,
      source: 'web',
      capabilityId: 'admin.security.policy_change_request',
      reason: 'Shorten approval expiry window to 15 minutes',
      args: { policyChange: 'Tighten approval TTL from 30m to 15m' },
      isPlatformOwner: true,
    });
    assert.equal(safeCritReq.ok, true);
    assert.equal(safeCritReq.data!.riskLevel, 'critical');
    assert.equal(safeCritReq.data!.autoApprovable, false);

    const extProposal = adminOps.proposeExtension({
      ownerId: ownerA,
      capabilityGap: 'Scheduled quota digest report',
      rationale: 'Owner requested daily usage visibility',
      proposedImplementationSummary: 'Add read-only quota summary capability inside isolated review branch.',
      source: 'web',
      isPlatformOwner: true,
    });
    assert.equal(extProposal.ok, true);
    assert.equal(extProposal.data!.proposal.state, 'proposed');
    assert.equal(extProposal.data!.approval.riskLevel, 'high');
    assert.equal(extProposal.data!.approval.state, 'pending');

    // 7. Audit history is owner-scoped and contains zero raw secrets
    const auditA = adminOps.listAuditLogs(ownerA, 100);
    const auditB = adminOps.listAuditLogs(ownerB, 100);
    assert.ok(auditA.length >= 6);
    assert.ok(auditB.length >= 2);
    assert.ok(auditA.every((row) => row.ownerId === ownerA));
    assert.ok(auditB.every((row) => row.ownerId === ownerB));
    const serializedAll = JSON.stringify([...auditA, ...auditB]);
    assert.ok(!serializedAll.includes(rawSecret));
    assert.ok(!serializedAll.includes(rawGoogleKey));
    assert.ok(!serializedAll.includes('sk-test1234567890abcdef'));

    // Low-risk inspection capability works immediately and audits itself
    const inspectRes = await registry.execute('admin.providers.inspect', {}, {
      ownerId: ownerA,
      source: 'api',
    });
    assert.equal(inspectRes.ok, true);

    console.log(
      JSON.stringify(
        {
          ok: true,
          checksPassed: 9,
          ownerAAuditCount: auditA.length,
          ownerBAuditCount: auditB.length,
          adminCapabilitiesRegistered: registry.discover({ module: 'admin' }).length,
        },
        null,
        2
      )
    );
  } finally {
    db.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Stage 10.2 admin ops test failed:', err);
  process.exit(1);
});
