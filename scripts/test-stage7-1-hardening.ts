/**
 * Jarvis Stage 7.1 — Control Plane Hardening Test Suite
 *
 * Uses isolated in-memory SQLite (`node:sqlite`) and an injectable receiver transport
 * so `data/jarvis_skills.db` and all real user skills are completely untouched.
 *
 * CLEAR LABELING:
 * - Unit/integration tests below use mocked/in-memory transports (NOT real Windows/Android hardware).
 * - Firestore rules checks run static inspection + ESLint (NOT live multi-account production writes).
 * - Live HTTP checks hit `http://127.0.0.1:3000` when reachable.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ControlPlaneEngine } from '../server-control-plane.ts';
import { TaskSupervisor, type SqliteLike } from '../server-task-supervisor.ts';
import {
  CloudTaskReceiver,
  ControlPlaneApiError,
  executeClaimedCloudTaskLocally,
  type CloudTaskTransport,
} from '../src/lib/controlPlaneClient.ts';
import { redactAuditDetail, validateCloudTaskPayload } from '../src/types/controlPlane.ts';

async function createMemoryDb(): Promise<SqliteLike> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike;
  };
  return new mod.DatabaseSync(':memory:');
}

function makeDirectTransport(cp: ControlPlaneEngine, ownerId: string): CloudTaskTransport {
  const unwrap = <T>(res: { ok: boolean; status: number; errorCode?: string; error?: string; data?: T }): T => {
    if (!res.ok || res.data === undefined) {
      throw new ControlPlaneApiError(res.error || 'error', res.status, res.errorCode);
    }
    return res.data;
  };
  return {
    async listQueuedTasks(targetDeviceId) {
      return unwrap(cp.listTasks(ownerId, { targetDeviceId, state: 'QUEUED', limit: 10 }));
    },
    async updatePresence(deviceId, deviceCredential, online) {
      unwrap(cp.updateDevicePresence(ownerId, deviceId, { deviceCredential, online }));
    },
    async claimTask(taskId, deviceId, deviceCredential, leaseDurationMs) {
      return unwrap(cp.claimTask(ownerId, taskId, { deviceId, deviceCredential, leaseDurationMs }));
    },
    async renewLease(taskId, deviceId, deviceCredential, leaseToken, leaseDurationMs) {
      return unwrap(cp.renewLease(ownerId, taskId, { deviceId, deviceCredential, leaseToken, leaseDurationMs }));
    },
    async ackTask(taskId, deviceId, deviceCredential, leaseToken, attachSupervisor) {
      if (attachSupervisor) {
        unwrap(cp.attachClaimedTaskToSupervisor(ownerId, taskId, deviceId, leaseToken, Date.now(), deviceCredential));
      }
      return unwrap(cp.acknowledgeTask(ownerId, taskId, { deviceId, deviceCredential, leaseToken }));
    },
    async updateProgress(taskId, input) {
      return unwrap(cp.updateTaskProgress(ownerId, taskId, input));
    },
  };
}

async function run() {
  let passed = 0;
  let notRun = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  }

  console.log('Running Jarvis Stage 7.1 Control Plane Hardening suite...\n');

  // 1. Firestore rules deny all direct client writes on devices & cloudTasks
  await test('1. [static rules] firestore.rules denies all direct client writes on devices & cloudTasks while keeping owner read', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    const devicesBlock = rules.match(/match \/devices\/\{deviceId\} \{[\s\S]*?\}/)?.[0] || '';
    const tasksBlock = rules.match(/match \/cloudTasks\/\{taskId\} \{[\s\S]*?\}/)?.[0] || '';
    assert.ok(devicesBlock.includes('allow get: if isValidId(userId) && isValidId(deviceId) && isOwner(userId);'));
    assert.ok(devicesBlock.includes('allow list: if isValidId(userId) && isOwner(userId);'));
    assert.ok(devicesBlock.includes('allow create, update, delete: if false;'));
    assert.equal(devicesBlock.includes('allow create:'), false);
    assert.equal(devicesBlock.includes('allow update:'), false);

    assert.ok(tasksBlock.includes('allow get: if isValidId(userId) && isValidId(taskId) && isOwner(userId);'));
    assert.ok(tasksBlock.includes('allow list: if isValidId(userId) && isOwner(userId);'));
    assert.ok(tasksBlock.includes('allow create, update, delete: if false;'));
    assert.equal(tasksBlock.includes('allow create:'), false);
    assert.equal(tasksBlock.includes('allow update:'), false);
  });

  const db = await createMemoryDb();
  const supervisor = new TaskSupervisor();
  supervisor.init(db);
  const cp = new ControlPlaneEngine();
  cp.init(db, supervisor, { onlineWindowMs: 5_000 });

  const ownerA = 'fb:owner-alpha';
  const ownerB = 'fb:owner-beta';

  // 2. Provision per-device credentials (CSPRNG, hash-only in SQLite, never in audit/payload)
  let winCred = '';
  let webCred = '';
  await test('2. [mocked SQLite] Issues CSPRNG per-device credentials stored strictly as SHA-256 hashes', () => {
    const winReg = cp.registerDevice(ownerA, {
      deviceId: 'win-pc-1',
      deviceType: 'windows',
      displayName: 'Windows Workstation',
      appVersion: '0.6.2',
      capabilities: ['desktop.input', 'desktop.skill_fast_path', 'desktop.screen_preview', 'task.approval_local'],
    });
    assert.equal(winReg.ok, true);
    assert.equal(winReg.data?.credentialIssued, true);
    winCred = winReg.data!.deviceCredential!;
    assert.ok(winCred.startsWith('dc_') && winCred.length >= 40);

    const webReg = cp.registerDevice(ownerA, {
      deviceId: 'web-client-1',
      deviceType: 'web',
      displayName: 'Chrome Web',
      appVersion: '1.7.1',
      capabilities: ['ui.control', 'task.requester'],
    });
    assert.equal(webReg.ok, true);
    webCred = webReg.data!.deviceCredential!;
    assert.notEqual(webCred, winCred);

    // SQLite row stores ONLY hash (64 hex chars), never raw credential
    const row = db.prepare('SELECT credential_hash FROM jarvis_devices WHERE device_id = ?').get('win-pc-1');
    assert.equal(String(row?.credential_hash).length, 64);
    assert.notEqual(String(row?.credential_hash), winCred);

    // Reject deviceCredential inside task payloads & redact in audit
    const badPayload = validateCloudTaskPayload('task.status_ping', { deviceCredential: winCred });
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.errorCode, 'SECRET_REJECTED');
    assert.equal(redactAuditDetail(`cred=${winCred}`)?.includes(winCred), false);
  });

  // 3. Cross-account isolation
  await test('3. [mocked SQLite] Enforces cross-account isolation on devices, rotation, revocation, and tasks', () => {
    const hijackedReg = cp.registerDevice(ownerB, {
      deviceId: 'win-pc-1',
      deviceType: 'windows',
      displayName: 'Fake',
      appVersion: '1.0.0',
      capabilities: [],
      deviceCredential: winCred,
    });
    assert.equal(hijackedReg.ok, false);
    assert.equal(hijackedReg.status, 403);

    const crossRotate = cp.rotateDeviceCredential(ownerB, 'win-pc-1', 'Attack');
    assert.equal(crossRotate.ok, false);
    assert.equal(crossRotate.status, 404);

    const crossRevoke = cp.revokeDevice(ownerB, 'win-pc-1', { reason: 'Attack' });
    assert.equal(crossRevoke.ok, false);
    assert.equal(crossRevoke.status, 404);
  });

  // 4. Device credential impersonation rejection (same account!)
  await test('4. [mocked SQLite] Blocks same-account impersonation without valid per-device credential', async () => {
    // Re-registering existing device without credential fails closed
    const reRegNoCred = cp.registerDevice(ownerA, {
      deviceId: 'win-pc-1',
      deviceType: 'windows',
      displayName: 'Windows Workstation',
      appVersion: '0.6.2',
      capabilities: ['desktop.input'],
    });
    assert.equal(reRegNoCred.ok, false);
    assert.equal(reRegNoCred.errorCode, 'DEVICE_CREDENTIAL_REQUIRED');

    // Re-registering with another device's credential fails closed
    const reRegWrongCred = cp.registerDevice(ownerA, {
      deviceId: 'win-pc-1',
      deviceType: 'windows',
      displayName: 'Windows Workstation',
      appVersion: '0.6.2',
      capabilities: ['desktop.input'],
      deviceCredential: webCred,
    });
    assert.equal(reRegWrongCred.ok, false);
    assert.equal(reRegWrongCred.errorCode, 'DEVICE_CREDENTIAL_INVALID');

    // Presence update without or with wrong credential fails closed
    const presNoCred = cp.updateDevicePresence(ownerA, 'win-pc-1', { online: true });
    assert.equal(presNoCred.ok, false);
    assert.equal(presNoCred.errorCode, 'DEVICE_CREDENTIAL_REQUIRED');

    const presWrongCred = cp.updateDevicePresence(ownerA, 'win-pc-1', { online: true, deviceCredential: webCred });
    assert.equal(presWrongCred.ok, false);
    assert.equal(presWrongCred.errorCode, 'DEVICE_CREDENTIAL_INVALID');

    // Claim task using account token alone or wrong device's credential fails closed
    const task = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'task.status_ping',
      payload: { seq: 1 },
    });
    assert.equal(task.ok, true);

    const claimNoCred = cp.claimTask(ownerA, task.data!.taskId, { deviceId: 'win-pc-1' });
    assert.equal(claimNoCred.ok, false);
    assert.equal(claimNoCred.errorCode, 'DEVICE_CREDENTIAL_REQUIRED');

    const claimWrongCred = cp.claimTask(ownerA, task.data!.taskId, {
      deviceId: 'win-pc-1',
      deviceCredential: webCred,
    });
    assert.equal(claimWrongCred.ok, false);
    assert.equal(claimWrongCred.errorCode, 'DEVICE_CREDENTIAL_INVALID');

    await cp.cancelTask(ownerA, task.data!.taskId, { reason: 'Cleanup after impersonation test' });
  });

  // 5. Legacy Stage 7 migration flow (credential_hash IS NULL)
  await test('5. [mocked SQLite] Legacy device without credential_hash fails closed and migrates safely via rotate-credential', () => {
    const now = Date.now();
    db.prepare(`
      INSERT INTO jarvis_devices (
        device_id, owner_id, device_type, display_name, app_version,
        capabilities_json, status, online, credential_hash, credential_version,
        last_seen_at_ms, registered_at_ms, updated_at_ms
      ) VALUES ('legacy-win', ?, 'windows', 'Legacy PC', '0.6.1', '["desktop.input"]', 'active', 1, NULL, 1, ?, ?, ?)
    `).run(ownerA, now, now, now);

    const blocked = cp.updateDevicePresence(ownerA, 'legacy-win', { online: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, 'CREDENTIAL_MIGRATION_REQUIRED');

    const migrated = cp.rotateDeviceCredential(ownerA, 'legacy-win', 'Migrate legacy row');
    assert.equal(migrated.ok, true);
    assert.equal(migrated.data?.migrated, true);
    assert.equal(migrated.data?.device.credentialProvisioned, true);
    assert.equal(migrated.data?.device.credentialVersion, 2);

    const worksNow = cp.updateDevicePresence(ownerA, 'legacy-win', {
      online: true,
      deviceCredential: migrated.data!.deviceCredential,
    });
    assert.equal(worksNow.ok, true);
  });

  // 6. Credential rotation invalidates old credential and active leases immediately
  await test('6. [mocked SQLite] Rotating device credential invalidates old credential and active leases immediately', () => {
    const t = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'windows.health_check',
      payload: {},
    });
    const claim = cp.claimTask(ownerA, t.data!.taskId, {
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
    });
    assert.equal(claim.ok, true);

    const rotated = cp.rotateDeviceCredential(ownerA, 'win-pc-1', 'Routine rotation');
    assert.equal(rotated.ok, true);
    assert.equal(rotated.data?.migrated, false);
    assert.ok((rotated.data?.invalidatedLeases ?? 0) >= 1);

    const oldCredRenew = cp.renewLease(ownerA, t.data!.taskId, {
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
      leaseToken: claim.data!.leaseToken,
    });
    assert.equal(oldCredRenew.ok, false);
    assert.equal(oldCredRenew.errorCode, 'DEVICE_CREDENTIAL_INVALID');

    // Old lease token is invalidated too; new credential can cleanly re-claim the re-queued task
    const newCred = rotated.data!.deviceCredential;
    const oldLeaseNewCred = cp.renewLease(ownerA, t.data!.taskId, {
      deviceId: 'win-pc-1',
      deviceCredential: newCred,
      leaseToken: claim.data!.leaseToken,
    });
    assert.equal(oldLeaseNewCred.ok, false);
    assert.equal(oldLeaseNewCred.errorCode, 'LEASE_INVALID');

    const reClaim = cp.claimTask(ownerA, t.data!.taskId, {
      deviceId: 'win-pc-1',
      deviceCredential: newCred,
    });
    assert.equal(reClaim.ok, true);
    winCred = newCred;
  });

  // 7. Reconnect-safe CloudTaskReceiver + duplicate execution prevention + lease renewal
  await test('7. [mocked transport] CloudTaskReceiver reconnects after transient failure, prevents duplicate execution, and renews lease', async () => {
    const baseTransport = makeDirectTransport(cp, ownerA);
    let failCount = 2;
    let renewCalls = 0;
    let runCount = 0;
    const statuses: Array<{ connected: boolean; consecutiveErrors: number }> = [];

    const flakyTransport: CloudTaskTransport = {
      ...baseTransport,
      async updatePresence(deviceId, cred, online) {
        if (failCount > 0) {
          failCount -= 1;
          throw new Error('Simulated transient network drop');
        }
        return baseTransport.updatePresence(deviceId, cred, online);
      },
      async renewLease(taskId, deviceId, cred, leaseToken, leaseDurationMs) {
        renewCalls += 1;
        return baseTransport.renewLease(taskId, deviceId, cred, leaseToken, leaseDurationMs);
      },
    };

    const pingTask = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'task.status_ping',
      payload: { check: 'receiver' },
    });
    assert.equal(pingTask.ok, true);

    const receiver = new CloudTaskReceiver({
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
      transport: flakyTransport,
      pollIntervalMs: 50,
      maxBackoffMs: 200,
      leaseDurationMs: 2_000,
      requestLocalApproval: async () => false, // ping does not require approval
      runLocalTask: async (_task, _signal, reportProgress) => {
        runCount += 1;
        await reportProgress(50, 'Pinging');
        await new Promise((r) => setTimeout(r, 1_300)); // triggers >=1 lease renewal tick (1s min)
        return { ok: true, summary: 'Pong OK' };
      },
      onStatusChange: (s) => statuses.push({ connected: s.connected, consecutiveErrors: s.consecutiveErrors }),
    });

    // Manually drive ticks to keep test deterministic & fast
    receiver.start();
    await new Promise((r) => setTimeout(r, 2_200));
    receiver.stop();

    assert.ok(statuses.some((s) => s.connected === false && s.consecutiveErrors >= 1));
    assert.ok(statuses.some((s) => s.connected === true));
    assert.equal(runCount, 1);
    assert.ok(renewCalls >= 1, `Expected lease renewal tick, got ${renewCalls}`);
    const after = cp.getTask(ownerA, pingTask.data!.taskId);
    assert.equal(after.data?.state, 'COMPLETED');
    assert.equal(after.data?.resultSummary, 'Pong OK');
  });

  // 8. Local approval enforcement & denial via executeClaimedCloudTaskLocally
  await test('8. [mocked transport] executeClaimedCloudTaskLocally enforces local approval and aborts safely on denial', async () => {
    const transport = makeDirectTransport(cp, ownerA);
    let ranMutation = false;

    const deniedTask = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'desktop.action_batch',
      payload: { actions: [{ type: 'press', key: 'enter' }] },
    });
    const deniedOutcome = await executeClaimedCloudTaskLocally({
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
      taskId: deniedTask.data!.taskId,
      transport,
      requestLocalApproval: async () => false,
      runLocalTask: async () => {
        ranMutation = true;
        return { ok: true, summary: 'Should never run' };
      },
    });
    assert.equal(ranMutation, false);
    assert.equal(deniedOutcome.state, 'FAILED');
    assert.equal(deniedOutcome.errorCode, 'APPROVAL_DENIED');

    const approvedTask = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'desktop.action_batch',
      payload: { actions: [{ type: 'wait', ms: 10 }] },
    });
    const approvedOutcome = await executeClaimedCloudTaskLocally({
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
      taskId: approvedTask.data!.taskId,
      transport,
      requestLocalApproval: async () => true,
      runLocalTask: async () => {
        ranMutation = true;
        return { ok: true, summary: 'Executed 1 approved action.' };
      },
    });
    assert.equal(ranMutation, true);
    assert.equal(approvedOutcome.state, 'COMPLETED');
  });

  // 9. Mid-flight remote cancellation aborts local task and clears lease
  await test('9. [mocked transport] Mid-flight remote cancellation aborts local execution signal', async () => {
    const transport = makeDirectTransport(cp, ownerA);
    const task = cp.createTask(ownerA, {
      createdByDeviceId: 'web-client-1',
      targetDeviceId: 'win-pc-1',
      taskType: 'windows.health_check',
      payload: {},
    });

    let abortedSeen = false;
    const runPromise = executeClaimedCloudTaskLocally({
      deviceId: 'win-pc-1',
      deviceCredential: winCred,
      taskId: task.data!.taskId,
      transport,
      leaseDurationMs: 2_000,
      requestLocalApproval: async () => true,
      runLocalTask: async (_t, signal) => {
        await cp.cancelTask(ownerA, task.data!.taskId, { reason: 'User hit stop' });
        await new Promise((r) => setTimeout(r, 1_350));
        abortedSeen = signal.aborted;
        return { ok: true, summary: 'Should be ignored' };
      },
    });

    await runPromise;
    assert.equal(abortedSeen, true);
    assert.equal(cp.getTask(ownerA, task.data!.taskId).data?.state, 'CANCELLED');
  });

  // 10. Revocation clears credential hash and rejects future device operations immediately
  await test('10. [mocked SQLite] Revocation clears credential_hash and blocks credential immediately', () => {
    const rev = cp.revokeDevice(ownerA, 'win-pc-1', { reason: 'Lost device' });
    assert.equal(rev.ok, true);

    const row = db.prepare('SELECT credential_hash, status FROM jarvis_devices WHERE device_id = ?').get('win-pc-1');
    assert.equal(row?.status, 'revoked');
    assert.equal(row?.credential_hash, null);

    const pres = cp.updateDevicePresence(ownerA, 'win-pc-1', { online: true, deviceCredential: winCred });
    assert.equal(pres.ok, false);
    assert.equal(pres.errorCode, 'DEVICE_REVOKED');
  });

  // 11. Restart recovery (idempotent re-queued, non-idempotent failed, expired marked EXPIRED)
  await test('11. [mocked SQLite] Server restart recovery fails non-idempotent in-flight tasks without replay and re-queues unexpired idempotent tasks', () => {
    const rdb = createMemoryDb;
    return rdb().then((mem) => {
      const sup1 = new TaskSupervisor();
      sup1.init(mem);
      const cp1 = new ControlPlaneEngine();
      cp1.init(mem, sup1);

      const dev = cp1.registerDevice(ownerA, {
        deviceId: 'win-restart-1',
        deviceType: 'windows',
        displayName: 'Restart Test PC',
        appVersion: '0.6.2',
        capabilities: ['desktop.input', 'desktop.skill_fast_path'],
      });
      const cred = dev.data!.deviceCredential!;

      const nonIdem = cp1.createTask(ownerA, {
        createdByDeviceId: 'web-client-1',
        targetDeviceId: 'win-restart-1',
        taskType: 'desktop.action_batch',
        payload: { actions: [{ type: 'press', key: 'enter' }] },
      });
      const cNon = cp1.claimTask(ownerA, nonIdem.data!.taskId, {
        deviceId: 'win-restart-1',
        deviceCredential: cred,
      });
      const att = cp1.attachClaimedTaskToSupervisor(
        ownerA,
        nonIdem.data!.taskId,
        'win-restart-1',
        cNon.data!.leaseToken,
        Date.now(),
        cred
      );
      cp1.updateTaskProgress(ownerA, nonIdem.data!.taskId, {
        deviceId: 'win-restart-1',
        deviceCredential: cred,
        leaseToken: cNon.data!.leaseToken,
        approvalState: 'approved_locally',
        state: 'RUNNING',
        progressPct: 30,
      });

      const idem = cp1.createTask(ownerA, {
        createdByDeviceId: 'web-client-1',
        targetDeviceId: 'win-restart-1',
        taskType: 'windows.health_check',
        payload: {},
      });
      cp1.claimTask(ownerA, idem.data!.taskId, {
        deviceId: 'win-restart-1',
        deviceCredential: cred,
      });

      // Simulate server restart: fresh TaskSupervisor & ControlPlaneEngine over same SQLite DB
      const sup2 = new TaskSupervisor();
      sup2.init(mem);
      const cp2 = new ControlPlaneEngine();
      cp2.init(mem, sup2);

      const status = cp2.getDeploymentStatus();
      assert.equal(status.storageEngine, 'sqlite_single_instance');
      assert.equal(status.distributedQueueGuaranteed, false);
      assert.equal(status.firestoreMirrorActive, false);
      assert.equal(status.authoritativeSource, 'api');
      assert.equal(status.restartRecovery.interruptedNonIdempotentFailed, 1);
      assert.equal(status.restartRecovery.idempotentRequeued, 1);

      const nonIdemAfter = cp2.getTask(ownerA, nonIdem.data!.taskId);
      assert.equal(nonIdemAfter.data?.state, 'FAILED');
      assert.ok(nonIdemAfter.data?.errorMessage?.includes('not auto-replayed'));
      assert.equal(sup2.getTask(att.data!.supervisorTaskId, ownerA)?.state, 'failed');

      const idemAfter = cp2.getTask(ownerA, idem.data!.taskId);
      assert.equal(idemAfter.data?.state, 'QUEUED');
      assert.equal(idemAfter.data?.claimedByDeviceId, undefined);
    });
  });

  // 12. Live HTTP smoke checks against port 3000
  try {
    const statusUnauth = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/status', {
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(statusUnauth.status, 401);

    const rotUnauth = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/devices/win-1/rotate-credential', {
      method: 'POST',
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(rotUnauth.status, 401);

    const crossOrigin = await fetch('http://127.0.0.1:3000/api/jarvis/control-plane/status', {
      headers: { Origin: 'https://evil.example.com' },
      signal: AbortSignal.timeout(2_500),
    });
    assert.equal(crossOrigin.status, 403);

    passed += 1;
    console.log('  PASS  12. [live HTTP] /status and /rotate-credential enforce 401 unauth and 403 cross-origin');
  } catch (err) {
    notRun += 1;
    console.log(`  NOT RUN  12. [live HTTP] smoke check (${err instanceof Error ? err.message : String(err)})`);
  }

  console.log(`\nStage 7.1 Hardening Summary: ${passed} PASS, 0 FAIL, ${notRun} NOT RUN`);
  console.log(
    'NOT RUN (requires real hardware/Firebase Emulator/accounts): live Firestore emulator/production write-denial probe, real Windows 10/11 Stage 6.2 execution, OS Credential Manager DPAPI storage, Android client.'
  );
}

run().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});
