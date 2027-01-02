/**
 * Stage 10.6: Jarvis Self-Extension Engine Verification Script
 */

import {
  EXTENSION_ISOLATION_MODE,
  executeExtensionInSandbox,
  listExtensionsForOwner,
  proposeExtension,
  removeExtension,
  rollbackExtensionVersion,
  transitionExtensionLifecycle,
  updateExtensionVersion,
} from '../server-self-extension.ts';

async function runStage106Tests() {
  console.log('=== STAGE 10.6 SELF-EXTENSION ENGINE VERIFICATION ===');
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

  const ownerA = 'fb:stage106_owner_a';
  const ownerB = 'fb:stage106_owner_b';
  const extId = 'stage106_text_stats';

  // Ensure clean start
  try {
    removeExtension(extId, ownerA);
  } catch {}
  try {
    removeExtension('stage106_loop', ownerA);
  } catch {}

  // 1. Forbidden permissions & cross-platform mismatch rejected
  console.log('\n--- 1. Manifest Validation & Cross-Platform Safety ---');
  let blockedRoot = false;
  try {
    proposeExtension({
      id: 'bad_root_ext',
      name: 'Bad Root',
      description: 'Tries root bypass',
      category: 'backend_tool',
      version: '1.0.0',
      ownerId: ownerA,
      requiredPermissions: ['ADMIN_SECURITY_BYPASS'],
      dependencies: [],
      supportedPlatforms: ['web'],
    });
  } catch {
    blockedRoot = true;
  }
  assert(blockedRoot, 'Forbidden permission ADMIN_SECURITY_BYPASS rejected');

  let blockedPlatformMismatch = false;
  try {
    proposeExtension({
      id: 'bad_win_android',
      name: 'Windows UIA on Android',
      description: 'Invalid cross-platform',
      category: 'automation_skill',
      version: '1.0.0',
      ownerId: ownerA,
      requiredPermissions: ['WINDOWS_UIA'],
      dependencies: [],
      supportedPlatforms: ['windows', 'android'],
    });
  } catch {
    blockedPlatformMismatch = true;
  }
  assert(blockedPlatformMismatch, 'Windows-only permission rejected from Android-compatible manifest');

  let blockedAndroidOnWeb = false;
  try {
    proposeExtension({
      id: 'bad_android_web',
      name: 'Android Access on Web',
      description: 'Invalid permission',
      category: 'perception_adapter',
      version: '1.0.0',
      ownerId: ownerA,
      requiredPermissions: ['ANDROID_ACCESSIBILITY'],
      dependencies: [],
      supportedPlatforms: ['web'],
    });
  } catch {
    blockedAndroidOnWeb = true;
  }
  assert(blockedAndroidOnWeb, 'Android-only permission rejected on Web platform');

  // 2. Propose & lifecycle transitions with owner isolation
  console.log('\n--- 2. Lifecycle Transitions & Owner Isolation ---');
  const proposed = proposeExtension({
    id: extId,
    name: 'Text Stats Processor',
    description: 'Counts words and characters in a message',
    category: 'data_processor',
    version: '1.0.0',
    ownerId: ownerA,
    requiredPermissions: ['TEXT_READ'],
    dependencies: [],
    supportedPlatforms: ['web', 'windows'],
    code: 'function run(input) { const t = String(input.text || ""); return { chars: t.length, words: t.trim() ? t.trim().split(/\\s+/).length : 0 }; }',
  });
  assert(proposed.lifecycleState === 'PROPOSED' && Boolean(proposed.planId), 'Extension proposed and linked to Stage 10.5 plan');
  assert(listExtensionsForOwner(ownerB).length === 0, 'Owner B cannot list Owner A extensions');

  let blockedApprove = false;
  try {
    transitionExtensionLifecycle(extId, 'TESTING', ownerA);
    transitionExtensionLifecycle(extId, 'REVIEW_REQUIRED', ownerA);
    transitionExtensionLifecycle(extId, 'APPROVED', ownerA, false);
  } catch {
    blockedApprove = true;
  }
  assert(blockedApprove, 'Unapproved REVIEW_REQUIRED -> APPROVED transition blocked');

  // 3. Sandboxed execution (normal + security isolation + timeout)
  console.log('\n--- 3. Restricted node:vm Sandbox Execution ---');
  const execOk = executeExtensionInSandbox({ id: extId, ownerId: ownerA, input: { text: 'hello jarvis world' } });
  assert(
    execOk.ok && (execOk.output as { words: number }).words === 3 && execOk.isolationMode === EXTENSION_ISOLATION_MODE,
    'Valid extension runs cleanly inside restricted node:vm sandbox'
  );

  // Attempt to access process / require inside sandbox
  updateExtensionVersion({
    id: extId,
    ownerId: ownerA,
    newVersion: '1.1.0',
    newCode: 'function run() { return { hasProcess: typeof process !== "undefined", hasRequire: typeof require !== "undefined", hasFetch: typeof fetch !== "undefined" }; }',
  });
  const escapeCheck = executeExtensionInSandbox({ id: extId, ownerId: ownerA, input: {} });
  assert(
    escapeCheck.ok &&
      (escapeCheck.output as { hasProcess: boolean; hasRequire: boolean; hasFetch: boolean }).hasProcess === false &&
      (escapeCheck.output as { hasRequire: boolean }).hasRequire === false &&
      (escapeCheck.output as { hasFetch: boolean }).hasFetch === false,
    'Sandbox blocks access to process, require, and fetch'
  );

  // Infinite loop timeout
  proposeExtension({
    id: 'stage106_loop',
    name: 'Infinite Loop Test',
    description: 'Verifies sandbox timeout',
    category: 'data_processor',
    version: '1.0.0',
    ownerId: ownerA,
    requiredPermissions: [],
    dependencies: [],
    supportedPlatforms: ['web'],
    code: 'function run() { while (true) {} }',
  });
  const loopRes = executeExtensionInSandbox({ id: 'stage106_loop', ownerId: ownerA, input: {}, timeoutMs: 80 });
  assert(!loopRes.ok && loopRes.timedOut, 'Infinite loop terminated by sandbox timeout');

  // 4. Version history & rollback
  console.log('\n--- 4. Version Rollback & Data-Preserving Removal ---');
  const rolled = rollbackExtensionVersion(extId, ownerA);
  assert(rolled.version === '1.0.0' && rolled.lifecycleState === 'ACTIVE', 'Rollback restores previous working version 1.0.0');

  const execAfterRollback = executeExtensionInSandbox({ id: extId, ownerId: ownerA, input: { text: 'one two' } });
  assert(execAfterRollback.ok && (execAfterRollback.output as { words: number }).words === 2, 'Rolled-back extension executes cleanly');

  const disabled = transitionExtensionLifecycle(extId, 'DISABLED', ownerA, true);
  assert(disabled.lifecycleState === 'DISABLED', 'Owner can disable extension');

  const rm1 = removeExtension(extId, ownerA);
  const rm2 = removeExtension('stage106_loop', ownerA);
  assert(rm1.removed && rm1.userDataPreserved && rm2.removed, 'Extension removal preserves user data');

  console.log(`\n=== STAGE 10.6 VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
}

runStage106Tests().catch((err) => {
  console.error('Stage 10.6 verification crashed:', err);
  process.exit(1);
});
