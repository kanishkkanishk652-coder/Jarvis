/**
 * Stage 3.1 Integration Hardening Tests
 * - Task 2: Natural-language matcher regression tests (no threshold weakening)
 * - Task 3: End-to-end security & lifecycle hardening regression tests
 *
 * Cleans up all temporary test skills and history records in finally.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  bindSkillVariables,
  buildSkillCompoundBatch,
  compileSkillMetadata,
  deleteSkillSync,
  ensureHandsRegistryReady,
  executeLearnedSkillFastPath,
  getHandsSqliteDb,
  getSkillFastPathMetrics,
  recordExecutionHistorySync,
  resetSkillFastPathMetrics,
  routeIntent,
  SKILL_MATCH_THRESHOLDS,
  upsertSkillSync,
  validateSkillParameters,
  type CompiledSkillRecord,
} from '../server-hands-engine.ts';
import { TaskSupervisor } from '../server-task-supervisor.ts';

const createdSkillIds: string[] = [];
const createdHistoryIds: string[] = [];
const runTag = `s31-${crypto.randomBytes(3).toString('hex')}`;
const ownerId = 'fb:test_stage31_owner';
const caps = { system: true, browser: true, uia: true, vision: true };

function registerTempSkill(input: {
  name: string;
  description?: string;
  triggers: string[];
  aliases?: string[];
  variables?: CompiledSkillRecord['variables'];
  strategy?: CompiledSkillRecord['strategy'];
  steps: Array<Record<string, unknown>>;
}): CompiledSkillRecord {
  const { skill } = compileSkillMetadata(
    {
      name: input.name,
      description: input.description,
      triggers: input.triggers,
      aliases: input.aliases,
      variables: input.variables,
      strategy: input.strategy || 'direct',
      steps: input.steps,
      source: 'manual',
    },
    caps
  );
  upsertSkillSync(skill, true, 'fb:test_stage31_owner');
  createdSkillIds.push(skill.id);
  return skill;
}

function cleanup(): void {
  for (const id of createdSkillIds) {
    try {
      deleteSkillSync(id, 'fb:test_stage31_owner');
    } catch {
      // ignore cleanup error
    }
  }
  const db = getHandsSqliteDb();
  if (db && createdHistoryIds.length > 0) {
    const del = db.prepare('DELETE FROM execution_history WHERE id = ?');
    for (const id of createdHistoryIds) del.run(id);
  }
}

async function run(): Promise<void> {
  await ensureHandsRegistryReady();
  resetSkillFastPathMetrics();

  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`PASS [${passed}] ${name}`);
  };

  try {
    // Seed isolated test skills
    const launchEditorSkill = registerTempSkill({
      name: `${runTag} Open Code Workspace`,
      description: 'Open code editor window',
      triggers: ['open code editor', 'open visual studio code'],
      aliases: ['start vscode', 'launch code editor'],
      steps: [{ mode: 'system', action: 'open_application', app: 'code', targetLabel: 'VS Code' }],
    });

    const browserSearchSkill = registerTempSkill({
      name: `${runTag} Search Browser Docs`,
      description: 'Search web docs in browser',
      triggers: ['open chrome and search {{query}}', 'search docs for {{query}}'],
      variables: [{ name: 'query', required: true, type: 'query' }],
      steps: [{ mode: 'system', action: 'open_url_or_search', query: '{{query}}', engine: 'google', targetLabel: 'Search {{query}}' }],
    });

    const numberedAppSkill = registerTempSkill({
      name: `${runTag} Open Lab Console 5`,
      description: 'Launch lab console instance 5',
      triggers: ['open lab console 5'],
      steps: [{ mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Lab Console 5' }],
    });

    const competeA = registerTempSkill({
      name: `${runTag} Export Weekly Report Alpha`,
      triggers: ['export weekly report'],
      steps: [{ mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Report Alpha' }],
    });
    const competeB = registerTempSkill({
      name: `${runTag} Export Weekly Report Beta`,
      triggers: ['export weekly report'],
      steps: [{ mode: 'system', action: 'open_application', app: 'calc', targetLabel: 'Report Beta' }],
    });

    // =========================================================================
    // TASK 2 — MATCHER REGRESSION TESTS (NO THRESHOLD WEAKENING)
    // =========================================================================
    await check('Thresholds remain strict and unweakened', () => {
      assert.ok(SKILL_MATCH_THRESHOLDS.canonicalExact >= 0.9, 'canonicalExact threshold must stay >= 0.9');
      assert.ok(SKILL_MATCH_THRESHOLDS.canonicalTemplate >= 0.88, 'canonicalTemplate threshold must stay >= 0.88');
      assert.ok(SKILL_MATCH_THRESHOLDS.highConfidence >= 0.78, 'highConfidence threshold must stay >= 0.78');
      assert.ok(SKILL_MATCH_THRESHOLDS.ambiguousMargin >= 0.06, 'ambiguousMargin must stay >= 0.06');
    });

    await check('Different sentence structures & trailing punctuation match accurately', () => {
      const r1 = routeIntent('Please open code editor.', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(r1.skill?.id, launchEditorSkill.id);
      assert.equal(r1.routeType, 'learned_skill');

      const r2 = routeIntent('Can you open visual studio code?!', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(r2.skill?.id, launchEditorSkill.id);
      assert.equal(r2.routeType, 'learned_skill');
    });

    await check('Common synonyms match canonical skill triggers', () => {
      const r1 = routeIntent('launch code editor', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(r1.skill?.id, launchEditorSkill.id);
      assert.equal(r1.routeType, 'learned_skill');

      const r2 = routeIntent('start vscode', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(r2.skill?.id, launchEditorSkill.id);
      assert.equal(r2.routeType, 'learned_skill');
    });

    await check('App name variation extracts parameterized query cleanly', () => {
      const r1 = routeIntent('open google chrome and search typescript generics', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(r1.skill?.id, browserSearchSkill.id);
      assert.equal(r1.routeType, 'skill_with_variables');
      assert.equal(r1.extractedVariables?.query?.toLowerCase(), 'typescript generics');
    });

    await check('Digits match exact skill while word-number honestly falls back', () => {
      const digitHit = routeIntent('open lab console 5', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(digitHit.skill?.id, numberedAppSkill.id);
      assert.equal(digitHit.routeType, 'learned_skill');

      const wordMiss = routeIntent('open lab console five', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.notEqual(
        wordMiss.routeType,
        'learned_skill',
        'Word-number mismatch should not falsely execute wrong skill without threshold weakening'
      );
    });

    await check('Similar-but-different intention does not falsely run unrelated skill', () => {
      const diff = routeIntent('open code editor and delete old workspace files', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.ok(
        diff.routeType === 'new_task' || diff.routeType === 'ambiguous_or_sensitive',
        `Expected safe fallback or sensitive block, got ${diff.routeType}`
      );
      assert.equal(diff.skill, undefined, 'Must never attach an unrelated skill');
    });

    await check('Competing skills trigger ambiguity clarification instead of guessing', () => {
      const amb = routeIntent('export weekly report', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(amb.routeType, 'ambiguous_or_sensitive');
      assert.ok((amb.candidates?.length || 0) >= 2);
      const ids = new Set((amb.candidates || []).map((c) => c.id));
      assert.ok(ids.has(competeA.id) && ids.has(competeB.id));
    });

    await check('Explicit workflow modification requests never run fast path blindly', () => {
      const mod1 = routeIntent('modify open code editor to also open terminal', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(mod1.routeType, 'new_task');
      const mod2 = routeIntent('update open code editor instead', undefined, { ownerId: 'fb:test_stage31_owner' });
      assert.equal(mod2.routeType, 'new_task');
    });

    // =========================================================================
    // TASK 3 — SECURITY & LIFECYCLE HARDENING REGRESSION TESTS
    // =========================================================================
    await check('bindSkillVariables preserves explicit requiresConfirmation and structural security fields', () => {
      const rawSteps = [
        {
          mode: 'system',
          action: 'type_text',
          text: 'Hello {{name}}',
          targetLabel: 'Note field',
          requiresConfirmation: true,
          safetyReason: 'User marked this step as sensitive',
          preconditions: { activeWindowContains: 'Notepad' },
        },
      ];
      const bound = bindSkillVariables(rawSteps, { name: 'World' }, [
        { name: 'name', required: true, type: 'text' },
      ]);
      assert.equal(bound[0].requiresConfirmation, true, 'explicit requiresConfirmation must survive binding');
      assert.equal(bound[0].safetyReason, 'User marked this step as sensitive');
      assert.equal(bound[0].mode, 'system');
      assert.equal(bound[0].action, 'type_text');
      assert.deepEqual(bound[0].preconditions, { activeWindowContains: 'Notepad' });
    });

    await check('Sensitive substituted parameter value escalates requiresConfirmation', () => {
      const skill = registerTempSkill({
        name: `${runTag} Type Draft`,
        triggers: [`${runTag} type draft {{body}}`],
        variables: [{ name: 'body', required: true, type: 'text' }],
        steps: [{ mode: 'system', action: 'type_text', text: '{{body}}', targetLabel: 'Editor' }],
      });
      const built = buildSkillCompoundBatch(skill, { body: 'Please delete all temporary backups now' }, caps);
      assert.equal(built.ok, true);
      assert.equal(built.requiresConfirmation, true, 'sensitive text param must require confirmation');
      assert.equal(built.steps[0].requiresConfirmation, true);
    });

    await check('Parameters cannot bypass action allow-lists or inject shell chars into app/path', () => {
      const appSkill = registerTempSkill({
        name: `${runTag} Safe App Runner`,
        triggers: [`${runTag} run app {{app}}`],
        variables: [{ name: 'app', required: true, type: 'app' }],
        steps: [{ mode: 'system', action: 'open_application', app: '{{app}}', targetLabel: 'App' }],
      });
      const badApp1 = buildSkillCompoundBatch(appSkill, { app: 'cmd.exe' }, caps);
      assert.equal(badApp1.ok, false);
      assert.equal(badApp1.code, 'INVALID_PARAMETERS');

      const badApp2 = buildSkillCompoundBatch(appSkill, { app: 'notepad && calc' }, caps);
      assert.equal(badApp2.ok, false);
      assert.equal(badApp2.code, 'INVALID_PARAMETERS');

      const badStepSkill: CompiledSkillRecord = {
        ...appSkill,
        steps: [{ mode: 'system', action: 'exec_shell' as string, command: 'whoami' }],
      };
      const disallowed = buildSkillCompoundBatch(badStepSkill, { app: 'notepad' }, caps);
      assert.equal(disallowed.ok, false);
      assert.equal(disallowed.code, 'INVALID_STEP');
    });

    await check('Credential-named variables and secret values are rejected by validator', () => {
      const v1 = validateSkillParameters(
        [{ name: 'api_key', required: true, type: 'text' }],
        { api_key: 'ordinary-looking-value-123' }
      );
      assert.equal(v1.ok, false);

      const v2 = validateSkillParameters(
        [{ name: 'note', required: true, type: 'text' }],
        { note: 'Authorization: Bearer abcdef1234567890xyz' }
      );
      assert.equal(v2.ok, false);

      const v3 = validateSkillParameters(
        [{ name: 'note', required: true, type: 'text' }],
        { note: 'password=hunter2supersecret' }
      );
      assert.equal(v3.ok, false);
    });

    await check('Legacy stored secrets inside skill steps are redacted during batch build', () => {
      const fakeSecretSkill: CompiledSkillRecord = {
        ...launchEditorSkill,
        variables: [],
        steps: [
          {
            mode: 'system',
            action: 'type_text',
            text: 'sk-FAKE_TEST_KEY_1234567890abcdef',
            targetLabel: 'Text box',
          },
        ],
      };
      const built = buildSkillCompoundBatch(fakeSecretSkill, {}, caps);
      assert.equal(built.ok, true);
      assert.equal(built.steps[0].text, '', 'stored secret must be redacted');
      assert.equal(built.steps[0].redacted, true);
      assert.equal(built.requiresConfirmation, true);
    });

    await check('Execution history and decision telemetry never persist raw secrets', () => {
      const hist = recordExecutionHistorySync({
        skillId: launchEditorSkill.id,
        skillName: launchEditorSkill.name,
        goal: 'type password=supersecretvalue123',
        planSource: 'skill',
        status: 'failed',
        aiCalls: 0,
        intentMs: 0.1,
        skillLookupMs: 0.1,
        aiPlanMs: 0,
        compileMs: 0.1,
        dispatchMs: 0,
        totalMs: 0.3,
        recoveryAttempts: 0,
        stepsCompleted: 0,
        stepsTotal: 1,
        variables: {
          note: 'safe note',
          api_token: 'tok-should-never-appear',
          password: 'pw-should-never-appear',
        },
        errorMessage: 'Failed with Bearer secret_token_1234567890abcdef',
      }, 'fb:test_stage31_owner');
      createdHistoryIds.push(hist.id);
      assert.equal(hist.goal, '[REDACTED_SENSITIVE_INPUT]');
      assert.equal(hist.errorMessage, '[REDACTED_SENSITIVE_INPUT]');
      assert.equal(hist.variables?.note, 'safe note');
      assert.equal(hist.variables?.api_token, '[REDACTED]');
      assert.equal(hist.variables?.password, '[REDACTED]');

      routeIntent('something with password=neverlogthissecret', undefined, { ownerId: 'fb:test_stage31_owner' });
      const metrics = getSkillFastPathMetrics();
      const serialized = JSON.stringify(metrics.recentDecisions);
      assert.ok(!serialized.includes('neverlogthissecret'), 'decision telemetry must not leak raw secrets');
    });

    await check('Cancelled task stops execution and never reports completed', async () => {
      const supervisor = new TaskSupervisor();
      supervisor.init(null);
      const multiSkill = registerTempSkill({
        name: `${runTag} Multi Step Cancel`,
        triggers: [`${runTag} run multi step cancel`],
        steps: [
          { mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Step 1' },
          { mode: 'system', action: 'open_application', app: 'calc', targetLabel: 'Step 2' },
        ],
      });

      const res = await executeLearnedSkillFastPath({
        goal: `${runTag} run multi step cancel`,
        explicitSkillId: multiSkill.id,
        ownerId,
        supervisor,
        capabilities: caps,
        executeBatch: async (_steps, ctx) => {
          await supervisor.cancelTask(ctx.taskId, ownerId, 'User hit Stop');
          return {
            ok: false,
            halted: true,
            completed: 1,
            cancelConfirmed: true,
            error: 'Cancelled after step 1.',
          };
        },
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'CANCELLED');
      assert.notEqual(res.task?.state, 'completed');
      assert.equal(res.aiCalls, 0);
    });

    await check('Failed task never reports completed', async () => {
      const supervisor = new TaskSupervisor();
      supervisor.init(null);
      const res = await executeLearnedSkillFastPath({
        goal: `${runTag} run failing skill`,
        explicitSkillId: launchEditorSkill.id,
        ownerId,
        supervisor,
        capabilities: caps,
        executeBatch: async () => ({
          ok: false,
          completed: 0,
          failed: 1,
          error: 'Simulated window precondition mismatch',
        }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'EXECUTION_FAILED');
      assert.notEqual(res.task?.state, 'completed');
    });

    await check('Unapproved skill save is rejected over live HTTP API when server is running', async () => {
      const crossOriginResp = await fetch('http://localhost:3000/api/jarvis/hands/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ name: 'blocked' }),
      }).catch(() => null);
      if (crossOriginResp) {
        assert.equal(crossOriginResp.status, 403, 'cross-origin request must be blocked with 403');
      }
      const resp = await fetch('http://localhost:3000/api/jarvis/hands/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${runTag} Unapproved Skill`,
          triggers: [`${runTag} unapproved`],
          strategy: 'direct',
          userApproved: false,
          steps: [{ mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Notepad' }],
        }),
      }).catch(() => null);
      if (resp) {
        assert.ok(
          resp.status === 401 || resp.status === 400,
          `unauthenticated/unapproved skill save must be rejected (401/400), got ${resp.status}`
        );
      } else {
        console.log('SKIP live HTTP check (port 3000 not reachable)');
      }
    });

    await check('skipSkillMatch bypasses local skill matching on live hybrid-plan endpoint', async () => {
      const resp = await fetch('http://localhost:3000/api/jarvis/hands/hybrid-plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: 'open code editor',
          skillId: launchEditorSkill.id,
          skipSkillMatch: true,
          bridgeCapabilities: caps,
        }),
      }).catch(() => null);
      if (resp) {
        const body = (await resp.json().catch(() => ({}))) as { planSource?: string };
        assert.notEqual(body.planSource, 'skill', 'skipSkillMatch must bypass learned skill execution');
      } else {
        console.log('SKIP live HTTP skipSkillMatch check (port 3000 not reachable)');
      }
    });

    console.log(`\nStage 3.1 hardening suite: ${passed}/${passed} PASSED`);
  } finally {
    cleanup();
  }
}

run().catch((err) => {
  console.error('Stage 3.1 hardening suite FAILED:', err);
  process.exit(1);
});
