/**
 * Stage M2 — Multi-Tenant Data Isolation Verification Suite
 *
 * SAFETY:
 * - Runs EXCLUSIVELY against isolated temporary directories under os.tmpdir().
 * - Sets JARVIS_DISABLE_TELEMETRY_PERSIST=true so live data/jarvis_ai_telemetry.json is never mutated.
 * - Never touches live data/jarvis_skills.db.
 */

process.env.JARVIS_DISABLE_TELEMETRY_PERSIST = 'true';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage } from 'node:http';
import {
  __configureHandsRegistryForTests,
  compileSkillMetadata,
  deleteSkillSync,
  getHandsCacheStats,
  getHandsMigrationStatus,
  getSkillByIdSync,
  getSkillFastPathMetrics,
  incrementSkillUseCountSync,
  isValidLegacyOwnerId,
  listExecutionHistorySync,
  listSkillsSync,
  migrateSkillsSchemaIfNeeded,
  recordExecutionHistorySync,
  recordFastPathDispatchMetrics,
  resetSkillFastPathMetrics,
  routeIntent,
  safeSkillFilePath,
  upsertSkillSync,
} from '../server-hands-engine.ts';
import { OwnerBrowserCdpRegistry } from '../server-browser-cdp.ts';
import { UnifiedPerceptionEngine } from '../server-perception-engine.ts';
import { TaskSupervisor } from '../server-task-supervisor.ts';
import {
  getCircuitBreakerSnapshot,
  getProviderCircuitState,
  getTelemetrySummary,
  recordAiCallFailure,
  recordAiCallSuccess,
  recordCircuitFailure,
  resetProviderCircuitBreakers,
  resetSessionTelemetry,
  selectRankedCandidates,
} from '../server-ai-router.ts';
import { AiProviderError } from '../server-ai-providers.ts';
import { getPublicProvidersStatus, setRequestByokOwner } from '../server-byok.ts';
import { CapabilityRegistry } from '../server-capability-registry.ts';
import { registerDefaultCapabilities } from '../server-control-router.ts';
import { getIntelligenceStatusSnapshot } from '../server-intelligence-engine.ts';

const OWNER_A = 'fb:stage-m2-owner-alpha';
const OWNER_B = 'fb:stage-m2-owner-beta';
const LEGACY_OWNER = 'fb:stage-m2-legacy-owner-1';

