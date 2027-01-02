import assert from 'node:assert/strict';
import {
  bindSkillVariables,
  compileSkillMetadata,
  deleteSkillSync,
  ensureHandsRegistryReady,
  getSkillByIdSync,
  mapWorkflowStepsToHybridSteps,
  recordExecutionHistorySync,
  routeIntent,
  upsertSkillSync,
} from '../server-hands-engine.ts';

async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  console.log(`  PASS  ${name}`);
}

const CREATED_IDS: string[] = [];
const TEST_OWNER_ID = 'fb:test_skill_engine_owner';

async function runTests() {
  const mode = await ensureHandsRegistryReady();
  console.log(`Skill registry storage mode: ${mode}`);

  try {
    // 1. AI-compiled skill with parameterized trigger & aliases
    await check('1. Create AI-compiled skill with {{topic}} placeholder & aliases', () => {
      const { skill } = compileSkillMetadata({
        id: 'test-yt-search-auto',
        name: 'Test YouTube Search',
        description: 'Search YouTube for any topic',
        triggers: ['Search YouTube for {{topic}}'],
        aliases: ['Find a video about {{topic}}', 'Play YouTube videos about {{topic}}'],
        source: 'ai_compiled',
        steps: [
          {
            id: 's1',
            mode: 'system',
            action: 'open_url_or_search',
            targetLabel: 'Search YouTube for {{topic}}',
            engine: 'youtube',
            query: '{{topic}}',
          },
        ],
      });
      CREATED_IDS.push(skill.id);
      upsertSkillSync(skill, false, TEST_OWNER_ID);
      assert.equal(skill.source, 'ai_compiled');
      assert.equal(skill.variables.length, 1);
      assert.equal(skill.variables[0].name, 'topic');
    });

    // 2 & 6 & 7. Direct demonstration mapping preserving coords, drag toX/toY, scroll deltaX/deltaY, wait, redaction
    await check('2/6/7. Recorded demonstration maps cleanly, preserves coords/drag/scroll/wait, redacts secrets', () => {
      const mapped = mapWorkflowStepsToHybridSteps([
        { id: 'r1', action: 'click', targetLabel: 'Address bar', x: 320, y: 80, delayMs: 250 },
        { id: 'r2', action: 'drag', targetLabel: 'Move card', x: 100, y: 200, toX: 600, toY: 450 },
        { id: 'r3', action: 'scroll', targetLabel: 'Scroll feed', deltaX: 120, deltaY: -450 },
        { id: 'r4', action: 'wait', targetLabel: 'Wait page', waitMs: 800 },
        { id: 'r5', action: 'type_text', targetLabel: 'Password box', text: 'password=supersecret', redacted: true },
        { id: 'r6', action: 'type_text', targetLabel: 'Search box', text: 'hello world', pressEnter: true },
      ]);
      assert.equal(mapped.unsupportedSteps.length, 0);
      assert.equal(mapped.sensitiveStepIndexes.length, 1);
      assert.equal(mapped.sensitiveStepIndexes[0], 5);

      const { skill } = compileSkillMetadata({
        id: 'test-rec-demo-auto',
        name: 'Test Recorded Demo',
        triggers: ['Run test recorded demo'],
        steps: mapped.mappedSteps,
        source: 'recorded',
        referenceScreen: { width: 1920, height: 1080 },
      });
      CREATED_IDS.push(skill.id);
      upsertSkillSync(skill, false, TEST_OWNER_ID);

      assert.equal(skill.source, 'recorded');
      assert.deepEqual(skill.referenceScreen, { width: 1920, height: 1080 });
      assert.equal(skill.steps.length, 6, 'Recorded wait/drag steps must not be silently dropped');

      const clickStep = skill.steps[0];
      assert.equal(clickStep.mode, 'vision');
      assert.equal(clickStep.x, 320);
      assert.equal(clickStep.y, 80);
      assert.equal(clickStep.delayBeforeMs, 250);

      const dragStep = skill.steps[1];
      assert.equal(dragStep.mode, 'vision');
      assert.equal(dragStep.toX, 600);
      assert.equal(dragStep.toY, 450);

      const scrollStep = skill.steps[2];
      assert.equal(scrollStep.mode, 'vision');
      assert.equal(scrollStep.deltaX, 120);
      assert.equal(scrollStep.deltaY, -450);

      const waitStep = skill.steps[3];
      assert.equal(waitStep.mode, 'system');
      assert.equal(waitStep.waitMs, 800);

      const redStep = skill.steps[4];
      assert.equal(redStep.mode, 'system');
      assert.equal(redStep.text, '');
      assert.equal(redStep.redacted, true);
      assert.equal(redStep.requiresConfirmation, true);

      const boundRed = bindSkillVariables(skill.steps, { topic: 'should-not-leak' }, []);
      assert.equal(boundRed[4].text, '', 'bindSkillVariables must never fill redacted step text');
      assert.equal(boundRed[4].requiresConfirmation, true);
    });

    // 3. Unsupported recorded action reported clearly (never silently dropped)
    await check('3. Unsupported/incomplete recorded step is reported explicitly', () => {
      const mapped = mapWorkflowStepsToHybridSteps([
        { id: 'u1', action: 'drag', targetLabel: 'Broken drag', x: 100, y: 200 },
        { id: 'u2', action: 'teleport_cursor', targetLabel: 'Unknown action' },
      ]);
      assert.equal(mapped.unsupportedSteps.length, 2);
      assert.match(mapped.unsupportedSteps[0].reason, /toX, toY/i);
      assert.match(mapped.unsupportedSteps[1].reason, /not supported/i);
    });

    // 4. Persistence & exact trigger match (0 AI calls)
    await check('4. Persisted exact trigger phrase matches locally (0 AI calls)', () => {
      const loaded = getSkillByIdSync('test-rec-demo-auto', TEST_OWNER_ID);
      assert.ok(loaded, 'Skill persisted in registry');
      const route = routeIntent('Run test recorded demo', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(route.routeType, 'learned_skill');
      assert.equal(route.skill?.id, 'test-rec-demo-auto');
      assert.ok(route.confidence >= 0.98);
    });

    // 5. Parameterized variable extraction & binding (0 AI calls)
    await check('5. Parameterized skill extracts {{topic}} and binds cleanly', () => {
      const r1 = routeIntent('Search YouTube for physics', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(r1.routeType, 'skill_with_variables');
      assert.equal(r1.skill?.id, 'test-yt-search-auto');
      assert.equal(r1.extractedVariables.topic, 'physics');

      const r2 = routeIntent('Play YouTube videos about quantum mechanics', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(r2.routeType, 'skill_with_variables');
      assert.equal(r2.skill?.id, 'test-yt-search-auto');
      assert.equal(r2.extractedVariables.topic, 'quantum mechanics');

      const bound = bindSkillVariables(r1.skill!.steps, r1.extractedVariables, r1.skill!.variables);
      assert.equal(bound[0].query, 'physics');
    });

    // 11. Ambiguity detection prevents wrong skill execution
    await check('11. Ambiguous matching skills return clarification instead of guessing', () => {
      const sA = compileSkillMetadata({
        id: 'test-ambig-alpha-auto',
        name: 'Prepare Daily Report Alpha',
        triggers: ['Prepare daily report alpha'],
        source: 'manual',
        steps: [{ id: 'a1', mode: 'system', action: 'open_application', targetLabel: 'Open Notepad', appName: 'notepad' }],
      }).skill;
      const sB = compileSkillMetadata({
        id: 'test-ambig-beta-auto',
        name: 'Prepare Daily Report Beta',
        triggers: ['Prepare daily report beta'],
        source: 'manual',
        steps: [{ id: 'b1', mode: 'system', action: 'open_application', targetLabel: 'Open Calculator', appName: 'calc' }],
      }).skill;
      CREATED_IDS.push(sA.id, sB.id);
      upsertSkillSync(sA, false, TEST_OWNER_ID);
      upsertSkillSync(sB, false, TEST_OWNER_ID);

      const route = routeIntent('Prepare daily report', undefined, { ownerId: TEST_OWNER_ID });
      assert.equal(route.routeType, 'ambiguous_or_sensitive');
      assert.ok((route.candidates || []).length >= 2, 'Should surface tied skill candidates');
      assert.equal(route.skill, undefined, 'Must not pick a skill blindly when ambiguous');
    });

    // 12. Stats recording & persistence
    await check('12. Execution history updates success/failure counts & avgDurationMs', () => {
      recordExecutionHistorySync({
        skillId: 'test-yt-search-auto',
        skillName: 'Test YouTube Search',
        goal: 'Search YouTube for physics',
        planSource: 'skill',
        status: 'completed',
        aiCalls: 0,
        intentMs: 0.4,
        skillLookupMs: 0.3,
        aiPlanMs: 0,
        compileMs: 0.2,
        dispatchMs: 120,
        totalMs: 121,
        recoveryAttempts: 0,
        stepsCompleted: 1,
        stepsTotal: 1,
        variables: { topic: 'physics' },
      }, TEST_OWNER_ID);
      const updated = getSkillByIdSync('test-yt-search-auto', TEST_OWNER_ID);
      assert.ok(updated);
      assert.equal(updated.runCount, 1);
      assert.equal(updated.successCount, 1);
      assert.equal(updated.avgDurationMs, 121);
      assert.ok(typeof updated.lastRunAtMs === 'number');
    });

    console.log('ALL_SKILL_ENGINE_TESTS_PASSED (7/7)');
  } finally {
    for (const id of CREATED_IDS) {
      deleteSkillSync(id, TEST_OWNER_ID);
    }
  }
}

runTests().catch((err) => {
  console.error('SKILL_ENGINE_TEST_FAILED:', err);
  process.exit(1);
});
