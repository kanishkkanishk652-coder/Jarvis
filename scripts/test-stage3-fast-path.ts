import assert from 'node:assert/strict';
import {
  buildSkillCompoundBatch,
  compileSkillMetadata,
  deleteSkillSync,
  ensureHandsRegistryReady,
  executeLearnedSkillFastPath,
  getHandsSqliteDb,
  getSkillByIdSync,
  getSkillFastPathMetrics,
  listSkillsSync,
  resetSkillFastPathMetrics,
  routeIntent,
  suggestSkillParametersFromSteps,
  upsertSkillSync,
  validateSkillParameters,
} from '../server-hands-engine.ts';
import { TaskSupervisor } from '../server-task-supervisor.ts';

async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  console.log(`  PASS  ${name}`);
}

const CREATED_IDS: string[] = [];
const TEST_OWNER_ID = 'fb:test_stage3_fast_owner';

function getTableCounts() {
  const db = getHandsSqliteDb();
  if (!db) return null;
  const count = (t: string) => Number((db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c?: number } | undefined)?.c || 0);
  return {
    skills: count('skills'),
    execution_history: count('execution_history'),
    jarvis_tasks: count('jarvis_tasks'),
  };
}

async function runTests() {
  const mode = await ensureHandsRegistryReady();
  assert.equal(mode, 'sqlite', 'Stage 3 tests require existing SQLite registry');
  const initialCounts = getTableCounts();
  resetSkillFastPathMetrics();

  const supervisor = new TaskSupervisor();
  supervisor.init(null); // Isolated in-memory supervisor so we don't mutate live jarvis_tasks rows

  try {
    // Seed Stage 3 test skills
    const ytSkill = compileSkillMetadata({
      id: 'stage3-open-browser-youtube',
      name: 'Open Browser And YouTube',
      description: 'Launch my web browser and navigate to YouTube homepage',
      triggers: ['Open my browser and open YouTube'],
      aliases: ['Launch YouTube in browser', 'Watch YouTube'],
      steps: [
        { mode: 'system', action: 'open_application', app: 'chrome', targetLabel: 'Open browser', group: 0 },
        { mode: 'system', action: 'open_url', url: 'https://www.youtube.com', targetLabel: 'Open YouTube', group: 1 },
      ],
      source: 'manual',
    }).skill;

    const paramDocSkill = compileSkillMetadata({
      id: 'stage3-create-doc',
      name: 'Create Notes Document',
      description: 'Write supplied text into a named file inside Documents',
      triggers: ['Create note {{filename}} with {{content}}'],
      variables: [
        { name: 'filename', type: 'filename', required: true, maxLength: 60 },
        { name: 'content', type: 'text', required: true, maxLength: 2000 },
        { name: 'folder', type: 'path', required: false, defaultValue: 'Documents' },
        { name: 'format', type: 'text', required: false, allowedValues: ['txt', 'md'], defaultValue: 'txt' },
      ],
      steps: [
        {
          mode: 'system',
          action: 'write_text',
          path: '{{folder}}/{{filename}}',
          text: '{{content}}',
          targetLabel: 'Write {{filename}}',
          preconditions: { activeWindowContains: 'Notepad' },
        },
      ],
      source: 'manual',
    }).skill;

    const sensitiveSkill = compileSkillMetadata({
      id: 'stage3-sensitive-submit',
      name: 'Submit Quarterly Form',
      triggers: ['Submit quarterly form now'],
      steps: [
        {
          mode: 'system',
          action: 'write_text',
          text: 'Submit report',
          targetLabel: 'Submit report',
          requiresConfirmation: true,
          safetyReason: 'Submits an important form',
        },
      ],
      source: 'manual',
    }).skill;

    const ambigA = compileSkillMetadata({
      id: 'stage3-ambig-report-a',
      name: 'Export Weekly Summary Sales',
      triggers: ['Export weekly summary sales'],
      steps: [{ mode: 'system', action: 'open_application', app: 'excel', targetLabel: 'Open Excel' }],
      source: 'manual',
    }).skill;

    const ambigB = compileSkillMetadata({
      id: 'stage3-ambig-report-b',
      name: 'Export Weekly Summary Finance',
      triggers: ['Export weekly summary finance'],
      steps: [{ mode: 'system', action: 'open_application', app: 'excel', targetLabel: 'Open Excel' }],
      source: 'manual',
    }).skill;

    const urlSkill = compileSkillMetadata({
      id: 'stage3-open-site',
      name: 'Open Approved Website',
      triggers: ['Navigate to website {{site}}'],
      variables: [{ name: 'site', type: 'url', required: true }],
      steps: [{ mode: 'system', action: 'open_url', url: '{{site}}', targetLabel: 'Open {{site}}' }],
      source: 'manual',
    }).skill;

    const uiaSkill = compileSkillMetadata({
      id: 'stage3-uia-only',
      name: 'Click Native Save Button',
      triggers: ['Click native save button'],
      steps: [{ mode: 'uia', action: 'ui_click', windowTitle: 'Notepad', controlName: 'Save', targetLabel: 'Save' }],
      source: 'manual',
    }).skill;

    for (const sk of [ytSkill, paramDocSkill, sensitiveSkill, ambigA, ambigB, urlSkill, uiaSkill]) {
      CREATED_IDS.push(sk.id);
      upsertSkillSync(sk, false, TEST_OWNER_ID);
    }

    // 1. Exact skill match
    await check('1. Exact skill match routes locally with confidence 1.0', () => {
      const r = routeIntent('Open Browser And YouTube', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(r.routeType, 'learned_skill');
      assert.equal(r.skill?.id, ytSkill.id);
      assert.equal(r.confidence, 1);
    });

    // 2. Natural-language alias match
    await check('2. Natural-language alias matches saved skill', () => {
      const r = routeIntent('Watch YouTube', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(r.routeType, 'learned_skill');
      assert.equal(r.skill?.id, ytSkill.id);
      assert.ok(r.confidence >= 0.98);
    });

    // 3. Different phrasing of same intent
    await check('3. Different phrasing of same intent resolves to same skill', () => {
      for (const phrasing of [
        'Open my browser and open YouTube.',
        'Launch Chrome and go to YouTube.',
        'Start my browser and visit YouTube.',
      ]) {
        const r = routeIntent(phrasing, undefined, { ownerId: TEST_OWNER_ID });
        assert.equal(r.routeType, 'learned_skill', `Failed for "${phrasing}": ${r.reason}`);
        assert.equal(r.skill?.id, ytSkill.id, `Wrong skill for "${phrasing}"`);
        assert.ok(r.confidence >= 0.9, `Low confidence for "${phrasing}": ${r.confidence}`);
      }
    });

    // 4. High-confidence match skips AI fallback completely
    await check('4. High-confidence match executes fast path with 0 AI calls', async () => {
      let aiFallbackCalled = false;
      let dispatchedSteps = 0;
      const out = await executeLearnedSkillFastPath({
        goal: 'Launch Chrome and go to YouTube.',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        onAiPlannerFallback: async () => {
          aiFallbackCalled = true;
          return { ok: true };
        },
        executeBatch: async (steps, ctx) => {
          dispatchedSteps = steps.length;
          ctx.reportProgress('Launching browser', 50);
          return { ok: true, completed: steps.length };
        },
      });
      assert.equal(out.ok, true);
      assert.equal(out.handledByFastPath, true);
      assert.equal(out.aiCalls, 0);
      assert.equal(aiFallbackCalled, false, 'AI planner fallback MUST NOT run on high-confidence match');
      assert.equal(dispatchedSteps, 2);
      assert.equal(out.task?.state, 'completed');
    });

    // 5. Ambiguous match
    await check('5. Ambiguous match returns clarification instead of guessing', async () => {
      const out = await executeLearnedSkillFastPath({
        goal: 'Export weekly summary',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        executeBatch: async () => {
          throw new Error('Must not execute ambiguous skill!');
        },
      });
      assert.equal(out.ok, false);
      assert.equal(out.needsClarification, true);
      assert.equal(out.code, 'AMBIGUOUS_MATCH');
      assert.ok((out.ambiguousSkills || []).length >= 2);
    });

    // 6. No-match fallback
    await check('6. No-match cleanly falls back to AI planner callback', async () => {
      let fallbackHit = false;
      const out = await executeLearnedSkillFastPath({
        goal: 'Compose a haiku about quantum entanglement in space',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        onAiPlannerFallback: async () => {
          fallbackHit = true;
          return { ok: true };
        },
        executeBatch: async () => {
          throw new Error('Must not execute batch on no match!');
        },
      });
      assert.equal(out.ok, false);
      assert.equal(out.fallbackToAi, true);
      assert.equal(fallbackHit, true);
    });

    // 7. Required parameter missing
    await check('7. Required parameter missing rejected cleanly', () => {
      const res = validateSkillParameters(paramDocSkill.variables, { filename: 'notes.txt' });
      assert.equal(res.ok, false);
      assert.deepEqual(res.missingRequired, ['content']);
    });

    // 8. Invalid parameter type & allowedValues constraint
    await check('8. Invalid parameter type, allowedValues, and maxLength rejected', () => {
      const badType = validateSkillParameters(paramDocSkill.variables, {
        filename: 12345 as unknown as string,
        content: 'hello',
      });
      assert.equal(badType.ok, false);
      assert.ok(badType.invalidParams.some((p) => p.name === 'filename'));

      const badEnum = validateSkillParameters(paramDocSkill.variables, {
        filename: 'notes.txt',
        content: 'hello',
        format: 'exe',
      });
      assert.equal(badEnum.ok, false);
      assert.ok(badEnum.invalidParams.some((p) => p.name === 'format'));

      const tooLong = validateSkillParameters(paramDocSkill.variables, {
        filename: `${'a'.repeat(80)}.txt`,
        content: 'hello',
      });
      assert.equal(tooLong.ok, false);
      assert.ok(tooLong.invalidParams.some((p) => p.name === 'filename'));
    });

    // 9. Unsafe parameter content rejected
    await check('9. Unsafe parameter content (shell injection, traversal, URL scheme, secrets) rejected', () => {
      const badPath = validateSkillParameters(paramDocSkill.variables, {
        filename: 'ok.txt',
        content: 'hello',
        folder: '../../.ssh',
      });
      assert.equal(badPath.ok, false);

      const badFile = validateSkillParameters(paramDocSkill.variables, {
        filename: 'ok.txt && rm -rf /',
        content: 'hello',
      });
      assert.equal(badFile.ok, false);

      const badUrl = validateSkillParameters(urlSkill.variables, { site: 'javascript:alert(1)' });
      assert.equal(badUrl.ok, false);

      const badSecret = validateSkillParameters(paramDocSkill.variables, {
        filename: 'secret.txt',
        content: 'password=supersecret123',
      });
      assert.equal(badSecret.ok, false);
    });

    // 10. Parameter substitution preserves exact text & respects redacted lock
    await check('10. Parameter substitution preserves exact text whitespace verbatim', () => {
      const exactContent = '  Line 1\n  Line 2 with spacing  ';
      const batch = buildSkillCompoundBatch(
        paramDocSkill,
        { filename: 'draft.txt', content: exactContent },
        { system: true, browser: false, uia: false, vision: true }
      );
      assert.equal(batch.ok, true, batch.error);
      assert.equal(batch.steps[0].text, exactContent);
      assert.equal(batch.steps[0].path, 'Documents/draft.txt');
    });

    // 11. Valid skill-to-batch conversion + provider compatibility check
    await check('11. Valid skill-to-batch preserves preconditions and rejects incompatible provider', () => {
      const okBatch = buildSkillCompoundBatch(
        paramDocSkill,
        { filename: 'plan.txt', content: 'Stage 3 notes' },
        { system: true, browser: false, uia: false, vision: true }
      );
      assert.equal(okBatch.ok, true);
      assert.deepEqual(okBatch.steps[0].preconditions, { activeWindowContains: 'Notepad' });

      const incompat = buildSkillCompoundBatch(
        uiaSkill,
        {},
        { system: true, browser: false, uia: false, vision: true }
      );
      assert.equal(incompat.ok, false);
      assert.equal(incompat.code, 'PROVIDER_INCOMPATIBLE');
    });

    // 12. Invalid action rejection (no partial batch)
    await check('12. Invalid action in skill rejects entire batch (never partial)', () => {
      const badSkill = {
        ...ytSkill,
        steps: [
          { mode: 'system', action: 'open_application', app: 'chrome' },
          { mode: 'system', action: 'run_powershell', command: 'whoami' },
        ],
      };
      const res = buildSkillCompoundBatch(badSkill, {}, { system: true, browser: true, uia: true, vision: true });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'INVALID_STEP');
      assert.equal(res.steps.length, 0);
    });

    // 13. Invalid precondition rejection
    await check('13. Invalid preconditions rejected before execution', () => {
      const badPreSkill = {
        ...ytSkill,
        steps: [{ mode: 'system', action: 'open_application', app: 'chrome', preconditions: 'not-an-object' }],
      };
      const res = buildSkillCompoundBatch(badPreSkill, {}, { system: true, browser: true, uia: true, vision: true });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'INVALID_PRECONDITION');
    });

    // 14. Cancellation before execution
    await check('14. Cancellation before batch construction prevents execution', () => {
      const res = buildSkillCompoundBatch(
        ytSkill,
        {},
        { system: true, browser: false, uia: false, vision: true },
        { cancelled: true }
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, 'CANCELLED');
      assert.equal(res.steps.length, 0);
    });

    // 15. Cancellation during a batch propagates abort signal & confirms honestly
    await check('15. Cancellation during batch propagates through TaskSupervisor', async () => {
      let seenAbort = false;
      const out = await executeLearnedSkillFastPath({
        goal: 'Open Browser And YouTube',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        onCancelExecutor: async () => ({ confirmed: false, pending: true, message: 'Waiting for bridge stop' }),
        executeBatch: async (_steps, ctx) => {
          await supervisor.cancelTask(ctx.taskId, TEST_OWNER_ID, 'User pressed Stop');
          seenAbort = Boolean(ctx.abortSignal?.aborted);
          return { ok: false, halted: true, cancelConfirmed: true, completed: 1, error: 'Stopped by user' };
        },
      });
      assert.equal(seenAbort, true);
      assert.equal(out.code, 'CANCELLED');
      assert.equal(out.task?.state, 'cancelled');
    });

    // 16. Phase 1A approval enforcement
    await check('16. Sensitive skill pauses at waiting_for_approval before dispatch', async () => {
      let dispatched = false;
      const out = await executeLearnedSkillFastPath({
        goal: 'Submit quarterly form now',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        executeBatch: async () => {
          dispatched = true;
          return { ok: true };
        },
      });
      assert.equal(dispatched, false, 'Sensitive step MUST NOT execute without explicit approval');
      assert.equal(out.code, 'REQUIRES_APPROVAL');
      assert.equal(out.task?.state, 'waiting_for_approval');
    });

    // 17. Sensitive-window protection
    await check('17. Sensitive-window response transitions task to waiting_for_approval', async () => {
      const out = await executeLearnedSkillFastPath({
        goal: 'Open Browser And YouTube',
        ownerId: TEST_OWNER_ID,
        supervisor,
        capabilities: { system: true, browser: false, uia: false, vision: true },
        executeBatch: async () => ({
          ok: false,
          paused: true,
          requiresConfirmation: true,
          sensitiveWindow: true,
          error: 'Sensitive window active',
        }),
      });
      assert.equal(out.code, 'SENSITIVE_WINDOW');
      assert.equal(out.task?.state, 'waiting_for_approval');
    });

    // 18. Phase 1C lifecycle + pause/resume + metrics + param suggestion
    await check('18. Phase 1C lifecycle pause/resume/complete + observability + suggestParams', () => {
      const t = supervisor.startTask({
        ownerId: TEST_OWNER_ID,
        name: 'Lifecycle Check',
        module: 'desktop-hands',
        capabilityId: 'desktop.skill.run',
        state: 'running',
        requiresExternalAck: true,
      });
      const p = supervisor.pauseTask(t.id, TEST_OWNER_ID);
      assert.equal(p.ok, true);
      assert.equal(p.task?.paused, true);
      const res = supervisor.resumeTask(t.id, TEST_OWNER_ID);
      assert.equal(res.ok, true);
      assert.equal(res.task?.paused, false);
      const done = supervisor.completeTask(t.id, TEST_OWNER_ID, 'ok');
      assert.equal(done?.state, 'completed');

      const metrics = getSkillFastPathMetrics(TEST_OWNER_ID);
      assert.ok(metrics.matchAttempts >= 5);
      assert.ok(metrics.aiCallsSaved >= 1);

      const suggestions = suggestSkillParametersFromSteps([
        { mode: 'system', action: 'open_url', url: 'https://example.com' },
        { mode: 'system', action: 'type_text', text: 'password=hidden123' },
        { mode: 'system', action: 'type_text', text: 'Quarterly update' },
      ]);
      assert.ok(suggestions.some((s) => s.field === 'url'));
      assert.ok(suggestions.some((s) => s.field === 'text' && s.currentValue === 'Quarterly update'));
      assert.ok(!suggestions.some((s) => s.currentValue.includes('hidden123')));
    });

    // 19. Owner-scoped skill registry compatibility
    await check('19. Owner-scoped skills in data/jarvis_skills.db remain readable and routable', () => {
      const existing = getSkillByIdSync(ytSkill.id, TEST_OWNER_ID);
      assert.ok(existing, 'Seeded owner-scoped skill must remain intact');
      const r = routeIntent('Open Browser And YouTube', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(r.routeType, 'learned_skill');
      assert.equal(r.skill?.id, ytSkill.id);
      assert.ok(listSkillsSync(undefined, TEST_OWNER_ID).length >= 7);
    });
  } finally {
    // Clean up temporary skills AND temporary execution_history entries written by test runs
    const db = getHandsSqliteDb();
    for (const id of CREATED_IDS) {
      if (db) {
        db.prepare('DELETE FROM execution_history WHERE skill_id = ?').run(id);
      }
      deleteSkillSync(id, TEST_OWNER_ID);
    }
  }

  // 20. Existing SQLite data integrity
  await check('20. Existing SQLite tables and row counts remain intact', () => {
    const afterCounts = getTableCounts();
    assert.deepEqual(afterCounts, initialCounts);
  });

  console.log('ALL_STAGE3_FAST_PATH_TESTS_PASSED (20/20)');
}

runTests().catch((err) => {
  console.error('STAGE3_TEST_FAILED:', err);
  process.exit(1);
});