const tests: Array<{ name: string; fn: () => Promise<void> | void }> = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-m2-${prefix}-`));
}

function makeSkill(name: string, ownerId: string, trigger?: string) {
  const { skill } = compileSkillMetadata(
    {
      name,
      triggers: [trigger || name],
      steps: [{ id: 's1', mode: 'system', action: 'open_application', targetLabel: 'Open Notepad', appName: 'notepad' }],
      source: 'manual',
    },
    { system: true, browser: true, uia: true, vision: true },
    10
  );
  return { ...skill, ownerId };
}

function makeHistoryEntry(
  overrides: { skillId?: string; skillName?: string; goal: string; planSource: 'skill' | 'compiled_ai' | 'fast_path' | 'workflow'; status: 'completed' | 'failed' | 'paused' | 'stopped' }
) {
  return {
    ...overrides,
    aiCalls: 0,
    intentMs: 0,
    skillLookupMs: 0,
    aiPlanMs: 0,
    compileMs: 0,
    dispatchMs: 0,
    totalMs: 0,
    recoveryAttempts: 0,
    stepsCompleted: 1,
    stepsTotal: 1,
  };
}

function makeFakeReq(ownerId?: string): IncomingMessage {
  const req = {
    headers: { host: 'localhost:3000' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
  if (ownerId) {
    setRequestByokOwner(req, ownerId);
  }
  return req;
}

function makeLegacyDb(dbPath: string, skillCount = 4, historyCount = 41) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      triggers_json TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      variables_json TEXT NOT NULL DEFAULT '[]',
      strategy TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'ai_compiled',
      reference_screen_json TEXT,
      coordinate_dependent INTEGER NOT NULL DEFAULT 0,
      compiled_cache_key TEXT NOT NULL DEFAULT '',
      use_count INTEGER NOT NULL DEFAULT 0,
      run_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      last_run_at_ms INTEGER,
      last_success_at_ms INTEGER,
      avg_latency_ms REAL NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE execution_history (
      id TEXT PRIMARY KEY,
      skill_id TEXT,
      skill_name TEXT,
      goal TEXT NOT NULL,
      plan_source TEXT NOT NULL,
      status TEXT NOT NULL,
      ai_calls INTEGER NOT NULL DEFAULT 0,
      intent_ms REAL NOT NULL DEFAULT 0,
      skill_lookup_ms REAL NOT NULL DEFAULT 0,
      ai_plan_ms REAL NOT NULL DEFAULT 0,
      compile_ms REAL NOT NULL DEFAULT 0,
      dispatch_ms REAL NOT NULL DEFAULT 0,
      total_ms REAL NOT NULL DEFAULT 0,
      recovery_attempts INTEGER NOT NULL DEFAULT 0,
      steps_completed INTEGER NOT NULL DEFAULT 0,
      steps_total INTEGER NOT NULL DEFAULT 0,
      variables_json TEXT,
      error_message TEXT,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX idx_history_skill_id ON execution_history(skill_id);
    CREATE INDEX idx_history_created_at ON execution_history(created_at_ms DESC);
  `);
  const now = Date.now();
  const insSkill = db.prepare(
    `INSERT INTO skills (id, name, triggers_json, strategy, steps_json, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, 'direct', ?, ?, ?)`
  );
  for (let i = 1; i <= skillCount; i++) {
    insSkill.run(
      `legacy-skill-${i}`,
      `Legacy Skill ${i}`,
      JSON.stringify([`legacy skill ${i}`]),
      JSON.stringify([{ id: 's1', mode: 'system', action: 'open_app', target: 'notepad' }]),
      now - i * 1000,
      now - i * 1000
    );
  }
  const insHist = db.prepare(
    `INSERT INTO execution_history (id, skill_id, skill_name, goal, plan_source, status, created_at_ms)
     VALUES (?, ?, ?, ?, 'skill', 'completed', ?)`
  );
  for (let i = 1; i <= historyCount; i++) {
    const sid = `legacy-skill-${((i - 1) % skillCount) + 1}`;
    insHist.run(`hist-${i}`, sid, `Legacy Skill ${sid}`, `Goal ${i}`, now - i * 500);
  }
  db.close();
}

