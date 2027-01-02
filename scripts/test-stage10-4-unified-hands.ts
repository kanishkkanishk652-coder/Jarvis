/**
 * Stage 10.4: Unified High-Performance Hands Engine Verification Script
 *
 * Tests all 10 required scenarios against the real `server-unified-hands-core.ts`:
 *  1. Deterministic zero-AI execution (saved skill + native shortcut)
 *  2. Parameterized skill binding and batch build
 *  3. Batch ordering, parallel-safe grouping, and precondition validation
 *  4. Immediate cancellation mid-batch
 *  5. Stale UI cache invalidation on screen/context change
 *  6. Unexpected screen recovery (bounded retry on transient failure)
 *  7. Duplicate-action prevention (non-idempotent actions never auto-retried)
 *  8. Windows & Android adapter compatibility enforcement
 *  9. Cross-account isolation (telemetry, skills, perception epochs)
 * 10. Permission & approval enforcement (sensitive/visual consent + approval gate)
 *
 * Clearly distinguishes real engine timings from simulated adapter timings.
 */

import { performance } from 'node:perf_hooks';
import {
  compileSkillMetadata,
  ensureHandsRegistryReady,
  upsertSkillSync,
  deleteSkillSync,
} from '../server-hands-engine.ts';
import {
  buildUnifiedStepsFromSkill,
  canAutoRetryStep,
  executeUnifiedHandsBatch,
  getPerceptionEpoch,
  getUnifiedHandsTelemetry,
  groupStepsForBatchExecution,
  invalidatePerceptionEpoch,
  isNonIdempotentAction,
  resetUnifiedHandsForOwner,
  routeUnifiedHandsIntent,
  selectAdaptiveObservationLevel,
  type HandsPlatformAdapter,
  type UnifiedHandsActionStep,
} from '../server-unified-hands-core.ts';

function makeSimulatedAdapter(
  platform: 'windows' | 'android',
  opts?: {
    failFirstStepOnce?: boolean;
    failPermanentNonIdempotent?: boolean;
    screenChangeOnStepId?: string;
    visualConsentGranted?: boolean;
    abortOnStepId?: string;
    controller?: AbortController;
  }
): HandsPlatformAdapter & { calls: string[]; refreshes: string[] } {
  const calls: string[] = [];
  const refreshes: string[] = [];
  let failedOnce = false;
  return {
    platform,
    calls,
    refreshes,
    getCapabilities() {
      return {
        platform,
        system: platform === 'windows',
        browser: platform === 'windows',
        uia: platform === 'windows',
        accessibility: platform === 'android',
        vision: Boolean(opts?.visualConsentGranted),
        visualConsentGranted: Boolean(opts?.visualConsentGranted),
      };
    },
    async executeStep(step) {
      calls.push(step.id);
      if (opts?.abortOnStepId === step.id && opts.controller) {
        opts.controller.abort();
      }
      if (opts?.failFirstStepOnce && !failedOnce) {
        failedOnce = true;
        return { ok: false, transient: true, screenChanged: true, activeContext: 'dialog_popup', error: 'Transient UI stall', simulated: true };
      }
      if (opts?.failPermanentNonIdempotent && isNonIdempotentAction(step)) {
        return { ok: false, transient: true, error: 'Network timeout during payment submit', simulated: true };
      }
      return {
        ok: true,
        screenChanged: opts?.screenChangeOnStepId === step.id,
        activeContext: platform === 'windows' ? 'dashboard_window' : 'com.example.dashboard',
        simulated: true,
      };
    },
    async refreshObservation(level) {
      refreshes.push(level);
      return { ok: true, epoch: Date.now(), activeContext: 'refreshed', simulated: true };
    },
  };
}

