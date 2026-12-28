import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CapabilityRegistry } from '../server-capability-registry.ts';
import { TaskSupervisor } from '../server-task-supervisor.ts';
import {
  classifyControlIntent,
  registerDefaultCapabilities,
  tryHandlePriorityControlMessage,
} from '../server-control-router.ts';
import { cancelStudioGenerationJob, listActiveStudioGenerationJobs } from '../server-studio-engine.ts';
import { cancelActiveMediaJob, listActiveMediaJobs } from '../server-media-engine.ts';

async function run() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  }

  console.log('Running Jarvis Phase 1C test suite...\n');

  // 1. Capability registration & discovery
  await test('1. Capability registration and discovery', () => {
    const reg = new CapabilityRegistry();
    const sup = new TaskSupervisor();
    sup.init(null);
    registerDefaultCapabilities(reg, sup, {
      listActiveStudioJobs: listActiveStudioGenerationJobs,
      cancelStudioJob: cancelStudioGenerationJob,
      listActiveMediaJobs,
      cancelMediaJob: cancelActiveMediaJob,
    });

    assert.ok(reg.has('stop_desktop_task'));
    assert.ok(reg.has('pause_desktop_task'));
    assert.ok(reg.has('resume_desktop_task'));
    assert.ok(reg.has('stop_current_task'));
    assert.ok(reg.has('stop_all_tasks'));
    assert.ok(reg.has('get_task_status'));
    assert.ok(reg.has('list_active_tasks'));
    assert.ok(reg.has('desktop.dispatch_goal'));
    assert.ok(reg.has('media.cancel_job'));
    assert.ok(reg.has('studio.cancel_generation'));
    assert.ok(reg.has('publishing.cancel_job'));

    const desktopCaps = reg.discover({ module: 'desktop-hands' });
    assert.ok(desktopCaps.length >= 4);
    const searchHits = reg.discover({ query: 'pause desktop', limit: 3 });
    assert.equal(searchHits[0]?.id, 'pause_desktop_task');
    const compact = reg.getCompactForPrompt('stop desktop', 4);
    assert.ok(compact.includes('stop_desktop_task'));
  });

  // 2. Unknown capability rejection
  await test('2. Unknown capability rejected cleanly', async () => {
    const reg = new CapabilityRegistry();
    const res = await reg.execute('shell.exec_arbitrary', { cmd: 'rm -rf /' }, {
      ownerId: 'u1',
      source: 'api',
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'UNKNOWN_CAPABILITY');
  });

  // 3. Strict argument validation & forbidden flag injection rejection
  await test('3. Strict argument validation rejects bad types & reserved approval flags', async () => {
    const reg = new CapabilityRegistry();
    reg.register({
      id: 'test.action',
      module: 'skills',
      executorKind: 'builtin',
      name: 'Test Action',
      description: 'Test',
      keywords: ['test'],
      riskLevel: 'low',
      cancellable: false,
      idempotent: true,
      requiresApproval: false,
      requiresOwner: true,
      parameters: {
        label: { type: 'string', required: true, minLength: 2, maxLength: 10, description: 'Label' },
        mode: { type: 'string', enumValues: ['fast', 'safe'], description: 'Mode' },
      },
      handler: () => ({ ok: true, message: 'ok' }),
    });

    const missing = await reg.execute('test.action', {}, { ownerId: 'u1', source: 'api' });
    assert.equal(missing.ok, false);
    assert.equal(missing.errorCode, 'INVALID_ARGUMENTS');

    const badEnum = await reg.execute('test.action', { label: 'abc', mode: 'unsafe' }, { ownerId: 'u1', source: 'api' });
    assert.equal(badEnum.ok, false);
    assert.equal(badEnum.errorCode, 'INVALID_ARGUMENTS');

    const forged = await reg.execute(
      'test.action',
      { label: 'abc', approved: true },
      { ownerId: 'u1', source: 'api' }
    );
    assert.equal(forged.ok, false);
    assert.equal(forged.errorCode, 'INVALID_ARGUMENTS');
  });

  // 4. Permission & server-verified approval enforcement
  await test('4. Client args cannot bypass server-side approval or permissions', async () => {
    const reg = new CapabilityRegistry();
    reg.register({
      id: 'test.sensitive',
      module: 'desktop-hands',
      executorKind: 'desktop-bridge',
      name: 'Sensitive Action',
      description: 'Needs approval',
      keywords: ['sensitive'],
      riskLevel: 'high',
      cancellable: true,
      idempotent: false,
      requiresApproval: true,
      requiresOwner: true,
      requiredPermission: 'desktop:act',
      parameters: {},
      handler: () => ({ ok: true, message: 'executed' }),
    });

    const noPerm = await reg.execute('test.sensitive', {}, { ownerId: 'u1', source: 'api' });
    assert.equal(noPerm.ok, false);
    assert.equal(noPerm.errorCode, 'PERMISSION_DENIED');

    const noApproval = await reg.execute(
      'test.sensitive',
      { approved: true },
      { ownerId: 'u1', source: 'api', grantedPermissions: new Set(['desktop:act']), approvalVerified: false }
    );
    assert.equal(noApproval.ok, false);
    assert.equal(noApproval.errorCode, 'APPROVAL_REQUIRED');

    const allowed = await reg.execute(
      'test.sensitive',
      {},
      { ownerId: 'u1', source: 'api', grantedPermissions: new Set(['desktop:act']), approvalVerified: true }
    );
    assert.equal(allowed.ok, true);
  });

  // 5. Task creation & 6. State transitions
  await test('5-6. Task creation and lifecycle state transitions', () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const created = sup.startTask({
      ownerId: 'u1',
      name: 'Open Notepad',
      module: 'desktop-hands',
      state: 'starting',
      stage: 'Booting',
    });
    assert.equal(created.state, 'starting');

    const running = sup.updateTaskProgress(created.id, { state: 'running', stage: 'Clicking menu', progressPct: 40 }, 'u1');
    assert.equal(running?.state, 'running');
    assert.equal(running?.progressPct, 40);

    const waiting = sup.updateTaskProgress(created.id, { state: 'waiting_for_approval', approvalPrompt: 'Confirm click' }, 'u1');
    assert.equal(waiting?.state, 'waiting_for_approval');

    const done = sup.completeTask(created.id, 'u1', 'Opened Notepad');
    assert.equal(done?.state, 'completed');
    assert.equal(done?.progressPct, 100);
    assert.equal(sup.getActiveTasks('u1').length, 0);
  });

  // 7. Duplicate stop requests & 8. Stop while running (external ack honesty)
  await test('7-8. External-ack task enters cancelling first and handles duplicate stops idempotently', async () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Desktop workflow',
      module: 'desktop-hands',
      state: 'running',
      requiresExternalAck: true,
    });
    const first = await sup.cancelTask(t.id, 'u1', 'User stop');
    assert.equal(first.ok, true);
    assert.equal(first.pendingConfirmation, true);
    assert.equal(first.task?.state, 'cancelling'); // MUST NOT falsely report cancelled!

    const dup = await sup.cancelTask(t.id, 'u1', 'User stop again');
    assert.equal(dup.ok, true);
    assert.equal(dup.alreadyCancelling, true);
    assert.equal(dup.task?.state, 'cancelling');

    const confirmed = sup.confirmTaskCancelled(t.id, 'u1', 'Bridge confirmed halt');
    assert.equal(confirmed?.state, 'cancelled');

    const afterTerminal = await sup.cancelTask(t.id, 'u1', 'Late stop');
    assert.equal(afterTerminal.ok, true);
    assert.equal(afterTerminal.alreadyTerminal, true);
  });

  // 9. Stop while waiting_for_approval
  await test('9. Stop while waiting_for_approval cancels cleanly', async () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Approval task',
      module: 'media-engine',
      state: 'waiting_for_approval',
      requiresExternalAck: false,
    });
    const res = await sup.cancelTask(t.id, 'u1', 'Changed mind');
    assert.equal(res.ok, true);
    assert.equal(res.task?.state, 'cancelled');
  });

  // 10. Cancel failure stays honest
  await test('10. Cancel handler failure does NOT falsely mark task cancelled', async () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Stubborn task',
      module: 'media-engine',
      state: 'running',
      onCancel: () => {
        throw new Error('Process refused SIGTERM');
      },
    });
    const res = await sup.cancelTask(t.id, 'u1');
    assert.equal(res.ok, false);
    assert.equal(res.pendingConfirmation, true);
    assert.notEqual(res.task?.state, 'cancelled');
    assert.equal(res.task?.state, 'cancelling');
  });

  // 11. Bridge disconnected reported honestly
  await test('11. Disconnected bridge reports honestly and does not fake cancelled', async () => {
    const reg = new CapabilityRegistry();
    const sup = new TaskSupervisor();
    sup.init(null);
    registerDefaultCapabilities(reg, sup);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Desktop click flow',
      module: 'desktop-hands',
      state: 'running',
      requiresExternalAck: true,
    });
    const res = await tryHandlePriorityControlMessage({
      message: 'stop desktop task',
      ownerId: 'u1',
      source: 'voice',
      bridgeConnected: false,
      registry: reg,
      supervisor: sup,
    });
    assert.ok(res);
    assert.equal(res.aiCalls, 0);
    assert.ok(res.reply.toLowerCase().includes('disconnected'));
    assert.equal(sup.getTask(t.id, 'u1')?.state, 'cancelling');
  });

  // 12. Timeout quarantine blocks unsafe resume
  await test('12. Timeout quarantine marks quarantined and blocks resume', () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Timed out action',
      module: 'desktop-hands',
      state: 'running',
    });
    const timed = sup.markTaskTimedOut(t.id, 'u1', 'Action exceeded timeout', { quarantined: true });
    assert.equal(timed?.state, 'timed_out');
    assert.equal(timed?.quarantined, true);

    const resumed = sup.resumeTask(t.id, 'u1');
    assert.equal(resumed.ok, false);
  });

  // 13. Cancelling task cannot regress to running
  await test('13. Cancelling task ignores late running progress updates', async () => {
    const sup = new TaskSupervisor();
    sup.init(null);
    const t = sup.startTask({
      ownerId: 'u1',
      name: 'Cancel guard',
      module: 'desktop-hands',
      state: 'running',
      requiresExternalAck: true,
    });
    await sup.cancelTask(t.id, 'u1');
    const afterLate = sup.updateTaskProgress(t.id, { state: 'running', stage: 'Late step' }, 'u1');
    assert.equal(afterLate?.state, 'cancelling');
  });

  // 14. Zero-LLM deterministic routing + false-positive guards
  await test('14. Deterministic control routing runs without LLM and avoids false positives', async () => {
    assert.equal(classifyControlIntent('stop everything')?.intent, 'stop_all_tasks');
    assert.equal(classifyControlIntent('emergency stop')?.intent, 'stop_all_tasks');
    assert.equal(classifyControlIntent('stop desktop hands')?.intent, 'stop_desktop_task');
    assert.equal(classifyControlIntent('pause desktop task')?.intent, 'pause_desktop_task');
    assert.equal(classifyControlIntent('resume automation')?.intent, 'resume_desktop_task');
    assert.equal(classifyControlIntent('what are you doing')?.intent, 'list_active_tasks');
    assert.equal(classifyControlIntent('show active tasks')?.intent, 'list_active_tasks');
    assert.equal(classifyControlIntent('task status')?.intent, 'get_task_status');
    assert.equal(classifyControlIntent('stop')?.intent, 'stop_current_task');

    // Guarded conversational utterances must NOT trigger control router
    assert.equal(classifyControlIntent('how do I cancel a flight?'), null);
    assert.equal(classifyControlIntent('write a story about stop motion'), null);
    assert.equal(classifyControlIntent('how to stop smoking'), null);
  });

  // 15. Multi-module tasks + stop_all_tasks
  await test('15. Stop all cancels multi-module tasks honestly without affecting other owners', async () => {
    const reg = new CapabilityRegistry();
    const sup = new TaskSupervisor();
    sup.init(null);
    registerDefaultCapabilities(reg, sup);

    const media = sup.startTask({ ownerId: 'u1', name: 'Encode video', module: 'media-engine', state: 'running' });
    const studio = sup.startTask({ ownerId: 'u1', name: 'Generate scene', module: 'video-studio', state: 'running' });
    const desk = sup.startTask({ ownerId: 'u1', name: 'Fill form', module: 'desktop-hands', state: 'running', requiresExternalAck: true });
    const otherUser = sup.startTask({ ownerId: 'u2', name: 'Other user job', module: 'media-engine', state: 'running' });

    const res = await tryHandlePriorityControlMessage({
      message: 'stop everything',
      ownerId: 'u1',
      source: 'chat',
      bridgeConnected: true,
      registry: reg,
      supervisor: sup,
    });
    assert.ok(res);
    assert.equal(res.aiCalls, 0);
    assert.equal(sup.getTask(media.id, 'u1')?.state, 'cancelled');
    assert.equal(sup.getTask(studio.id, 'u1')?.state, 'cancelled');
    assert.equal(sup.getTask(desk.id, 'u1')?.state, 'cancelling');
    assert.equal(sup.getTask(otherUser.id, 'u2')?.state, 'running'); // Owner isolation!
    assert.ok(res.reply.toLowerCase().includes('no data or integrations were changed'));
  });

  // 16. SQLite persistence + restart interrupted task recovery (isolated temp DB)
  await test('16. SQLite restart recovery marks stale active tasks interrupted and preserves existing tables', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p1c-'));
    const dbPath = path.join(tmpDir, 'test_skills.db');
    try {
      const sqliteMod = (await import('node:sqlite' as string)) as {
        DatabaseSync: new (filePath: string) => {
          exec(sql: string): void;
          prepare(sql: string): {
            run(...params: unknown[]): unknown;
            get(...params: unknown[]): Record<string, unknown> | undefined;
            all(...params: unknown[]): Array<Record<string, unknown>>;
          };
          close?: () => void;
        };
      };
      const db1 = new sqliteMod.DatabaseSync(dbPath);
      db1.exec(`CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL);`);
      db1.prepare(`INSERT INTO skills (id, name) VALUES (?, ?)`).run('sk-1', 'Existing Skill');

      const sup1 = new TaskSupervisor();
      sup1.init(db1);
      const stale = sup1.startTask({
        ownerId: 'u1',
        name: 'Non-idempotent desktop click',
        module: 'desktop-hands',
        state: 'running',
        idempotent: false,
      });
      const done = sup1.startTask({
        ownerId: 'u1',
        name: 'Already done',
        module: 'skills',
        state: 'running',
      });
      sup1.completeTask(done.id, 'u1', 'ok');
      db1.close?.();

      // Simulate restart
      const db2 = new sqliteMod.DatabaseSync(dbPath);
      const sup2 = new TaskSupervisor();
      const rec = sup2.init(db2);
      assert.equal(rec.persistenceMode, 'sqlite');
      assert.equal(rec.interruptedCount, 1);

      const recoveredStale = sup2.getTask(stale.id, 'u1');
      assert.equal(recoveredStale?.state, 'failed');
      assert.equal(recoveredStale?.interruptedByRestart, true);
      assert.ok(recoveredStale?.errorMessage?.includes('NOT auto-replayed'));

      const recoveredDone = sup2.getTask(done.id, 'u1');
      assert.equal(recoveredDone?.state, 'completed');

      // Existing skills table must remain untouched!
      const existingSkill = db2.prepare(`SELECT name FROM skills WHERE id = ?`).get('sk-1');
      assert.equal(existingSkill?.name, 'Existing Skill');
      db2.close?.();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 17-18. Real Studio & Media cancellation hooks exist and reject unknown/wrong-owner IDs
  await test('17-18. Studio and Media cancel hooks validate ownership safely', () => {
    const sRes = cancelStudioGenerationJob('owner-a', 'missing-job');
    assert.equal(sRes.ok, false);
    const mRes = cancelActiveMediaJob('owner-a', 'missing-job');
    assert.equal(mRes.ok, false);
    assert.ok(Array.isArray(listActiveStudioGenerationJobs('owner-a')));
    assert.ok(Array.isArray(listActiveMediaJobs('owner-a')));
  });

  console.log(`\nALL ${passed} PHASE 1C TESTS PASSED.`);
}

run().catch((err) => {
  console.error('\nPHASE 1C TEST FAILED:', err);
  process.exit(1);
});