test('1. Same-slug skill CRUD, routing, JSON mirror, and cache isolation across owners', async () => {
  const tmpDir = makeTempDir('crud');
  try {
    const mode = await __configureHandsRegistryForTests({ dataDir: tmpDir });
    assert.equal(mode, 'sqlite');

    const skillA = makeSkill('Open Chrome', OWNER_A, 'open chrome alpha');
    const skillB = makeSkill('Open Chrome', OWNER_B, 'open chrome beta');
    assert.equal(skillA.id, skillB.id, 'Both owners should be able to use identical slug');

    upsertSkillSync({ ...skillA, description: 'Alpha private description' }, true, OWNER_A);
    upsertSkillSync({ ...skillB, description: 'Beta private description' }, true, OWNER_B);

    // Owner-partitioned JSON mirrors must differ and never overwrite each other
    const pathA = safeSkillFilePath(skillA.id, OWNER_A);
    const pathB = safeSkillFilePath(skillB.id, OWNER_B);
    assert.ok(pathA && pathB && pathA !== pathB);
    assert.ok(fs.existsSync(pathA));
    assert.ok(fs.existsSync(pathB));
    assert.equal(JSON.parse(fs.readFileSync(pathA, 'utf8')).description, 'Alpha private description');
    assert.equal(JSON.parse(fs.readFileSync(pathB, 'utf8')).description, 'Beta private description');

    // Reads are strictly isolated
    assert.equal(getSkillByIdSync(skillA.id, OWNER_A)?.description, 'Alpha private description');
    assert.equal(getSkillByIdSync(skillB.id, OWNER_B)?.description, 'Beta private description');
    assert.equal(getSkillByIdSync(skillA.id, 'fb:stranger-user'), null);
    assert.equal(getSkillByIdSync(skillA.id, ''), null);
    assert.equal(listSkillsSync(undefined, OWNER_A).length, 1);
    assert.equal(listSkillsSync(undefined, OWNER_B).length, 1);
    assert.equal(listSkillsSync(undefined, 'fb:stranger-user').length, 0);

    // Intent routing never crosses owners
    const routeA = routeIntent('open chrome alpha', undefined, { ownerId: OWNER_A });
    const routeCross = routeIntent('open chrome alpha', undefined, { ownerId: OWNER_B });
    assert.equal(routeA.skill?.description, 'Alpha private description');
    assert.equal(routeCross.skill, undefined);

    // Increment & delete by B never affects A
    incrementSkillUseCountSync(skillB.id, OWNER_B);
    assert.equal(getSkillByIdSync(skillA.id, OWNER_A)?.useCount, 0);
    assert.equal(getSkillByIdSync(skillB.id, OWNER_B)?.useCount, 1);

    assert.equal(deleteSkillSync(skillA.id, OWNER_B), true);
    assert.equal(getSkillByIdSync(skillB.id, OWNER_B), null);
    assert.equal(getSkillByIdSync(skillA.id, OWNER_A)?.description, 'Alpha private description');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. 200-skill cache starvation by Owner A does not evict Owner B skill bucket', async () => {
  const tmpDir = makeTempDir('cache');
  try {
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    const bSkill = makeSkill('Beta Anchor', OWNER_B, 'beta anchor workflow');
    upsertSkillSync(bSkill, false, OWNER_B);

    for (let i = 1; i <= 200; i++) {
      upsertSkillSync(makeSkill(`Alpha Bulk ${i}`, OWNER_A, `alpha bulk ${i}`), false, OWNER_A);
    }

    assert.equal(listSkillsSync(undefined, OWNER_B).length, 1);
    assert.equal(listSkillsSync(undefined, OWNER_A).length, 200);
    assert.equal(getSkillByIdSync(bSkill.id, OWNER_B)?.name, 'Beta Anchor');
    assert.equal(getHandsCacheStats(OWNER_B).indexedSkills, 1);
    assert.equal(getHandsCacheStats(OWNER_A).indexedSkills, 200);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Execution history isolation & per-owner 500-row prune survival', async () => {
  const tmpDir = makeTempDir('history');
  try {
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    const sA = makeSkill('Alpha Runner', OWNER_A);
    const sB = makeSkill('Beta Runner', OWNER_B);
    upsertSkillSync(sA, false, OWNER_A);
    upsertSkillSync(sB, false, OWNER_B);

    for (let i = 1; i <= 5; i++) {
      recordExecutionHistorySync(
        makeHistoryEntry({ skillId: sB.id, skillName: sB.name, goal: `Beta run ${i}`, planSource: 'skill', status: 'completed' }),
        OWNER_B
      );
    }
    for (let i = 1; i <= 525; i++) {
      recordExecutionHistorySync(
        makeHistoryEntry({ skillId: sA.id, skillName: sA.name, goal: `Alpha run ${i}`, planSource: 'skill', status: 'completed' }),
        OWNER_A
      );
    }

    const histA = listExecutionHistorySync(undefined, 200, OWNER_A);
    const histB = listExecutionHistorySync(undefined, 50, OWNER_B);
    const histStranger = listExecutionHistorySync(undefined, 50, 'fb:stranger-user');
    assert.equal(histA.length, 200, 'listExecutionHistorySync caps at 200 rows');
    assert.equal(histB.length, 5, 'Owner B history must survive Owner A 510-row prune untouched');
    assert.equal(histStranger.length, 0);
    assert.ok(histB.every((h) => h.goal.startsWith('Beta run ')));

    // Verify exact per-owner row counts inside the temp SQLite DB (500 pruned for A, 5 intact for B)
    const verifyDb = new DatabaseSync(path.join(tmpDir, 'jarvis_skills.db'), { readOnly: true });
    const countA = Number((verifyDb.prepare('SELECT COUNT(*) AS c FROM execution_history WHERE owner_id = ?').get(OWNER_A) as { c: number }).c);
    const countB = Number((verifyDb.prepare('SELECT COUNT(*) AS c FROM execution_history WHERE owner_id = ?').get(OWNER_B) as { c: number }).c);
    verifyDb.close();
    assert.equal(countA, 500, 'Owner A history pruned to 500 rows in SQLite');
    assert.equal(countB, 5, 'Owner B history remains 5 rows in SQLite');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. json-fallback v2 store isolates skills and history per owner', async () => {
  const tmpDir = makeTempDir('fallback');
  try {
    const mode = await __configureHandsRegistryForTests({ dataDir: tmpDir, forceJsonFallback: true });
    assert.equal(mode, 'json-fallback');

    const sA = makeSkill('Shared Name', OWNER_A, 'shared trigger a');
    const sB = makeSkill('Shared Name', OWNER_B, 'shared trigger b');
    upsertSkillSync({ ...sA, description: 'Fallback A' }, false, OWNER_A);
    upsertSkillSync({ ...sB, description: 'Fallback B' }, false, OWNER_B);

    recordExecutionHistorySync(
      makeHistoryEntry({ skillId: sA.id, skillName: sA.name, goal: 'Fallback Goal A', planSource: 'skill', status: 'completed' }),
      OWNER_A
    );
    recordExecutionHistorySync(
      makeHistoryEntry({ skillId: sB.id, skillName: sB.name, goal: 'Fallback Goal B', planSource: 'skill', status: 'completed' }),
      OWNER_B
    );

    assert.equal(getSkillByIdSync(sA.id, OWNER_A)?.description, 'Fallback A');
    assert.equal(getSkillByIdSync(sB.id, OWNER_B)?.description, 'Fallback B');
    assert.equal(listExecutionHistorySync(undefined, 10, OWNER_A).length, 1);
    assert.equal(listExecutionHistorySync(undefined, 10, OWNER_B)[0].goal, 'Fallback Goal B');
    assert.equal(listSkillsSync(undefined, 'fb:nobody').length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Fail-safe SQLite migration blocks without valid JARVIS_LEGACY_OWNER_ID and preserves 4+41 rows with valid owner', async () => {
  const tmpDir = makeTempDir('mig');
  const prevLegacy = process.env.JARVIS_LEGACY_OWNER_ID;
  try {
    const dbPath = path.join(tmpDir, 'jarvis_skills.db');
    makeLegacyDb(dbPath, 4, 41);

    // Unset -> must fail closed and leave rows untouched
    delete process.env.JARVIS_LEGACY_OWNER_ID;
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    const blockedUnset = getHandsMigrationStatus();
    assert.equal(blockedUnset.status, 'blocked_missing_legacy_owner');
    assert.equal(blockedUnset.skillsCount, 4);
    assert.equal(blockedUnset.historyCount, 41);
    assert.equal(listSkillsSync(undefined, OWNER_A).length, 0);
    assert.equal(listExecutionHistorySync(undefined, 50, OWNER_A).length, 0);
    assert.throws(() => upsertSkillSync(makeSkill('Nope', OWNER_A), false, OWNER_A));

    // Invalid owner IDs must all fail validation
    for (const bad of ['local-owner', 'st:abc123', '*', 'fb:x', 'user@example.com']) {
      assert.equal(isValidLegacyOwnerId(bad), false, `Expected invalid legacy owner: ${bad}`);
      process.env.JARVIS_LEGACY_OWNER_ID = bad;
      await __configureHandsRegistryForTests({ dataDir: tmpDir });
      assert.equal(getHandsMigrationStatus().status, 'blocked_missing_legacy_owner');
    }

    // Valid explicit fb:<uid> -> creates backup & migrates atomically preserving all 4+41 rows
    process.env.JARVIS_LEGACY_OWNER_ID = LEGACY_OWNER;
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    const migrated = getHandsMigrationStatus();
    assert.equal(migrated.status, 'migrated');
    assert.equal(migrated.skillsCount, 4);
    assert.equal(migrated.historyCount, 41);
    assert.ok(migrated.backupPath && fs.existsSync(migrated.backupPath), 'Pre-migration backup must exist');

    assert.equal(listSkillsSync(undefined, LEGACY_OWNER).length, 4);
    assert.equal(listExecutionHistorySync(undefined, 100, LEGACY_OWNER).length, 41);
    assert.equal(listSkillsSync(undefined, OWNER_B).length, 0, 'Migrated rows must be invisible to other users');
    assert.equal(listExecutionHistorySync(undefined, 100, OWNER_B).length, 0);

    // Re-running migration is idempotent
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    assert.equal(getHandsMigrationStatus().status, 'already_migrated');
    assert.equal(listSkillsSync(undefined, LEGACY_OWNER).length, 4);
    assert.equal(listExecutionHistorySync(undefined, 100, LEGACY_OWNER).length, 41);
  } finally {
    if (prevLegacy === undefined) delete process.env.JARVIS_LEGACY_OWNER_ID;
    else process.env.JARVIS_LEGACY_OWNER_ID = prevLegacy;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Minimal legacy schema skills(id, name) migrates cleanly in temp DB', () => {
  const tmpDir = makeTempDir('min-mig');
  try {
    const dbPath = path.join(tmpDir, 'min.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
    db.prepare('INSERT INTO skills (id, name) VALUES (?, ?)').run('only-one', 'Only One');

    const blocked = migrateSkillsSchemaIfNeeded(db, { dbFilePath: dbPath, legacyOwnerId: '' });
    assert.equal(blocked.status, 'blocked_missing_legacy_owner');

    const ok = migrateSkillsSchemaIfNeeded(db, { dbFilePath: dbPath, legacyOwnerId: LEGACY_OWNER });
    assert.equal(ok.status, 'migrated');
    assert.equal(ok.skillsCount, 1);
    const row = db.prepare('SELECT owner_id, id, name FROM skills').get() as { owner_id: string; id: string; name: string };
    assert.equal(row.owner_id, LEGACY_OWNER);
    assert.equal(row.id, 'only-one');
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Browser CDP registry isolates instances and rejects missing ownerId', () => {
  const registry = new OwnerBrowserCdpRegistry(4);
  assert.throws(() => registry.getForOwner(''));
  const mA = registry.getForOwner(OWNER_A);
  const mB = registry.getForOwner(OWNER_B);
  assert.notEqual(mA, mB);
  assert.equal(registry.getForOwner(OWNER_A), mA);
  assert.equal(registry.getExistingForOwner('fb:nonexistent'), null);
  assert.equal(registry.getOwnerCount(), 2);

  // Adding beyond maxOwners evicts oldest disconnected entry without dropping active references
  registry.getForOwner('fb:user-3');
  registry.getForOwner('fb:user-4');
  registry.getForOwner('fb:user-5');
  assert.equal(registry.getOwnerCount(), 4);
});

test('8. Perception Engine isolates synthetic input, status, SSE listeners, and takeover state per owner', () => {
  const engine = new UnifiedPerceptionEngine();
  const supervisor = new TaskSupervisor();
  supervisor.init(null);
  engine.attachSupervisor(supervisor);

  const taskA = supervisor.startTask({ ownerId: OWNER_A, name: 'Task A', module: 'desktop-hands', source: 'api', cancellable: true });
  const taskB = supervisor.startTask({ ownerId: OWNER_B, name: 'Task B', module: 'desktop-hands', source: 'api', cancellable: true });
  engine.monitorTask({ taskId: taskA.id, ownerId: OWNER_A, yieldOnTakeover: true });
  engine.monitorTask({ taskId: taskB.id, ownerId: OWNER_B, yieldOnTakeover: true });

  const seenA: string[] = [];
  const seenB: string[] = [];
  engine.onEventForOwner(OWNER_A, (ev) => seenA.push(ev.ownerId));
  engine.onEventForOwner(OWNER_B, (ev) => seenB.push(ev.ownerId));

  engine.emitNormalized({ source: 'windows_uia', type: 'window_focused', ownerId: OWNER_A, target: 'Alpha Secret Window' });
  engine.emitNormalized({ source: 'windows_uia', type: 'window_focused', ownerId: OWNER_B, target: 'Beta Public Window' });

  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 1);
  assert.equal(engine.getStatus(OWNER_A).activeWindow, 'Alpha Secret Window');
  assert.equal(engine.getStatus(OWNER_B).activeWindow, 'Beta Public Window');
  assert.equal(engine.getStatus('fb:empty-user').activeWindow, undefined);
  assert.equal(engine.getRecentEvents(10, 'fb:empty-user').length, 0);

  // Synthetic window for A must NOT suppress human takeover for B
  engine.markSyntheticInput(1000, OWNER_A);
  assert.equal(engine.isSyntheticInputActive(OWNER_A), true);
  assert.equal(engine.isSyntheticInputActive(OWNER_B), false);

  engine.emitNormalized({ source: 'bridge_input', type: 'user_input_detected', ownerId: OWNER_B, target: 'mouse_move' });
  assert.equal(engine.getStatus(OWNER_B).userTakeoverPaused, true);
  assert.equal(engine.getStatus(OWNER_B).pausedTaskId, taskB.id);
  assert.equal(engine.getStatus(OWNER_A).userTakeoverPaused, false);

  // Owner A clearing takeover cannot clear Owner B's paused state
  engine.clearTakeoverState(taskB.id, OWNER_A);
  assert.equal(engine.getStatus(OWNER_B).userTakeoverPaused, true);
  engine.clearTakeoverState(taskB.id, OWNER_B);
  assert.equal(engine.getStatus(OWNER_B).userTakeoverPaused, false);
});

test('9. AI telemetry, circuit breakers, BYOK status, intelligence snapshot, and fast-path telemetry isolate owners', () => {
  resetProviderCircuitBreakers(OWNER_A);
  resetProviderCircuitBreakers(OWNER_B);
  resetSessionTelemetry(OWNER_A);
  resetSessionTelemetry(OWNER_B);
  resetSkillFastPathMetrics(OWNER_A);
  resetSkillFastPathMetrics(OWNER_B);

  // Owner A auth failure trips Owner A's breaker ONLY
  recordCircuitFailure('groq', 'auth', 'Invalid key sk-secret-alpha', { ownerId: OWNER_A });
  recordAiCallFailure(
    new AiProviderError({ provider: 'groq', model: 'llama-3.3-70b', httpStatus: 401, kind: 'auth', retryable: false, message: 'Bad key for A' }),
    OWNER_A
  );
  recordAiCallSuccess(
    {
      provider: 'gemini',
      requestedModel: 'gemini-2.5-flash',
      returnedModel: 'gemini-2.5-flash',
      text: 'ok',
      toolCalls: [],
      warnings: [],
      latencyMs: 120,
      usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 0, totalTokens: 30, usageSource: 'actual' },
    },
    50,
    OWNER_B
  );

  assert.equal(getProviderCircuitState('groq', Date.now(), OWNER_A).state, 'open');
  assert.equal(getProviderCircuitState('groq', Date.now(), OWNER_B).state, 'closed');
  assert.equal(getCircuitBreakerSnapshot(Date.now(), OWNER_B).find((b) => b.provider === 'groq')?.state, 'closed');

  const candidates = [
    { provider: 'groq' as const, apiKey: 'k1', model: 'llama-3.3-70b-versatile' },
    { provider: 'gemini' as const, apiKey: 'k2', model: 'gemini-2.5-flash' },
  ];
  assert.equal(selectRankedCandidates(candidates, 'conversation', { ownerId: OWNER_A })[0].provider, 'gemini');
  assert.equal(selectRankedCandidates(candidates, 'conversation', { ownerId: OWNER_B })[0].provider, 'groq');

  // Telemetry summaries & reset are isolated
  assert.equal(getTelemetrySummary(OWNER_A).session.failedRequests, 1);
  assert.equal(getTelemetrySummary(OWNER_B).session.totalRequests, 1);
  assert.equal(getTelemetrySummary(OWNER_B).session.failedRequests, 0);
  resetSessionTelemetry(OWNER_A);
  assert.equal(getTelemetrySummary(OWNER_A).session.totalRequests, 0);
  assert.equal(getTelemetrySummary(OWNER_B).session.totalRequests, 1);

  // BYOK public provider status does not leak Owner A's error to Owner B or unauthenticated callers
  const pubB = getPublicProvidersStatus(makeFakeReq(OWNER_B));
  const pubAnon = getPublicProvidersStatus(makeFakeReq());
  assert.equal(pubB.providers.find((p) => p.slot === 'groq')?.lastError, undefined);
  assert.equal(pubAnon.providers.find((p) => p.slot === 'groq')?.lastError, undefined);
  const pubA = getPublicProvidersStatus(makeFakeReq(OWNER_A));
  assert.ok(pubA.providers.find((p) => p.slot === 'groq')?.lastError?.includes('Bad key for A'));

  // Intelligence snapshot scopes telemetry & breakers
  const intelA = getIntelligenceStatusSnapshot(OWNER_A, { isPlatformOwner: false });
  const intelB = getIntelligenceStatusSnapshot(OWNER_B, { isPlatformOwner: false });
  assert.equal(intelA.circuitBreakers.find((b) => b.provider === 'groq')?.state, 'open');
  assert.equal(intelB.circuitBreakers.find((b) => b.provider === 'groq')?.state, 'closed');
  assert.equal(intelB.routing.sessionRequests, 1);

  // Fast-path telemetry isolation
  recordFastPathDispatchMetrics({ status: 'completed', aiCallsSaved: 1, dispatchMs: 12 }, OWNER_A);
  routeIntent('unmatched test goal alpha', undefined, { ownerId: OWNER_A });
  assert.equal(getSkillFastPathMetrics(OWNER_A).fastPathSuccesses, 1);
  assert.equal(getSkillFastPathMetrics(OWNER_A).aiCallsSaved, 1);
  assert.equal(getSkillFastPathMetrics(OWNER_A).matchAttempts, 1);
  assert.equal(getSkillFastPathMetrics(OWNER_B).fastPathSuccesses, 0);
  assert.equal(getSkillFastPathMetrics(OWNER_B).matchAttempts, 0);
});

test('10. Control-router skills.list and skills.history enforce ownerId', async () => {
  const tmpDir = makeTempDir('ctrl');
  try {
    await __configureHandsRegistryForTests({ dataDir: tmpDir });
    const sA = makeSkill('Control Alpha', OWNER_A);
    upsertSkillSync(sA, false, OWNER_A);
    recordExecutionHistorySync(
      makeHistoryEntry({ skillId: sA.id, skillName: sA.name, goal: 'Run A', planSource: 'skill', status: 'completed' }),
      OWNER_A
    );

    const reg = new CapabilityRegistry();
    const sup = new TaskSupervisor();
    sup.init(null);
    registerDefaultCapabilities(reg, sup);

    const listDef = reg.get('skills.list')!;
    const histDef = reg.get('skills.history')!;
    assert.equal(listDef.requiresOwner, true);
    assert.equal(histDef.requiresOwner, true);

    const noOwnerRes = await listDef.handler({}, { ownerId: '', taskId: 't0', source: 'api', signal: new AbortController().signal });
    assert.equal(noOwnerRes.ok, false);

    const ownerARes = await listDef.handler({}, { ownerId: OWNER_A, taskId: 't1', source: 'api', signal: new AbortController().signal });
    const ownerBRes = await listDef.handler({}, { ownerId: OWNER_B, taskId: 't2', source: 'api', signal: new AbortController().signal });
    assert.equal((ownerARes.data as { skills: unknown[] }).skills.length, 1);
    assert.equal((ownerBRes.data as { skills: unknown[] }).skills.length, 0);

    const histARes = await histDef.handler({}, { ownerId: OWNER_A, taskId: 't3', source: 'api', signal: new AbortController().signal });
    const histBRes = await histDef.handler({}, { ownerId: OWNER_B, taskId: 't4', source: 'api', signal: new AbortController().signal });
    assert.equal((histARes.data as { history: unknown[] }).history.length, 1);
    assert.equal((histBRes.data as { history: unknown[] }).history.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function run() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  console.log(`\nStage M2 isolation tests: ${passed}/${tests.length} passed`);
}

void run();