async function runStage104Tests() {
  console.log('=== STAGE 10.4 UNIFIED HIGH-PERFORMANCE HANDS ENGINE VERIFICATION ===');
  await ensureHandsRegistryReady();

  const ownerA = 'fb:test_owner_uid';
  const ownerB = 'fb:other_owner_uid';
  const skillId = 'stage104-unified-bench';
  resetUnifiedHandsForOwner(ownerA);
  resetUnifiedHandsForOwner(ownerB);
  try {
    deleteSkillSync(skillId, ownerA);
  } catch {}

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

  // Seed owner-A skill
  const { skill } = compileSkillMetadata({
    id: skillId,
    name: 'Quick Dashboard Refresh',
    description: 'Refreshes team dashboard with zero AI calls',
    triggers: ['refresh dashboard', 'sync metrics for {{team}}'],
    aliases: ['refresh dash'],
    steps: [
      { mode: 'system', action: 'find_window', title: 'Dashboard' },
      { mode: 'uia', action: 'ui_click', controlName: 'Refresh Button' },
    ],
    source: 'fast_path',
  });
  upsertSkillSync(skill, false, ownerA);

  // 1. Deterministic zero-AI execution (saved skill + native shortcut)
  console.log('\n--- 1. Deterministic Zero-AI Execution ---');
  const tRoute0 = performance.now();
  const skillRoute = routeUnifiedHandsIntent('refresh dashboard', ownerA, 'windows');
  const routeMs = performance.now() - tRoute0;
  assert(skillRoute.tier === 'skill' && skillRoute.aiCallsRequired === 0, 'Saved skill routed with 0 AI calls');
  const nativeRoute = routeUnifiedHandsIntent('scroll down', ownerA, 'android');
  assert(nativeRoute.tier === 'deterministic_native' && nativeRoute.aiCallsRequired === 0, 'Android native shortcut routed with 0 AI calls');
  console.log(`  [REAL TIMING] Route lookup latency: ${routeMs.toFixed(2)}ms (simulated=false)`);

  // 2. Parameterized skill binding
  console.log('\n--- 2. Parameterized Skill Binding ---');
  const paramRoute = routeUnifiedHandsIntent('sync metrics for Engineering', ownerA, 'windows', {
    variables: { team: 'Engineering' },
  });
  const built = buildUnifiedStepsFromSkill(paramRoute.matchedSkill || skill, { team: 'Engineering' }, {
    system: true,
    browser: true,
    uia: true,
    vision: false,
  });
  assert(built.ok && built.steps.length === 2, 'Parameterized skill compiled into ordered unified batch');

  // 3. Batch ordering, parallel-safe grouping & preconditions
  console.log('\n--- 3. Batch Ordering, Parallel Grouping & Preconditions ---');
  const mixedSteps: UnifiedHandsActionStep[] = [
    { id: 's1', mode: 'uia', action: 'ui_click', targetLabel: 'Open Dashboard' },
    { id: 's2', mode: 'system', action: 'open_url', url: 'https://example.com', parallelSafe: true },
    { id: 's3', mode: 'system', action: 'open_url', url: 'https://example.org', parallelSafe: true },
    { id: 's4', mode: 'uia', action: 'click', targetLabel: 'Save', precondition: { requireUnchangedEpoch: 999 } },
  ];
  const groups = groupStepsForBatchExecution(mixedSteps);
  assert(groups.length === 3 && groups[1].length === 2, 'Consecutive parallel-safe steps grouped while preserving order');
  const winAdapter = makeSimulatedAdapter('windows');
  const precondRes = await executeUnifiedHandsBatch({ ownerId: ownerA, adapter: winAdapter, steps: [mixedSteps[3]] });
  assert(!precondRes.ok && precondRes.cacheInvalidations >= 1 && winAdapter.calls.length === 0, 'Stale precondition blocks dispatch and triggers observation refresh');

  // 4. Cancellation mid-batch
  console.log('\n--- 4. Cancellation Mid-Batch ---');
  const abortCtrl = new AbortController();
  const cancelAdapter = makeSimulatedAdapter('android', { abortOnStepId: 'a1', controller: abortCtrl });
  const cancelRes = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: cancelAdapter,
    signal: abortCtrl.signal,
    steps: [
      { id: 'a1', mode: 'accessibility', action: 'tap', targetLabel: 'Menu' },
      { id: 'a2', mode: 'accessibility', action: 'scroll', direction: 'down' },
    ],
  });
  assert(cancelRes.cancelled && cancelAdapter.calls.length === 1, 'Cancellation stops batch immediately after current step');

  // 5. Stale UI cache invalidation
  console.log('\n--- 5. Stale UI Cache Invalidation ---');
  const epochBefore = getPerceptionEpoch(ownerA, 'windows');
  const cacheHit = selectAdaptiveObservationLevel({
    ownerId: ownerA,
    platform: 'windows',
    appContext: 'dashboard_window',
    expectedEpoch: epochBefore,
    screenChangedRecently: false,
  });
  assert(cacheHit.level === 'cached' && cacheHit.cacheValid, 'Unchanged epoch reuses cached perception state');
  const epochAfter = invalidatePerceptionEpoch(ownerA, 'windows');
  const cacheMiss = selectAdaptiveObservationLevel({
    ownerId: ownerA,
    platform: 'windows',
    appContext: 'dashboard_window',
    expectedEpoch: epochBefore,
    target: 'Refresh Button',
  });
  assert(epochAfter > epochBefore && !cacheMiss.cacheValid && cacheMiss.level === 'targeted', 'Changed epoch invalidates cache and selects targeted refresh');

  // 6. Unexpected screen recovery
  console.log('\n--- 6. Unexpected Screen Recovery ---');
  const recoverAdapter = makeSimulatedAdapter('windows', { failFirstStepOnce: true });
  const recoverRes = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: recoverAdapter,
    maxRetriesPerStep: 1,
    steps: [{ id: 'r1', mode: 'uia', action: 'click', targetLabel: 'Refresh Button' }],
  });
  assert(
    recoverRes.ok && recoverRes.recoveryAttempts === 1 && recoverAdapter.refreshes.length >= 1,
    'Transient screen interruption triggers adaptive refresh and bounded recovery'
  );

  // 7. Duplicate-action prevention (non-idempotent actions)
  console.log('\n--- 7. Duplicate-Action Prevention (Non-Idempotent Guard) ---');
  const payStep: UnifiedHandsActionStep = { id: 'p1', mode: 'uia', action: 'pay', targetLabel: 'Pay Now' };
  assert(isNonIdempotentAction(payStep) && !canAutoRetryStep(payStep, { transient: true, attemptsSoFar: 0, maxRetries: 2 }), 'Payment action blocked from automatic retry');
  const dupAdapter = makeSimulatedAdapter('windows', { failPermanentNonIdempotent: true });
  const dupRes = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: dupAdapter,
    approvedStepIds: new Set(['p1']),
    maxRetriesPerStep: 2,
    steps: [payStep],
  });
  assert(!dupRes.ok && dupAdapter.calls.length === 1 && dupRes.recoveryAttempts === 0, 'Non-idempotent failure executes exactly once with 0 retries');

  // 8. Windows & Android adapter compatibility enforcement
  console.log('\n--- 8. Cross-Platform Adapter Compatibility ---');
  const andrAdapter = makeSimulatedAdapter('android');
  const mismatch1 = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: andrAdapter,
    steps: [{ id: 'm1', mode: 'uia', action: 'click', targetLabel: 'Start' }],
  });
  const mismatch2 = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: winAdapter,
    steps: [{ id: 'm2', mode: 'accessibility', action: 'tap', targetLabel: 'OK' }],
  });
  assert(!mismatch1.ok && mismatch1.results[0].blockedBySafety === true, 'Windows UIA step blocked on Android adapter');
  assert(!mismatch2.ok && mismatch2.results[0].blockedBySafety === true, 'Android Accessibility step blocked on Windows adapter');

  // 9. Cross-account isolation
  console.log('\n--- 9. Cross-Account Isolation ---');
  const otherRoute = routeUnifiedHandsIntent('refresh dashboard', ownerB, 'windows');
  const telemA = getUnifiedHandsTelemetry(ownerA);
  const telemB = getUnifiedHandsTelemetry(ownerB);
  assert(otherRoute.tier !== 'skill', 'Owner B cannot match Owner A saved skills');
  assert(telemA.windows.runs > 0 && telemB.windows.runs === 0 && telemB.android.runs === 0, 'Telemetry and runs are strictly isolated per account');

  // 10. Permission & approval enforcement
  console.log('\n--- 10. Permission & Approval Enforcement ---');
  const unapprovedRes = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: winAdapter,
    steps: [{ id: 'u1', mode: 'uia', action: 'publish', targetLabel: 'Publish Video' }],
  });
  const noVisualConsentRes = await executeUnifiedHandsBatch({
    ownerId: ownerA,
    adapter: makeSimulatedAdapter('android', { visualConsentGranted: false }),
    steps: [{ id: 'v1', mode: 'vision', action: 'click', targetLabel: 'Icon' }],
  });
  assert(unapprovedRes.pausedForApproval && unapprovedRes.results[0].blockedByApproval === true, 'Consequential action pauses for explicit approval');
  assert(!noVisualConsentRes.ok && noVisualConsentRes.results[0].blockedBySafety === true, 'Visual action blocked without active visual capture consent');

  // Separate real vs simulated summary
  console.log('\n--- Benchmark Summary (Real vs Simulated Clearly Separated) ---');
  console.log(`  [REAL] Skill route lookup: ${routeMs.toFixed(2)}ms (aiCalls=0, simulated=false)`);
  console.log(`  [SIMULATED ADAPTER] Windows telemetry: runs=${telemA.windows.runs}, avg=${telemA.windows.avgLatencyMs}ms, simulatedRuns=${telemA.windows.simulatedRuns}`);
  console.log(`  [SIMULATED ADAPTER] Android telemetry: runs=${telemA.android.runs}, avg=${telemA.android.avgLatencyMs}ms, simulatedRuns=${telemA.android.simulatedRuns}`);

  // Cleanup
  try {
    deleteSkillSync(skillId, ownerA);
  } catch {}
  resetUnifiedHandsForOwner(ownerA);
  resetUnifiedHandsForOwner(ownerB);

  console.log(`\n=== STAGE 10.4 VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
}

runStage104Tests().catch((err) => {
  console.error('Stage 10.4 verification crashed:', err);
  process.exit(1);
});
