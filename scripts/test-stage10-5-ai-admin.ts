/**
 * Stage 10.5: AI Resource Intelligence, Multi-Key BYOK & Backend Admin Verification
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  adaptConversationForProvider,
  classifyIntelligentRequest,
  clearAiResultCacheForOwner,
  getCachedAiResult,
  getTelemetrySummary,
  setCachedAiResult,
} from '../server-ai-router.ts';
import {
  addMultiCredential,
  classifyCredentialFailure,
  deleteMultiCredential,
  listMultiCredentials,
  purgeMultiCredentialsForOwner,
  recordMultiCredentialHealth,
  rotateMultiCredential,
  selectFailoverCredential,
  setDefaultMultiCredential,
  setMultiCredentialDisabled,
} from '../server-byok-credentials.ts';
import {
  applyBackendChangeWithApproval,
  assertPermissionLevel,
  createAdminPlan,
  diagnoseBackend,
  generateUnifiedDiff,
  inspectBackendModules,
  readBackendFileForInspection,
  rollbackBackendChange,
  stageIsolatedWorkspaceChange,
  verifyBackendWorkspace,
} from '../server-backend-admin.ts';

async function runStage105Tests() {
  console.log('=== STAGE 10.5 AI RESOURCE INTELLIGENCE & BACKEND ADMIN VERIFICATION ===');
  let passed = 0;
  let failed = 0;
  const assert = (cond: boolean, msg: string, detail?: string) => {
    if (cond) {
      passed++;
      console.log(`  [PASS] ${msg}`);
    } else {
      failed++;
      console.error(`  [FAIL] ${msg}${detail ? ` — ${detail}` : ''}`);
    }
  };

  const ownerA = 'fb:stage105_owner_a';
  const ownerB = 'fb:stage105_owner_b';
  purgeMultiCredentialsForOwner(ownerA);
  purgeMultiCredentialsForOwner(ownerB);
  clearAiResultCacheForOwner(ownerA);
  clearAiResultCacheForOwner(ownerB);

  // 1. Intelligent request classification
  console.log('\n--- 1. Intelligent Request Classification ---');
  assert(classifyIntelligentRequest('what time is it?').aiCallsRequired === 0, 'Deterministic time query uses 0 AI calls');
  assert(classifyIntelligentRequest('hello', { hasMatchedSkill: true }).classification === 'deterministic', 'Matched skill uses deterministic tier');
  assert(classifyIntelligentRequest('summarize this paragraph').classification === 'simple', 'Short summary classified as simple/low-cost');
  assert(classifyIntelligentRequest('compare trade-offs and architect a migration strategy').classification === 'complex_reasoning', 'Architecture prompt classified as complex_reasoning');
  assert(classifyIntelligentRequest('debug this TypeScript function and add unit test').classification === 'coding', 'Coding prompt classified as coding');
  assert(classifyIntelligentRequest('read this screenshot', { hasImage: true }).classification === 'vision', 'Image prompt classified as vision');

  // 2. Context-preserving switching & hidden reasoning stripping
  console.log('\n--- 2. Canonical Context Switching ---');
  const adapted = adaptConversationForProvider(
    {
      sessionId: 'sess_1',
      ownerId: ownerA,
      systemGoal: 'Be concise.',
      rollingSummary: 'User is building Jarvis.',
      activeTaskFacts: ['Active repo: Jarvis'],
      updatedAtMs: Date.now(),
      turns: [
        { role: 'user', content: 'How should I store keys?', tsMs: 1 },
        { role: 'assistant', content: '<think>secret internal chain of thought</think>Use AES-256-GCM server-side.', tsMs: 2 },
        { role: 'tool', toolName: 'checkVault', content: 'vault ok', tsMs: 3 },
        { role: 'user', content: 'Continue with Groq.', tsMs: 4 },
      ],
    },
    'groq'
  );
  assert(adapted.systemPrompt.includes('User is building Jarvis') && adapted.messages.length === 3, 'Context preserved across provider switch and consecutive user/tool turns merged');
  assert(!JSON.stringify(adapted).includes('secret internal chain of thought'), 'Hidden chain-of-thought stripped before switching provider');

  // 3. TTL non-sensitive result cache & cachedTokens telemetry field
  console.log('\n--- 3. Non-Sensitive TTL Cache & Telemetry ---');
  assert(setCachedAiResult(ownerA, 'faq', 'what is http 200', 'HTTP 200 means OK.'), 'Non-sensitive prompt cached');
  assert(!setCachedAiResult(ownerA, 'faq', 'my api_key is sk-1234567890abcdef', 'stored'), 'Sensitive secret prompt refused from cache');
  assert(getCachedAiResult(ownerA, 'faq', 'what is http 200') === 'HTTP 200 means OK.', 'Owner A cache hit succeeds');
  assert(getCachedAiResult(ownerB, 'faq', 'what is http 200') === null, 'Owner B cannot read Owner A cache');
  const telem = getTelemetrySummary(ownerA);
  assert(typeof telem.session.cachedTokens === 'number', 'Telemetry exposes cachedTokens counter separately');

  // 4. Multi-Key Encrypted Credential Manager + quota-evasion protection
  console.log('\n--- 4. Multi-Key Encrypted Credentials & Failover Policy ---');
  const c1 = addMultiCredential({ ownerId: ownerA, provider: 'openai', label: 'Primary', apiKey: 'sk-test-primary-1234567890', setAsDefault: true });
  const c2 = addMultiCredential({ ownerId: ownerA, provider: 'openai', label: 'Backup', apiKey: 'sk-test-backup-0987654321' });
  assert(c1.isDefault && !c2.isDefault && !('apiKey' in c1), 'Public credential metadata never exposes raw apiKey');
  assert(listMultiCredentials(ownerB, 'openai').length === 0, 'Owner B cannot see Owner A credentials');

  const quotaFailover = selectFailoverCredential({
    ownerId: ownerA,
    provider: 'openai',
    failedCredentialId: c1.id,
    failureKind: classifyCredentialFailure(429, 'monthly quota exceeded'),
  });
  assert(!quotaFailover.allowFailover && !quotaFailover.nextCredential, 'Failover strictly stops on quota_exhausted (no quota-evasion rotation)');

  const billingFailover = selectFailoverCredential({
    ownerId: ownerA,
    provider: 'openai',
    failedCredentialId: c1.id,
    failureKind: classifyCredentialFailure(402, 'billing issue'),
  });
  assert(!billingFailover.allowFailover, 'Failover strictly stops on billing failure');

  const rateFailover = selectFailoverCredential({
    ownerId: ownerA,
    provider: 'openai',
    failedCredentialId: c1.id,
    failureKind: 'rate_limit',
  });
  assert(!rateFailover.allowFailover && rateFailover.backoffRecommended, 'Rate limit recommends backoff instead of rotating keys');

  const outageFailover = selectFailoverCredential({
    ownerId: ownerA,
    provider: 'openai',
    failedCredentialId: c1.id,
    failureKind: 'outage',
  });
  assert(outageFailover.allowFailover && outageFailover.nextCredential?.id === c2.id, 'Outage permits failover to healthy backup credential');

  const rotated = rotateMultiCredential(ownerA, c1.id, 'sk-test-rotated-9999888877');
  assert(rotated.maskedKey !== c1.maskedKey, 'Key rotation updates masked display value');
  setDefaultMultiCredential(ownerA, c2.id);
  setMultiCredentialDisabled(ownerA, c2.id, true);
  assert(listMultiCredentials(ownerA, 'openai').find((c) => c.id === c1.id)?.isDefault === true, 'Disabling default promotes healthy credential');
  recordMultiCredentialHealth({ ownerId: ownerA, credentialId: c1.id, ok: true });
  assert(deleteMultiCredential(ownerA, c2.id), 'Credential deletion works');
  purgeMultiCredentialsForOwner(ownerA);
  purgeMultiCredentialsForOwner(ownerB);

  // 5. Autonomous Backend Admin RBAC, confinement, diff, staging, apply & rollback
  console.log('\n--- 5. Backend Admin RBAC, Confinement, Staging & Rollback ---');
  const inspect = inspectBackendModules(ownerA);
  assert(inspect.healthStatus === 'healthy' && inspect.modules.includes('server.ts'), 'Level 1 inspection reports healthy backend modules');
  const diag = diagnoseBackend(ownerA);
  assert(diag.checkedFiles > 0, 'Backend diagnostic scanner runs over real workspace');

  let blockedEnv = false;
  try {
    readBackendFileForInspection(ownerA, '.env');
  } catch {
    blockedEnv = true;
  }
  assert(blockedEnv, 'Sensitive .env file strictly blocked from inspection');

  let blockedTraversal = false;
  try {
    readBackendFileForInspection(ownerA, '../../etc/passwd');
  } catch {
    blockedTraversal = true;
  }
  assert(blockedTraversal, 'Path traversal strictly blocked');

  const secPlan = createAdminPlan(ownerA, 'Modify auth policy', ['firestore.rules']);
  assert(secPlan.requiresLevel5, 'Plan touching firestore.rules automatically escalates to Level 5');

  let blockedL5 = false;
  try {
    assertPermissionLevel({ requiredLevel: 5, ownerId: ownerA, isPlatformOwner: false, ownerApproved: true, level5Confirmed: true });
  } catch {
    blockedL5 = true;
  }
  assert(blockedL5, 'Non-platform-owner blocked from Level 5 sensitive operations');

  const diff = generateUnifiedDiff('sample.ts', 'const a = 1;\n', 'const a = 2;\n');
  assert(diff.added === 1 && diff.removed === 1 && diff.unifiedDiff.includes('+1: const a = 2;'), 'Unified diff accurately reflects staged changes');

  const staged = stageIsolatedWorkspaceChange({
    ownerId: ownerA,
    planId: 'plan_test_105',
    filePath: 'scripts/test-stage10-5-ai-admin.ts',
    proposedContent: '// isolated copy only\n',
  });
  assert(staged.diffSummary.includes('isolated workspace'), 'Isolated workspace staging creates diff without touching live file');

  const skipVerify = await verifyBackendWorkspace('plan_test_105', ownerA, { runTypecheck: false });
  assert(skipVerify.ok && skipVerify.simulated === true, 'Optional skipped verification explicitly marks simulated=true');

  // Test apply + rollback safely inside a temp directory
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-admin-105-'));
  const targetFile = path.join(tmpRoot, 'example.ts');
  fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf-8');

  const deniedApply = applyBackendChangeWithApproval('p1', 'example.ts', 'export const v = 2;\n', false, false, {
    ownerId: ownerA,
    allowTestRootDir: tmpRoot,
  });
  assert(!deniedApply.ok, 'Level 4 apply rejected without explicit owner approval');

  const applied = applyBackendChangeWithApproval('p1', 'example.ts', 'export const v = 2;\n', true, false, {
    ownerId: ownerA,
    allowTestRootDir: tmpRoot,
  });
  assert(applied.ok && fs.readFileSync(targetFile, 'utf-8').includes('v = 2'), 'Approved Level 4 apply writes file and creates backup');

  const rolled = rollbackBackendChange({
    backupId: applied.backupId!,
    ownerId: ownerA,
    ownerApproved: true,
    allowTestRootDir: tmpRoot,
  });
  assert(rolled.ok && fs.readFileSync(targetFile, 'utf-8').includes('v = 1'), 'Rollback restores original file contents');
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log(`\n=== STAGE 10.5 VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
}

runStage105Tests().catch((err) => {
  console.error('Stage 10.5 verification crashed:', err);
  process.exit(1);
});
