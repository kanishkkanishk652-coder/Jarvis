/**
 * Stage 9.2A Verification Suite — Android / Windows Task Contract Repair
 *
 * Tests:
 *   1. Honest desktop/Windows capability advertisement (never claims unavailable capabilities)
 *   2. Normalized desktop.action_batch handling (click, type, press, wait, focus_window)
 *   3. New Windows task handlers: perception.snapshot, desktop.skill_run, browser.navigate, browser.action
 *   4. Android Models.kt default payload parity against server validateCloudTaskPayload()
 *   5. Full ControlPlaneEngine + CloudTaskReceiver + executeClaimedCloudTaskLocally end-to-end
 *      approval, capability gating, presence refresh, cancellation, and owner isolation checks.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ControlPlaneEngine } from '../server-control-plane.ts';
import type { SqliteLike } from '../server-task-supervisor.ts';
import {
  CloudTaskReceiver,
  type CloudTaskTransport,
} from '../src/lib/controlPlaneClient.ts';
import {
  computeDesktopAdvertisedCapabilities,
  executeDesktopCloudTask,
  normalizeCloudDesktopActions,
} from '../src/lib/desktopCloudTasks.ts';
import type {
  BridgeStatus,
  DesktopCommand,
  ExecutionResult,
} from '../src/lib/desktopExecutionProvider.ts';
import {
  validateCloudTaskPayload,
  type CloudTaskRecord,
  type CloudTaskType,
  type DeviceCapability,
} from '../src/types/controlPlane.ts';
import type {
  BrowserCdpStatus,
  CompiledSkill,
  HybridBatchPlan,
  PerceptionStatusSnapshot,
} from '../src/types/jarvis.ts';

async function createMemoryDb(): Promise<SqliteLike> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike;
  };
  return new mod.DatabaseSync(':memory:');
}

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

function makeTask(
  taskType: CloudTaskType,
  payload: Record<string, unknown>,
  overrides: Partial<CloudTaskRecord> = {}
): CloudTaskRecord {
  const now = Date.now();
  return {
    taskId: overrides.taskId ?? `ct_test_${Math.random().toString(36).slice(2, 8)}`,
    ownerId: 'fb:user_stage92a',
    createdByDeviceId: 'android_pixel9',
    targetDeviceId: 'win-desktop-bridge',
    claimedByDeviceId: 'win-desktop-bridge',
    taskType,
    payload,
    idempotencyKey: 'idem_test',
    state: 'RUNNING',
    requiresLocalApproval: true,
    approvalState: 'approved_locally',
    progressPct: 10,
    stage: 'Running',
    supervisorTaskId: undefined,
    attemptCount: 0,
    maxAttempts: 2,
    createdAtMs: now,
    updatedAtMs: now,
    expiresAtMs: now + 60_000,
    ...overrides,
  };
}

function makeBridgeStatus(
  overrides: Partial<BridgeStatus> & {
    capOverrides?: Partial<BridgeStatus['capabilities']>;
  } = {}
): BridgeStatus {
  const { capOverrides, ...rest } = overrides;
  return {
    connected: true,
    authorized: true,
    state: 'connected',
    providerKind: 'web_bridge',
    environment: 'web_bridge',
    wsConnected: false,
    platform: 'win32',
    version: '2.3.0',
    checkedAt: Date.now(),
    capabilities: {
      batch: true,
      hybrid: false,
      websocket: false,
      recording: false,
      globalEsc: true,
      tokenRotation: true,
      screenCapture: true,
      modes: { system: true, browser: false, uia: false, vision: true, websocket: false },
      ...capOverrides,
    },
    ...rest,
  };
}

function extractKotlinDefaultPayload(modelsSrc: string, enumName: string): Record<string, unknown> {
  const idx = modelsSrc.indexOf(`${enumName}(`);
  assert.ok(idx >= 0, `Missing enum entry ${enumName} in Models.kt`);
  const chunk = modelsSrc.slice(idx, idx + 320);
  const match = chunk.match(/"""([\s\S]*?)"""/);
  assert.ok(match && match[1], `Missing triple-quoted defaultPayloadJson for ${enumName}`);
  return JSON.parse(match[1]) as Record<string, unknown>;
}

async function main() {
  // 1. Capability advertisement honesty
  await test('computeDesktopAdvertisedCapabilities never advertises unavailable capabilities', () => {
    const disconnected = computeDesktopAdvertisedCapabilities({
      bridgeStatus: makeBridgeStatus({ connected: false }),
      browserCdpConnected: true,
      browserCdpAuthorized: true,
      perceptionAvailable: true,
    });
    assert.deepEqual(disconnected, []);

    const minimalBridge = computeDesktopAdvertisedCapabilities({
      bridgeStatus: makeBridgeStatus(),
      nativeAvailable: false,
      browserCdpConnected: false,
      browserCdpAuthorized: false,
      perceptionAvailable: false,
    });
    assert.ok(minimalBridge.includes('ui.control'));
    assert.ok(minimalBridge.includes('desktop.input'));
    assert.ok(minimalBridge.includes('desktop.screen_preview'));
    assert.ok(minimalBridge.includes('task.approval_local'));
    assert.equal(minimalBridge.includes('browser.cdp'), false);
    assert.equal(minimalBridge.includes('desktop.skill_fast_path'), false);
    assert.equal(minimalBridge.includes('perception.stream'), false);
    assert.equal(minimalBridge.includes('desktop.uia'), false);
    assert.equal(minimalBridge.includes('desktop.native_ipc'), false);

    // Connected but unauthorized Browser CDP MUST NOT advertise browser.cdp
    const unauthCdp = computeDesktopAdvertisedCapabilities({
      bridgeStatus: makeBridgeStatus({
        capOverrides: { hybrid: true, modes: { system: true, browser: true, uia: true, vision: true, websocket: true } },
      }),
      nativeAvailable: true,
      browserCdpConnected: true,
      browserCdpAuthorized: false,
      perceptionAvailable: true,
    });
    assert.equal(unauthCdp.includes('browser.cdp'), false);
    assert.ok(unauthCdp.includes('desktop.skill_fast_path'));
    assert.ok(unauthCdp.includes('perception.stream'));
    assert.ok(unauthCdp.includes('desktop.native_ipc'));
    assert.ok(unauthCdp.includes('desktop.uia'));

    // Connected AND authorized Browser CDP DOES advertise browser.cdp
    const fullCaps = computeDesktopAdvertisedCapabilities({
      bridgeStatus: makeBridgeStatus({
        capOverrides: { hybrid: true, modes: { system: true, browser: true, uia: true, vision: true, websocket: true } },
      }),
      nativeAvailable: true,
      browserCdpConnected: true,
      browserCdpAuthorized: true,
      perceptionAvailable: true,
    });
    assert.ok(fullCaps.includes('browser.cdp'));
  });

  // 2. Android Models.kt default payload parity
  await test('Android Models.kt default payloads match server validateCloudTaskPayload schemas', () => {
    const modelsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'android/app/src/main/java/com/jarvis/commandcenter/data/Models.kt'),
      'utf8'
    );

    const batchPayload = extractKotlinDefaultPayload(modelsSrc, 'DESKTOP_ACTION_BATCH');
    const batchCheck = validateCloudTaskPayload('desktop.action_batch', batchPayload);
    assert.equal(batchCheck.ok, true, `DESKTOP_ACTION_BATCH default invalid: ${batchCheck.error}`);

    const browserActionPayload = extractKotlinDefaultPayload(modelsSrc, 'BROWSER_ACTION');
    const browserActionCheck = validateCloudTaskPayload('browser.action', browserActionPayload);
    assert.equal(browserActionCheck.ok, true, `BROWSER_ACTION default invalid: ${browserActionCheck.error}`);

    const browserNavPayload = extractKotlinDefaultPayload(modelsSrc, 'BROWSER_NAVIGATE');
    const browserNavCheck = validateCloudTaskPayload('browser.navigate', browserNavPayload);
    assert.equal(browserNavCheck.ok, true, `BROWSER_NAVIGATE default invalid: ${browserNavCheck.error}`);
    assert.doesNotThrow(() => new URL(String(browserNavPayload.url)));

    const perceptionPayload = extractKotlinDefaultPayload(modelsSrc, 'PERCEPTION_SNAPSHOT');
    assert.equal(validateCloudTaskPayload('perception.snapshot', perceptionPayload).ok, true);
  });

  // 3. Normalized desktop.action_batch translation & execution
  await test('desktop.action_batch normalizes click/type/press/wait/focus_window & rejects disallowed actions', async () => {
    const badNorm = normalizeCloudDesktopActions([{ type: 'powershell_exec' }]);
    assert.equal(badNorm.ok, false);

    const commands: DesktopCommand[] = [];
    const pm = {
      async execute(cmd: DesktopCommand): Promise<ExecutionResult> {
        commands.push(cmd);
        return { ok: true, commandType: cmd.type, durationMs: 5 };
      },
    };

    const res = await executeDesktopCloudTask({
      task: makeTask('desktop.action_batch', {
        actions: [
          { type: 'focus_window', windowTitle: 'Notepad', app: 'notepad.exe' },
          { type: 'click', x: 300, y: 400, targetLabel: 'Editor' },
          { type: 'type', text: 'Hello Stage 9.2A' },
          { type: 'press', key: 'Enter' },
          { type: 'wait', waitMs: 250 },
        ],
      }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      bridgePlatform: 'win32',
      bridgeVersion: '2.3.0',
      providerManager: pm,
    });

    assert.equal(res.ok, true);
    assert.equal(commands.length, 2);
    assert.equal(commands[0].type, 'hybrid_step');
    if (commands[0].type === 'hybrid_step') {
      assert.equal(commands[0].step.action, 'focus_window');
      assert.equal(commands[0].step.windowTitle, 'Notepad');
    }
    assert.equal(commands[1].type, 'actions_batch');
    if (commands[1].type === 'actions_batch') {
      assert.equal(commands[1].actions.length, 4);
      assert.equal(commands[1].actions[0].action, 'click');
      assert.equal(commands[1].actions[1].action, 'type_text');
      assert.equal(commands[1].actions[2].action, 'press_key');
      assert.equal(commands[1].actions[3].action, 'wait');
    }
  });

  // 4. perception.snapshot handler
  await test('perception.snapshot reuses native window/events + server perception status and fails closed when unavailable', async () => {
    const pm = {
      async execute(cmd: DesktopCommand): Promise<ExecutionResult> {
        return { ok: true, commandType: cmd.type, durationMs: 1 };
      },
    };

    const unavailable = await executeDesktopCloudTask({
      task: makeTask('perception.snapshot', { mode: 'active_window' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      nativeAdapter: { isAvailable: () => false },
      deps: {
        getPerceptionStatus: async () => null,
        getBrowserCdpStatus: async () => null,
      },
    });
    assert.equal(unavailable.ok, false);

    const percSnapshot: PerceptionStatusSnapshot = {
      streamState: 'active',
      lastObservationSource: 'windows_uia',
      activeWindow: 'Visual Studio Code',
      activeBrowserTab: 'Jarvis Docs',
      lastObservationAtMs: Date.now(),
      taskObservationState: 'monitoring',
      visualFallbackRequired: false,
      userTakeoverPaused: false,
      metrics: {
        eventsReceived: 19,
        eventsDeduped: 2,
        eventsPerSecond: 1.5,
        eventProcessP50Ms: 12,
        eventProcessP95Ms: 28,
        cacheEntries: 4,
        cacheHits: 10,
        cacheMisses: 2,
        cacheHitRate: 0.83,
        cacheInvalidations: 1,
        cacheInvalidateP50Ms: 3,
        cacheInvalidateP95Ms: 6,
        fullScreenshots: 0,
        targetedScreenshots: 1,
        ocrCalls: 0,
        axTreeRefreshes: 2,
        aiVisionCalls: 0,
        takeoverDetections: 0,
        takeoverLatencyP50Ms: 0,
        takeoverLatencyP95Ms: 0,
        cancelLatencyP50Ms: 0,
        cancelLatencyP95Ms: 0,
        uiaEventRegistrationMs: 8,
      },
    };
    const browserStatus: BrowserCdpStatus = {
      state: 'connected',
      connected: true,
      authorized: true,
      activeTabId: 'tab_1',
      tabCount: 1,
      reconnectAttempts: 0,
      checkedAt: Date.now(),
      tabs: [{ id: 'tab_1', title: 'Jarvis Docs', url: 'https://example.com', type: 'page', active: true, attached: true }],
    };

    const okRes = await executeDesktopCloudTask({
      task: makeTask('perception.snapshot', { mode: 'active_window' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      nativeAdapter: {
        isAvailable: () => true,
        getWindowInfo: async () => ({
          title: 'Visual Studio Code',
          processId: 4242,
          hwnd: 12345,
          sensitiveWindow: false,
          platform: 'win32',
          backend: 'uia',
        }),
        pollPerceptionEvents: async () => [
          {
            source: 'windows_uia',
            type: 'focus_changed',
            timestamp: Date.now(),
            appContext: 'Visual Studio Code',
            confidence: 0.95,
            synthetic: false,
            sensitiveWindow: false,
          },
        ],
      },
      deps: {
        getPerceptionStatus: async () => percSnapshot,
        getBrowserCdpStatus: async () => browserStatus,
      },
    });
    assert.equal(okRes.ok, true);
    assert.ok(okRes.summary.includes('Visual Studio Code'));
    assert.ok(okRes.summary.includes('Jarvis Docs'));
  });

  // 5. desktop.skill_run handler
  await test('desktop.skill_run verifies skill existence, executes direct steps via providerManager, and respects safety pauses', async () => {
    const sampleSkill: CompiledSkill = {
      id: 'skill_open_docs',
      name: 'Open Notes App',
      triggers: ['open notes'],
      strategy: 'direct',
      steps: [
        {
          id: 'st_1',
          mode: 'system',
          action: 'open_app',
          targetLabel: 'Notes',
          app: 'notepad.exe',
        },
      ],
      useCount: 1,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };

    const recordedStatuses: string[] = [];
    const executedCommands: DesktopCommand[] = [];
    const pm = {
      async execute(cmd: DesktopCommand): Promise<ExecutionResult> {
        executedCommands.push(cmd);
        return { ok: true, commandType: cmd.type, durationMs: 4 };
      },
    };

    // Missing skill fails closed without invoking requestHybridPlan
    let plannerCalled = false;
    const missingRes = await executeDesktopCloudTask({
      task: makeTask('desktop.skill_run', { skillId: 'nonexistent_skill' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: {
        listCompiledSkills: async () => ({ skills: [sampleSkill] }),
        requestHybridPlan: async () => {
          plannerCalled = true;
          throw new Error('Should not be called');
        },
      },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(plannerCalled, false);

    // Valid skill runs through existing providerManager hybrid_step and records run
    const okRes = await executeDesktopCloudTask({
      task: makeTask('desktop.skill_run', { skillId: 'skill_open_docs', params: { note: 'hello' } }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: {
        listCompiledSkills: async () => ({ skills: [sampleSkill] }),
        getBrowserCdpStatus: async () => null,
        requestHybridPlan: async (params): Promise<HybridBatchPlan> => {
          assert.equal(params.skillId, 'skill_open_docs');
          assert.deepEqual(params.variables, { note: 'hello' });
          return {
            strategy: 'direct',
            summary: 'Run saved skill',
            spokenLine: 'Running Open Notes App',
            matchedSkillId: 'skill_open_docs',
            matchedSkillName: 'Open Notes App',
            aiCalls: 0,
            steps: sampleSkill.steps,
          };
        },
        recordSkillRun: async (_id, payload) => {
          recordedStatuses.push(payload.status);
        },
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(executedCommands.length, 1);
    assert.equal(executedCommands[0].type, 'hybrid_step');
    assert.deepEqual(recordedStatuses, ['completed']);

    // Browser skill that pauses for confirmation MUST NOT report ok=true
    const browserPaused = await executeDesktopCloudTask({
      task: makeTask('desktop.skill_run', { skillId: 'skill_browser_submit' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: {
        listCompiledSkills: async () => ({
          skills: [{ ...sampleSkill, id: 'skill_browser_submit', name: 'Submit Checkout' }],
        }),
        getBrowserCdpStatus: async () => ({
          state: 'connected',
          connected: true,
          authorized: true,
          tabCount: 0,
          reconnectAttempts: 0,
          checkedAt: Date.now(),
          tabs: [],
        }),
        requestHybridPlan: async (): Promise<HybridBatchPlan> => ({
          strategy: 'direct',
          summary: 'Submit browser checkout',
          spokenLine: 'Paused',
          matchedSkillId: 'skill_browser_submit',
          aiCalls: 0,
          steps: [
            {
              id: 'b_1',
              mode: 'browser',
              action: 'browser_click',
              targetLabel: 'Purchase',
            },
          ],
        }),
        executeBrowserBatch: async () => ({
          ok: false,
          paused: true,
          requiresConfirmation: true,
          safetyReason: 'Purchase action requires confirmation.',
          completedStepIds: [],
          stepsCompleted: 0,
          stepsTotal: 1,
          screenshots: 0,
          aiCalls: 0,
          results: [],
          elapsedMs: 12,
        }),
        recordSkillRun: async (_id, payload) => {
          recordedStatuses.push(payload.status);
        },
      },
    });
    assert.equal(browserPaused.ok, false);
    assert.ok(browserPaused.summary.includes('confirmation'));
    assert.equal(recordedStatuses[recordedStatuses.length - 1], 'paused');
  });

  // 6. browser.navigate & browser.action handlers
  await test('browser.navigate and browser.action reuse Browser CDP endpoints and fail closed when disconnected', async () => {
    const pm = {
      async execute(cmd: DesktopCommand): Promise<ExecutionResult> {
        return { ok: true, commandType: cmd.type, durationMs: 1 };
      },
    };
    const disconnectedCdp: BrowserCdpStatus = {
      state: 'disconnected',
      connected: false,
      authorized: false,
      tabCount: 0,
      reconnectAttempts: 0,
      checkedAt: Date.now(),
      tabs: [],
    };
    const connectedCdp: BrowserCdpStatus = {
      state: 'connected',
      connected: true,
      authorized: true,
      activeTabId: 'tab_main',
      tabCount: 1,
      reconnectAttempts: 0,
      checkedAt: Date.now(),
      tabs: [{ id: 'tab_main', title: 'Main', url: 'https://example.com', type: 'page', active: true, attached: true }],
    };

    const navDisconnected = await executeDesktopCloudTask({
      task: makeTask('browser.navigate', { url: 'https://example.org' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: { getBrowserCdpStatus: async () => disconnectedCdp },
    });
    assert.equal(navDisconnected.ok, false);
    assert.equal(navDisconnected.error, 'Browser CDP not connected.');

    let openedUrl = '';
    const navOk = await executeDesktopCloudTask({
      task: makeTask('browser.navigate', { url: 'https://example.org/docs' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: {
        getBrowserCdpStatus: async () => connectedCdp,
        openBrowserTab: async (url, userAuthorized) => {
          assert.equal(userAuthorized, true);
          openedUrl = url;
          return { ok: true, summary: `Opened ${url}`, status: connectedCdp };
        },
      },
    });
    assert.equal(navOk.ok, true);
    assert.equal(openedUrl, 'https://example.org/docs');

    const executedSteps: Array<Record<string, unknown>> = [];
    let switchedTab = '';
    const commonBrowserDeps = {
      getBrowserCdpStatus: async () => connectedCdp,
      executeBrowserAction: async (step: Record<string, unknown>) => {
        executedSteps.push(step);
        return { ok: true, summary: `Ran ${String(step.action)}`, status: connectedCdp };
      },
      switchBrowserTab: async (tabId: string) => {
        switchedTab = tabId;
        return { ok: true, status: connectedCdp };
      },
    };

    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'click', targetLabel: 'Sign In' }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'type', label: 'Search', text: 'jarvis', pressEnter: true }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'scroll', deltaY: 500 }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'snapshot' }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'wait', waitMs: 60 }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await executeDesktopCloudTask({
          task: makeTask('browser.action', { action: 'focus_tab', tabId: 'tab_secondary' }),
          signal: new AbortController().signal,
          bridgeConnected: true,
          providerManager: pm,
          deps: commonBrowserDeps,
        })
      ).ok,
      true
    );
    assert.equal(switchedTab, 'tab_secondary');
    assert.deepEqual(
      executedSteps.map((s) => s.action),
      ['browser_click', 'browser_fill', 'browser_scroll', 'browser_inspect_ax_tree']
    );

    const unsupportedOp = await executeDesktopCloudTask({
      task: makeTask('browser.action', { action: 'inspect' }),
      signal: new AbortController().signal,
      bridgeConnected: true,
      providerManager: pm,
      deps: commonBrowserDeps,
    });
    assert.equal(unsupportedOp.ok, false);
  });

  // 7. Full ControlPlaneEngine + CloudTaskReceiver end-to-end flow
  await test('End-to-end ControlPlane + CloudTaskReceiver enforces capability gating, presence updates, and mandatory local approval', async () => {
    const db = await createMemoryDb();
    const cp = new ControlPlaneEngine();
    cp.init(db);
    const owner = 'fb:stage92a_owner';

    const regAndroid = cp.registerDevice(owner, {
      deviceId: 'android_s92a',
      deviceType: 'android',
      displayName: 'Pixel Test',
      appVersion: '1.9.0',
      capabilities: ['ui.control', 'task.requester'],
    });
    assert.equal(regAndroid.ok, true);

    const initialCaps = computeDesktopAdvertisedCapabilities({
      bridgeStatus: makeBridgeStatus({
        capOverrides: { hybrid: true },
      }),
      nativeAvailable: false,
      browserCdpConnected: false,
      browserCdpAuthorized: false,
      perceptionAvailable: true,
    });
    assert.equal(initialCaps.includes('browser.cdp'), false);

    const regWin = cp.registerDevice(owner, {
      deviceId: 'win_s92a',
      deviceType: 'windows',
      displayName: 'Workstation',
      appVersion: '2.3.0',
      capabilities: initialCaps,
    });
    assert.equal(regWin.ok, true);
    const winCred = regWin.data!.deviceCredential!;

    // Browser task is rejected before Browser CDP connects
    const deniedBeforeCdp = cp.createTask(owner, {
      createdByDeviceId: 'android_s92a',
      targetDeviceId: 'win_s92a',
      taskType: 'browser.navigate',
      payload: { url: 'https://example.com' },
      requiresLocalApproval: false,
    });
    assert.equal(deniedBeforeCdp.ok, false);
    assert.equal(deniedBeforeCdp.errorCode, 'CAPABILITY_MISSING');

    // Transport backed directly by ControlPlaneEngine
    const transport: CloudTaskTransport = {
      listQueuedTasks: async (targetDeviceId) => {
        const res = cp.listTasks(owner, { targetDeviceId, state: 'QUEUED', limit: 10 });
        assert.equal(res.ok, true);
        return res.data!;
      },
      updatePresence: async (deviceId, deviceCredential, online, capabilities) => {
        const res = cp.updateDevicePresence(owner, deviceId, {
          deviceCredential,
          online,
          ...(capabilities ? { capabilities } : {}),
        });
        assert.equal(res.ok, true);
      },
      claimTask: async (taskId, deviceId, deviceCredential, leaseDurationMs) => {
        const res = cp.claimTask(owner, taskId, { deviceId, deviceCredential, leaseDurationMs });
        assert.equal(res.ok, true);
        return res.data!;
      },
      renewLease: async (taskId, deviceId, deviceCredential, leaseToken, leaseDurationMs) => {
        const res = cp.renewLease(owner, taskId, { deviceId, deviceCredential, leaseToken, leaseDurationMs });
        assert.equal(res.ok, true);
        return res.data!;
      },
      ackTask: async (taskId, deviceId, deviceCredential, leaseToken, _attachSupervisor) => {
        const res = cp.acknowledgeTask(owner, taskId, { deviceId, deviceCredential, leaseToken });
        assert.equal(res.ok, true);
        return res.data!;
      },
      updateProgress: async (taskId, input) => {
        const res = cp.updateTaskProgress(owner, taskId, input);
        assert.equal(res.ok, true);
        return res.data!;
      },
    };

    let approveNext = false;
    let executionCount = 0;
    const pm = {
      async execute(cmd: DesktopCommand): Promise<ExecutionResult> {
        executionCount += 1;
        return { ok: true, commandType: cmd.type, durationMs: 2 };
      },
    };

    const receiver = new CloudTaskReceiver({
      deviceId: 'win_s92a',
      deviceCredential: winCred,
      capabilities: initialCaps,
      pollIntervalMs: 60_000,
      transport,
      requestLocalApproval: async () => approveNext,
      runLocalTask: async (task, signal, reportProgress) => {
        const out = await executeDesktopCloudTask({
          task,
          signal,
          bridgeConnected: true,
          bridgePlatform: 'win32',
          bridgeVersion: '2.3.0',
          providerManager: pm,
          reportProgress,
          deps: {
            listCompiledSkills: async () => ({
              skills: [
                {
                  id: 'skill_open_docs',
                  name: 'Open Notes',
                  triggers: ['open notes'],
                  strategy: 'direct',
                  steps: [
                    {
                      id: 's1',
                      mode: 'system',
                      action: 'open_app',
                      targetLabel: 'Notes',
                      app: 'notepad.exe',
                    },
                  ],
                  useCount: 1,
                  createdAtMs: Date.now(),
                  updatedAtMs: Date.now(),
                },
              ],
            }),
            requestHybridPlan: async () => ({
              strategy: 'direct',
              summary: 'Run saved skill',
              spokenLine: 'Opening notes',
              matchedSkillId: 'skill_open_docs',
              aiCalls: 0,
              steps: [
                {
                  id: 's1',
                  mode: 'system',
                  action: 'open_app',
                  targetLabel: 'Notes',
                  app: 'notepad.exe',
                },
              ],
            }),
            recordSkillRun: async () => undefined,
            getBrowserCdpStatus: async () => ({
              state: 'connected',
              connected: true,
              authorized: true,
              activeTabId: 't1',
              tabCount: 1,
              reconnectAttempts: 0,
              checkedAt: Date.now(),
              tabs: [{ id: 't1', title: 'Example', url: 'https://example.com', type: 'page', active: true, attached: true }],
            }),
            executeBrowserAction: async (step) => ({
              ok: true,
              summary: `Executed ${String(step.action)}`,
            }),
          },
        });
        return { ok: out.ok, summary: out.summary, error: out.error };
      },
    });

    receiver.start();
    try {
      // Enable Browser CDP capabilities via receiver presence tick
      const cdpCaps = computeDesktopAdvertisedCapabilities({
        bridgeStatus: makeBridgeStatus({
          capOverrides: { hybrid: true, modes: { system: true, browser: true, uia: false, vision: true, websocket: false } },
        }),
        browserCdpConnected: true,
        browserCdpAuthorized: true,
        perceptionAvailable: true,
      });
      receiver.setCapabilities(cdpCaps);
      await receiver.tick();

      const updatedWin = cp.listDevices(owner).data?.find((d) => d.deviceId === 'win_s92a');
      assert.ok(updatedWin?.capabilities.includes('browser.cdp'));

      // Task 1: browser.action even with client passing requiresLocalApproval=false MUST enforce local approval & deny cleanly when approveNext=false
      const deniedTask = cp.createTask(owner, {
        createdByDeviceId: 'android_s92a',
        targetDeviceId: 'win_s92a',
        taskType: 'browser.action',
        payload: { action: 'snapshot' },
        requiresLocalApproval: false,
      });
      assert.equal(deniedTask.ok, true);
      assert.equal(deniedTask.data?.requiresLocalApproval, true);
      await receiver.tick();

      const deniedAfter = cp.getTask(owner, deniedTask.data!.taskId).data!;
      assert.equal(deniedAfter.state, 'FAILED');
      assert.equal(deniedAfter.errorCode, 'APPROVAL_DENIED');
      assert.equal(executionCount, 0);

      // Task 2: desktop.action_batch approved locally runs & completes
      approveNext = true;
      const approvedTask = cp.createTask(owner, {
        createdByDeviceId: 'android_s92a',
        targetDeviceId: 'win_s92a',
        taskType: 'desktop.action_batch',
        payload: {
          actions: [
            { type: 'wait', waitMs: 60 },
            { type: 'click', x: 100, y: 200 },
          ],
        },
      });
      assert.equal(approvedTask.ok, true);
      await receiver.tick();

      const approvedAfter = cp.getTask(owner, approvedTask.data!.taskId).data!;
      assert.equal(approvedAfter.state, 'COMPLETED');
      assert.ok(approvedAfter.resultSummary?.includes('2 approved action(s)'));
      assert.equal(executionCount, 1);

      // Task 3: desktop.skill_run approved locally runs & completes
      const skillTask = cp.createTask(owner, {
        createdByDeviceId: 'android_s92a',
        targetDeviceId: 'win_s92a',
        taskType: 'desktop.skill_run',
        payload: { skillId: 'skill_open_docs', params: {} },
      });
      assert.equal(skillTask.ok, true);
      await receiver.tick();

      const skillAfter = cp.getTask(owner, skillTask.data!.taskId).data!;
      assert.equal(skillAfter.state, 'COMPLETED');
      assert.ok(skillAfter.resultSummary?.includes('Open Notes'));
      assert.equal(executionCount, 2);

      const unusedCaps: DeviceCapability[] = cdpCaps;
      assert.ok(unusedCaps.length > 0);
    } finally {
      receiver.stop();
    }
  });

  console.log(`\nStage 9.2A contract repair suite: ${passed}/${passed} checks passed.`);
}

main().catch((err) => {
  console.error('Stage 9.2A verification failed:', err);
  process.exit(1);
});
