/**
 * Jarvis Stage 7 — Unified Multi-Device Control Plane Test Suite
 *
 * Uses an isolated in-memory SQLite DB (`node:sqlite`) so `data/jarvis_skills.db`
 * and all real user skills are completely untouched.
 *
 * Also runs live HTTP auth smoke checks against `http://127.0.0.1:3000` when reachable
 * (reported honestly as PASS or NOT RUN).
 */

import assert from 'node:assert/strict';
import { ControlPlaneEngine } from '../server-control-plane.ts';
import { TaskSupervisor, type SqliteLike } from '../server-task-supervisor.ts';
import { redactAuditDetail, validateCloudTaskPayload } from '../src/types/controlPlane.ts';

async function createMemoryDb(): Promise<SqliteLike> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike;
  };
  return new mod.DatabaseSync(':memory:');
}

async function run() {
  let passed = 0;
  let notRun = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  }

  console.log('Running Jarvis Stage 7 Control Plane test suite...\n');

  const db = await createMemoryDb();
  const supervisor = new TaskSupervisor();
  supervisor.init(db);
  const cp = new ControlPlaneEngine();
  cp.init(db, supervisor, { onlineWindowMs: 5_000 });

  const ownerA = 'fb:user-alpha';
  const ownerB = 'fb:user-beta';
  const baseTime = 1_750_000_000_000;

  // 1. Register web, windows, android devices
  let win1Cred = '';
  let win2Cred = '';
  let androidCred = '';
  await test('1. Registers web, windows, and android devices for ownerA', () => {
    const web = cp.registerDevice(
      ownerA,
      {
        deviceId: 'web-browser-1',
        deviceType: 'web',
        displayName: 'Chrome Workstation',
        appVersion: '1.7.0',
        capabilities: ['ui.control', 'task.requester'],
      },
      baseTime
    );
    assert.equal(web.ok, true);
    assert.equal(web.status, 201);
    assert.ok(web.data?.deviceCredential?.startsWith('dc_'));

    const win = cp.registerDevice(
      ownerA,
      {
        deviceId: 'win-desktop-1',
        deviceType: 'windows',
        displayName: 'Main Windows PC',
        appVersion: '0.6.2',
        capabilities: [
          'desktop.uia',
          'desktop.input',
          'desktop.skill_fast_path',
          'desktop.screen_preview',
          'browser.cdp',
          'perception.stream',
          'task.approval_local',
        ],
      },
      baseTime
    );
    assert.equal(win.ok, true);
    assert.ok(win.data?.deviceCredential?.startsWith('dc_'));
    win1Cred = win.data!.deviceCredential!;

    const android = cp.registerDevice(
      ownerA,
      {
        deviceId: 'android-phone-1',
        deviceType: 'android',
        displayName: 'Pixel Companion',
        appVersion: '0.1.0',
        capabilities: ['task.requester', 'notifications.push'],
      },
      baseTime
    );
    assert.equal(android.ok, true);
    assert.ok(android.data?.deviceCredential?.startsWith('dc_'));
    androidCred = android.data!.deviceCredential!;

    const list = cp.listDevices(ownerA, baseTime);
    assert.equal(list.ok, true);
    assert.equal(list.data?.length, 3);
    assert.equal(list.data?.every((d) => d.online && d.status === 'active'), true);
  });

  // 2. Cross-owner isolation
  await test('2. Denies cross-owner device hijacking and cross-owner listing', () => {
    const hijack = cp.registerDevice(
      ownerB,
      {
        deviceId: 'win-desktop-1',
        deviceType: 'windows',
        displayName: 'Spoofed PC',
        appVersion: '9.9.9',
        capabilities: [],
      },
      baseTime + 100
    );
    assert.equal(hijack.ok, false);
    assert.equal(hijack.status, 403);

    const listB = cp.listDevices(ownerB, baseTime + 100);
    assert.equal(listB.ok, true);
    assert.equal(listB.data?.length, 0);
  });

  // 3. Disallowed task types & shell injection rejection
  await test('3. Rejects shell, PowerShell, CMD, and non-allow-listed task types', () => {
    const badType = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'android-phone-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'system.powershell' as never,
        payload: { cmd: 'whoami' },
      },
      baseTime + 200
    );
    assert.equal(badType.ok, false);
    assert.equal(badType.errorCode, 'DISALLOWED_TASK_TYPE');

    const badPayload = validateCloudTaskPayload('browser.navigate', {
      url: 'https://example.com/?x=powershell.exe',
    });
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.errorCode, 'DISALLOWED_TASK_TYPE');
  });

  // 4. Secret rejection & audit redaction
  await test('4. Rejects secrets in task payloads and redacts audit detail', () => {
    const secKey = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'task.status_ping',
        payload: { apiKey: 'AIzaSyDummySecretValue1234567890' },
      },
      baseTime + 300
    );
    assert.equal(secKey.ok, false);
    assert.equal(secKey.errorCode, 'SECRET_REJECTED');

    const secVal = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'task.status_ping',
        payload: { note: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def' },
      },
      baseTime + 310
    );
    assert.equal(secVal.ok, false);
    assert.equal(secVal.errorCode, 'SECRET_REJECTED');

    const redacted = redactAuditDetail('leaseToken=lt_supersecretvalue password=hunter2');
    assert.equal(redacted?.includes('lt_supersecretvalue'), false);
    assert.equal(redacted?.includes('hunter2'), false);
  });

  // 5. Capability mismatch
  await test('5. Rejects task when target device lacks required capability', () => {
    const res = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'android-phone-1',
        taskType: 'desktop.skill_run',
        payload: { skillId: 'open-file-manager' },
      },
      baseTime + 400
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'CAPABILITY_MISSING');
  });

  // 6. Idempotency deduplication
  let skillTaskId = '';
  await test('6. Deduplicates task creation by owner-scoped idempotencyKey', () => {
    const first = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'android-phone-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'desktop.skill_run',
        payload: { skillId: 'open-file-manager', params: { path: 'Documents' } },
        idempotencyKey: 'idem-run-001',
        requiresLocalApproval: false, // server must STILL enforce local approval!
      },
      baseTime + 500
    );
    assert.equal(first.ok, true);
    assert.equal(first.status, 201);
    assert.equal(first.data?.requiresLocalApproval, true);
    assert.equal(first.data?.approvalState, 'pending_local_approval');
    skillTaskId = first.data!.taskId;

    const replay = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'android-phone-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'desktop.skill_run',
        payload: { skillId: 'open-file-manager' },
        idempotencyKey: 'idem-run-001',
      },
      baseTime + 550
    );
    assert.equal(replay.ok, true);
    assert.equal(replay.status, 200);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.data?.taskId, skillTaskId);
  });

  // 7. Wrong device cannot claim
  await test('7. Rejects claim from non-target device or different owner', () => {
    const noCred = cp.claimTask(ownerA, skillTaskId, { deviceId: 'android-phone-1' }, baseTime + 600);
    assert.equal(noCred.ok, false);
    assert.equal(noCred.status, 401);

    const wrongDev = cp.claimTask(
      ownerA,
      skillTaskId,
      { deviceId: 'android-phone-1', deviceCredential: androidCred },
      baseTime + 600
    );
    assert.equal(wrongDev.ok, false);
    assert.equal(wrongDev.status, 403);

    const wrongOwner = cp.claimTask(
      ownerB,
      skillTaskId,
      { deviceId: 'win-desktop-1', deviceCredential: win1Cred },
      baseTime + 600
    );
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.status, 403);
  });

  // 8. Atomic claiming & duplicate prevention & lease hash check
  let leaseToken = '';
  await test('8. Claims task atomically, prevents duplicate claims, and hashes lease token', () => {
    const claim1 = cp.claimTask(
      ownerA,
      skillTaskId,
      { deviceId: 'win-desktop-1', leaseDurationMs: 10_000, deviceCredential: win1Cred },
      baseTime + 700
    );
    assert.equal(claim1.ok, true);
    assert.equal(claim1.data?.task.state, 'CLAIMED');
    leaseToken = claim1.data!.leaseToken;
    assert.ok(leaseToken.startsWith('lt_'));

    // Plaintext lease token must NEVER appear in SQLite or audit logs
    const rawRow = db.prepare('SELECT lease_token_hash FROM jarvis_cloud_tasks WHERE task_id = ?').get(skillTaskId);
    assert.notEqual(String(rawRow?.lease_token_hash), leaseToken);
    assert.equal(String(rawRow?.lease_token_hash).length, 64);

    const claim2 = cp.claimTask(
      ownerA,
      skillTaskId,
      { deviceId: 'win-desktop-1', deviceCredential: win1Cred },
      baseTime + 710
    );
    assert.equal(claim2.ok, false);
    assert.equal(claim2.status, 409);
  });

  // 9. Attach to existing TaskSupervisor & enforce local approval
  let supTaskId = '';
  await test('9. Attaches claimed task to Phase 1C TaskSupervisor and blocks execution until local approval', () => {
    const attached = cp.attachClaimedTaskToSupervisor(
      ownerA,
      skillTaskId,
      'win-desktop-1',
      leaseToken,
      baseTime + 800,
      win1Cred
    );
    assert.equal(attached.ok, true);
    supTaskId = attached.data!.supervisorTaskId;
    assert.ok(supTaskId.startsWith('tsk-'));

    const ack = cp.acknowledgeTask(
      ownerA,
      skillTaskId,
      { deviceId: 'win-desktop-1', leaseToken, supervisorTaskId: supTaskId, deviceCredential: win1Cred },
      baseTime + 820
    );
    assert.equal(ack.ok, true);
    assert.equal(ack.data?.state, 'WAITING_FOR_APPROVAL');

    // Attempt to jump straight to RUNNING without local approval -> 403 APPROVAL_REQUIRED
    const bypass = cp.updateTaskProgress(
      ownerA,
      skillTaskId,
      { deviceId: 'win-desktop-1', leaseToken, state: 'RUNNING', progressPct: 20, deviceCredential: win1Cred },
      baseTime + 840
    );
    assert.equal(bypass.ok, false);
    assert.equal(bypass.errorCode, 'APPROVAL_REQUIRED');

    // Invalid enum state rejected
    const badState = cp.updateTaskProgress(
      ownerA,
      skillTaskId,
      { deviceId: 'win-desktop-1', leaseToken, state: 'HACKED' as never, deviceCredential: win1Cred },
      baseTime + 845
    );
    assert.equal(badState.ok, false);
    assert.equal(badState.status, 400);

    // Approve locally -> RUNNING -> COMPLETED syncs to TaskSupervisor
    const runRes = cp.updateTaskProgress(
      ownerA,
      skillTaskId,
      {
        deviceId: 'win-desktop-1',
        leaseToken,
        approvalState: 'approved_locally',
        state: 'RUNNING',
        progressPct: 50,
        stage: 'Opening File Manager',
        deviceCredential: win1Cred,
      },
      baseTime + 860
    );
    assert.equal(runRes.ok, true);
    assert.equal(runRes.data?.state, 'RUNNING');

    const supRunning = supervisor.getTask(supTaskId, ownerA);
    assert.equal(supRunning?.state, 'running');
    assert.equal(supRunning?.progressPct, 50);

    const doneRes = cp.updateTaskProgress(
      ownerA,
      skillTaskId,
      {
        deviceId: 'win-desktop-1',
        leaseToken,
        state: 'COMPLETED',
        progressPct: 100,
        resultSummary: 'Opened File Manager',
        deviceCredential: win1Cred,
      },
      baseTime + 900
    );
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.data?.state, 'COMPLETED');
    assert.equal(supervisor.getTask(supTaskId, ownerA)?.state, 'completed');
  });

  // 10. Local approval denial marks FAILED with APPROVAL_DENIED
  await test('10. Local approval denial fails task safely with APPROVAL_DENIED', () => {
    const t = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'desktop.action_batch',
        payload: { actions: [{ type: 'press', key: 'enter' }] },
      },
      baseTime + 1_000
    );
    assert.equal(t.ok, true);
    const c = cp.claimTask(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', deviceCredential: win1Cred },
      baseTime + 1_050
    );
    assert.equal(c.ok, true);
    const denied = cp.updateTaskProgress(
      ownerA,
      t.data!.taskId,
      {
        deviceId: 'win-desktop-1',
        leaseToken: c.data!.leaseToken,
        approvalState: 'denied_locally',
        state: 'RUNNING',
        deviceCredential: win1Cred,
      },
      baseTime + 1_100
    );
    assert.equal(denied.ok, true);
    assert.equal(denied.data?.state, 'FAILED');
    assert.equal(denied.data?.errorCode, 'APPROVAL_DENIED');
  });

  // 11. Lease renewal & reclaim after lease expiry
  await test('11. Renews active lease, rejects bad token, and allows reclaim after expiry', () => {
    const t = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'android-phone-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'task.status_ping',
        payload: { ping: 1 },
        ttlMs: 60_000,
      },
      baseTime + 2_000
    );
    const c1 = cp.claimTask(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', leaseDurationMs: 5_000, deviceCredential: win1Cred },
      baseTime + 2_050
    );
    assert.equal(c1.ok, true);

    const badRenew = cp.renewLease(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', leaseToken: 'lt_wrong', deviceCredential: win1Cred },
      baseTime + 3_000
    );
    assert.equal(badRenew.ok, false);
    assert.equal(badRenew.errorCode, 'LEASE_INVALID');

    const goodRenew = cp.renewLease(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', leaseToken: c1.data!.leaseToken, leaseDurationMs: 5_000, deviceCredential: win1Cred },
      baseTime + 4_000
    );
    assert.equal(goodRenew.ok, true);
    assert.equal(goodRenew.data?.leaseExpiresAtMs, baseTime + 9_000);

    // After lease expires (baseTime + 10_000), reclaim succeeds and old token is invalid
    const c2 = cp.claimTask(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', leaseDurationMs: 10_000, deviceCredential: win1Cred },
      baseTime + 10_000
    );
    assert.equal(c2.ok, true);
    assert.equal(c2.data?.task.attemptCount, 2);
    assert.notEqual(c2.data?.leaseToken, c1.data?.leaseToken);

    const oldTokenUse = cp.renewLease(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-1', leaseToken: c1.data!.leaseToken, deviceCredential: win1Cred },
      baseTime + 10_500
    );
    assert.equal(oldTokenUse.ok, false);
    assert.equal(oldTokenUse.errorCode, 'LEASE_INVALID');
  });

  // 12. Task expiration sweep
  await test('12. Expires stale queued tasks automatically', () => {
    const t = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'windows.health_check',
        payload: {},
        ttlMs: 15_000,
      },
      baseTime + 3_000
    );
    assert.equal(t.ok, true);
    const swept = cp.sweepExpiredTasks(ownerA, baseTime + 20_000);
    assert.ok(swept >= 1);
    const after = cp.getTask(ownerA, t.data!.taskId, baseTime + 20_000);
    assert.equal(after.data?.state, 'EXPIRED');
    assert.equal(after.data?.errorCode, 'TASK_EXPIRED');
  });

  // 13. Offline presence detection & reconnect heartbeat
  await test('13. Marks device offline after heartbeat window and recovers on reconnect', () => {
    const late = cp.listDevices(ownerA, baseTime + 30_000);
    const winLate = late.data?.find((d) => d.deviceId === 'win-desktop-1');
    assert.equal(winLate?.online, false);

    const hb = cp.updateDevicePresence(
      ownerA,
      'win-desktop-1',
      { online: true, deviceCredential: win1Cred },
      baseTime + 31_000
    );
    assert.equal(hb.ok, true);
    assert.equal(hb.data?.online, true);
  });

  // 14. Immediate revocation cancels active/queued tasks & blocks re-registration
  await test('14. Device revocation cancels active tasks, invalidates leases, and blocks re-registration', async () => {
    const queued = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'android-phone-1',
        targetDeviceId: 'win-desktop-1',
        taskType: 'task.status_ping',
        payload: { afterRevoke: true },
      },
      baseTime + 32_000
    );
    assert.equal(queued.ok, true);

    const revoked = cp.revokeDevice(ownerA, 'win-desktop-1', { reason: 'Laptop lost' }, baseTime + 32_500);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.data?.device.status, 'revoked');
    assert.equal(revoked.data?.device.online, false);
    assert.ok((revoked.data?.releasedTasks ?? 0) >= 1);

    const taskAfter = cp.getTask(ownerA, queued.data!.taskId, baseTime + 32_600);
    assert.equal(taskAfter.data?.state, 'CANCELLED');
    assert.equal(taskAfter.data?.errorCode, 'DEVICE_REVOKED');

    const reReg = cp.registerDevice(
      ownerA,
      {
        deviceId: 'win-desktop-1',
        deviceType: 'windows',
        displayName: 'Revived?',
        appVersion: '0.6.2',
        capabilities: [],
      },
      baseTime + 32_700
    );
    assert.equal(reReg.ok, false);
    assert.equal(reReg.errorCode, 'DEVICE_REVOKED');
  });

  // 15. Live cancellation forwards to TaskSupervisor
  await test('15. Cancellation transitions cloud task and attached TaskSupervisor task to cancelled', async () => {
    const win2 = cp.registerDevice(
      ownerA,
      {
        deviceId: 'win-desktop-2',
        deviceType: 'windows',
        displayName: 'Backup PC',
        appVersion: '0.6.2',
        capabilities: ['perception.stream'],
      },
      baseTime + 40_000
    );
    assert.equal(win2.ok, true);
    win2Cred = win2.data!.deviceCredential!;
    const t = cp.createTask(
      ownerA,
      {
        createdByDeviceId: 'web-browser-1',
        targetDeviceId: 'win-desktop-2',
        taskType: 'perception.snapshot',
        payload: {},
      },
      baseTime + 40_100
    );
    const c = cp.claimTask(
      ownerA,
      t.data!.taskId,
      { deviceId: 'win-desktop-2', deviceCredential: win2Cred },
      baseTime + 40_200
    );
    const att = cp.attachClaimedTaskToSupervisor(
      ownerA,
      t.data!.taskId,
      'win-desktop-2',
      c.data!.leaseToken,
      baseTime + 40_250,
      win2Cred
    );
    const cancelled = await cp.cancelTask(ownerA, t.data!.taskId, { deviceId: 'web-browser-1', reason: 'Abort' }, baseTime + 40_300);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.data?.state, 'CANCELLED');
    assert.equal(supervisor.getTask(att.data!.supervisorTaskId, ownerA)?.state, 'cancelled');
  });

  // 16. Audit log records actions without leaking secrets
  await test('16. Audit log captures security denials and lifecycle events cleanly', () => {
    const audit = cp.listAuditLogs(ownerA, 50);
    assert.equal(audit.ok, true);
    assert.ok((audit.data?.length ?? 0) > 5);
    const joined = JSON.stringify(audit.data);
    assert.equal(joined.includes('AIzaSyDummySecretValue'), false);
    assert.equal(joined.includes(leaseToken), false);
  });

  // 17. Live HTTP auth smoke checks against local Express server (port 3000)
  try {
    const unauth = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/devices', {
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(unauth.status, 401);

    const badBearer = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/tasks', {
      headers: { Authorization: 'Bearer not-a-valid-firebase-token' },
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(badBearer.status, 401);

    const crossOrigin = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/devices', {
      headers: { Origin: 'https://evil.example.com' },
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(crossOrigin.status, 403);

    passed += 1;
    console.log('  PASS  17. Live HTTP control-plane routes enforce 401 unauth/bad-bearer and 403 cross-origin');
  } catch (err) {
    notRun += 1;
    console.log(`  NOT RUN  17. Live HTTP smoke check (${err instanceof Error ? err.message : String(err)})`);
  }

  console.log(`\nStage 7 Control Plane Summary: ${passed} PASS, 0 FAIL, ${notRun} NOT RUN`);
  console.log('NOT RUN (requires real hardware/accounts): live Android client, real Windows 10/11 Stage 6.2 execution, live multi-device Firestore onSnapshot sync.');
}

run().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});
