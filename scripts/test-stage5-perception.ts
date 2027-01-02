/**
 * Stage 5: Event-Driven Perception & Continuous Desktop Observation Test Suite
 *
 * Covers all 18 required Stage 5 test areas plus repeated p50/p95 benchmarks.
 * NOTE: Runs in headless Linux with mocked Browser CDP & synthetic UIA events.
 * Live Windows 10/11 COM/UIA and live Chrome validation are NOT executed here.
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  UnifiedPerceptionEngine,
  redactPerceptionText,
  isSensitiveContext,
} from '../server-perception-engine.ts';
import {
  BrowserConnectionManager,
  type CdpDiscoveryClient,
  type CdpTargetDescriptor,
  type CdpTransport,
  type CdpVersionInfo,
} from '../server-browser-cdp.ts';
import { TaskSupervisor } from '../server-task-supervisor.ts';
import {
  compileSkillMetadata,
  deleteSkillSync,
  ensureHandsRegistryReady,
  getHandsSqliteDb,
  listSkillsSync,
  routeIntent,
  upsertSkillSync,
} from '../server-hands-engine.ts';

function pct(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const s = [...samples].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))].toFixed(3));
}

class MockCdpTransport implements CdpTransport {
  private eventHandlers = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private closeHandlers = new Set<() => void>();
  public open = true;
  public axNodes: Array<Record<string, unknown>> = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Mock Page' } },
  ];

  async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.open) throw new Error('Transport closed');
    if (method === 'Target.attachToTarget') {
      return { sessionId: `sess-${String(params?.targetId || 't1')}` };
    }
    if (method === 'Target.getTargets') {
      return {
        targetInfos: [
          { targetId: 'tab-1', type: 'page', title: 'Docs', url: 'https://example.com/docs' },
        ],
      };
    }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: this.axNodes };
    }
    if (method === 'Page.enable' || method === 'DOM.enable' || method === 'Accessibility.enable' || method === 'Runtime.enable' || method === 'Target.setDiscoverTargets' || method === 'Target.activateTarget') {
      return {};
    }
    if (method === 'Page.navigate') {
      return { frameId: 'f1' };
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ title: 'Docs', url: 'https://example.com/docs' }] };
    }
    return {};
  }

  emitEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    for (const h of this.eventHandlers) h(method, params, sessionId);
  }

  onEvent(handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  isOpen(): boolean {
    return this.open;
  }

  async close(): Promise<void> {
    this.open = false;
    for (const h of this.closeHandlers) h();
  }
}

async function runTests() {
  const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
  const check = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (err) {
      results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  };

  await ensureHandsRegistryReady();
  const supervisor = new TaskSupervisor();
  supervisor.init(getHandsSqliteDb());

  // 1. Event normalization
  await check('1. Unified event normalization assigns id, category, timestamp, confidence', () => {
    const engine = new UnifiedPerceptionEngine();
    const ev = engine.emitNormalized({
      source: 'windows_uia',
      type: 'window_focused',
      ownerId: 'owner-a',
      windowOrTabId: 'win-1',
      target: 'Notepad - Untitled',
      appContext: 'notepad',
    });
    assert.ok(ev);
    assert.ok(ev.id.startsWith('per-'));
    assert.equal(ev.category, 'window');
    assert.equal(ev.source, 'windows_uia');
    assert.equal(ev.type, 'window_focused');
    assert.equal(ev.sensitiveWindow, false);
    assert.ok(ev.confidence >= 0.8);
  });

  // 2. Duplicate suppression
  await check('2. Duplicate events within dedup window are suppressed', () => {
    const engine = new UnifiedPerceptionEngine();
    const a = engine.emitNormalized({
      source: 'windows_uia',
      type: 'window_title_changed',
      ownerId: 'owner-a',
      windowOrTabId: 'win-1',
      target: 'Code - server.ts',
    });
    const b = engine.emitNormalized({
      source: 'windows_uia',
      type: 'window_title_changed',
      ownerId: 'owner-a',
      windowOrTabId: 'win-1',
      target: 'Code - server.ts',
    });
    assert.ok(a);
    assert.equal(b, null);
    assert.equal(engine.getMetrics().eventsDeduped, 1);
  });

  // 3. UIA event queue behavior (Python unit tests cover native queue; verify Node ingestion burst)
  await check('3. High-frequency UIA event ingestion stays bounded at 256 events', () => {
    const engine = new UnifiedPerceptionEngine();
    for (let i = 0; i < 310; i++) {
      engine.emitNormalized({
        source: 'windows_uia',
        type: 'uia_element_changed',
        ownerId: 'owner-a',
        windowOrTabId: `win-${i}`,
        target: `Button ${i}`,
      });
    }
    const recent = engine.getRecentEvents(100, 'owner-a');
    assert.equal(recent.length, 64);
    assert.equal(engine.getMetrics().eventsReceived, 310);
  });

  // 4. Browser event normalization
  await check('4. Browser CDP perception events normalize cleanly into UnifiedPerceptionEngine', async () => {
    const transport = new MockCdpTransport();
    const discovery: CdpDiscoveryClient = {
      fetchVersion: async (): Promise<CdpVersionInfo> => ({ Browser: 'Chrome/130.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1' }),
      listTargets: async (): Promise<CdpTargetDescriptor[]> => [{ id: 'tab-1', type: 'page', title: 'Docs', url: 'https://example.com/docs' }],
      connectWebSocket: async () => transport,
    };
    const cdp = new BrowserConnectionManager(discovery);
    const engine = new UnifiedPerceptionEngine();
    engine.attachBrowserCdp(cdp, 'owner-b');
    await cdp.connect({ endpoint: 'http://127.0.0.1:9222', userAuthorized: true });
    await cdp.switchTab('tab-1');

    transport.emitEvent('Page.loadEventFired', { timestamp: 123 }, 'sess-tab-1');
    const evts = engine.getRecentEvents(10, 'owner-b');
    assert.ok(evts.some((e) => e.type === 'browser_page_loaded' && e.source === 'browser_cdp'));
    await cdp.disconnect();
  });

  // 5. Cache invalidation & owner isolation
  await check('5. PerceptionStateCache enforces targeted invalidation and owner isolation', () => {
    const engine = new UnifiedPerceptionEngine();
    engine.cache.put({ ownerId: 'u1', scope: 'window', identity: 'win-a', title: 'Notepad', source: 'windows_uia' });
    engine.cache.put({ ownerId: 'u1', scope: 'window', identity: 'win-b', title: 'Calc', source: 'windows_uia' });
    engine.cache.put({ ownerId: 'u2', scope: 'window', identity: 'win-a', title: 'Private', source: 'windows_uia' });

    assert.equal(engine.cache.get('u2', 'window', 'win-a')?.title, 'Private');
    assert.equal(engine.cache.invalidate('u1', 'window', 'win-a'), 1);
    assert.equal(engine.cache.get('u1', 'window', 'win-a'), null);
    assert.equal(engine.cache.get('u1', 'window', 'win-b')?.title, 'Calc');
    assert.equal(engine.cache.get('u2', 'window', 'win-a')?.title, 'Private');
  });

  // 6. TTL expiration
  await check('6. PerceptionStateCache expires entries after TTL', async () => {
    const engine = new UnifiedPerceptionEngine();
    engine.cache.put({ ownerId: 'u1', scope: 'window', identity: 'win-ttl', title: 'Short', source: 'windows_uia', ttlMs: 260 });
    assert.ok(engine.cache.get('u1', 'window', 'win-ttl'));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(engine.cache.get('u1', 'window', 'win-ttl'), null);
  });

  // 7. Window closure handling
  await check('7. window_closed event invalidates targeted window cache and warns monitored task', () => {
    const engine = new UnifiedPerceptionEngine();
    engine.attachSupervisor(supervisor);
    const task = supervisor.startTask({
      ownerId: 'owner-close',
      name: 'Close Test Task',
      module: 'desktop-hands',
      state: 'running',
      stage: 'Working',
      progressPct: 10,
      cancellable: true,
      idempotent: true,
      requiresExternalAck: false,
      source: 'api',
    });
    engine.cache.put({ ownerId: 'owner-close', scope: 'window', identity: 'win-np', title: 'Notepad', source: 'windows_uia' });
    const stopMon = engine.monitorTask({ taskId: task.id, ownerId: 'owner-close', expectedWindowContains: 'notepad' });
    engine.emitNormalized({ source: 'windows_uia', type: 'window_closed', ownerId: 'owner-close', windowOrTabId: 'win-np', target: 'Notepad' });
    assert.equal(engine.cache.get('owner-close', 'window', 'win-np'), null);
    const updated = supervisor.getTask(task.id, 'owner-close');
    assert.equal(updated?.paused, true);
    stopMon();
    supervisor.confirmTaskCancelled(task.id, 'owner-close', 'cleanup');
  });

  // 8. Browser disconnection handling
  await check('8. browser_target_disconnected clears tab cache and pauses browser task', () => {
    const engine = new UnifiedPerceptionEngine();
    engine.attachSupervisor(supervisor);
    const task = supervisor.startTask({
      ownerId: 'owner-disc',
      name: 'Browser Disconnect Test',
      module: 'desktop-hands',
      state: 'running',
      stage: 'Navigating',
      progressPct: 20,
      cancellable: true,
      idempotent: true,
      requiresExternalAck: false,
      source: 'api',
    });
    engine.cache.put({ ownerId: 'owner-disc', scope: 'tab', identity: 'tab-1', title: 'Docs', source: 'browser_cdp' });
    const stopMon = engine.monitorTask({ taskId: task.id, ownerId: 'owner-disc', expectedTabId: 'tab-1' });
    engine.emitNormalized({ source: 'browser_cdp', type: 'browser_target_disconnected', ownerId: 'owner-disc', windowOrTabId: 'tab-1' });
    assert.equal(engine.cache.get('owner-disc', 'tab', 'tab-1'), null);
    assert.equal(supervisor.getTask(task.id, 'owner-disc')?.paused, true);
    stopMon();
    supervisor.confirmTaskCancelled(task.id, 'owner-disc', 'cleanup');
  });

  // 9. Event-driven waiting (UnifiedPerceptionEngine + BrowserConnectionManager)
  await check('9. Event-driven waitForEvent wakes immediately on matching event', async () => {
    const engine = new UnifiedPerceptionEngine();
    const waitPromise = engine.waitForEvent({
      ownerId: 'owner-w',
      types: ['browser_page_loaded'],
      windowOrTabId: 'tab-7',
      timeoutMs: 2000,
    });
    setTimeout(() => {
      engine.emitNormalized({
        source: 'browser_cdp',
        type: 'browser_page_loaded',
        ownerId: 'owner-w',
        windowOrTabId: 'tab-7',
        target: 'https://example.com/ready',
      });
    }, 35);
    const res = await waitPromise;
    assert.equal(res.ok, true);
    assert.equal(res.event?.type, 'browser_page_loaded');
    assert.ok(res.elapsedMs < 500);
  });

  // 10. Timeout handling
  await check('10. waitForEvent times out cleanly when event never arrives', async () => {
    const engine = new UnifiedPerceptionEngine();
    const res = await engine.waitForEvent({
      ownerId: 'owner-to',
      types: ['dialog_appeared'],
      timeoutMs: 120,
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
  });

  // 11. Cancellation handling
  await check('11. waitForEvent cancels immediately via AbortController', async () => {
    const engine = new UnifiedPerceptionEngine();
    const ac = new AbortController();
    const p = engine.waitForEvent({
      ownerId: 'owner-cancel',
      types: ['window_focused'],
      timeoutMs: 3000,
      abortSignal: ac.signal,
    });
    setTimeout(() => ac.abort(), 25);
    const res = await p;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.ok(res.elapsedMs < 400);
  });

  // 12. Human takeover & synthetic-input suppression
  await check('12. Synthetic input is suppressed while external user input pauses task', () => {
    const engine = new UnifiedPerceptionEngine();
    engine.attachSupervisor(supervisor);
    const task = supervisor.startTask({
      ownerId: 'owner-tk',
      name: 'Takeover Test',
      module: 'desktop-hands',
      state: 'running',
      stage: 'Clicking',
      progressPct: 30,
      cancellable: true,
      idempotent: true,
      requiresExternalAck: false,
      source: 'api',
    });
    const stopMon = engine.monitorTask({ taskId: task.id, ownerId: 'owner-tk', yieldOnTakeover: true });

    // Jarvis's own synthetic input MUST NOT pause
    engine.markSyntheticInput(300);
    engine.emitNormalized({ source: 'bridge_input', type: 'user_input_detected', ownerId: 'owner-tk', target: 'click' });
    assert.equal(supervisor.getTask(task.id, 'owner-tk')?.paused, false);
    assert.equal(engine.getStatus().userTakeoverPaused, false);

    // Explicit external human input MUST pause
    engine.emitNormalized({ source: 'bridge_input', type: 'user_input_detected', ownerId: 'owner-tk', target: 'mouse_move', synthetic: false });
    // Clear synthetic window via direct non-synthetic emission check:
    const engine2 = new UnifiedPerceptionEngine();
    engine2.attachSupervisor(supervisor);
    const stop2 = engine2.monitorTask({ taskId: task.id, ownerId: 'owner-tk', yieldOnTakeover: true });
    engine2.emitNormalized({ source: 'bridge_input', type: 'user_input_detected', ownerId: 'owner-tk', target: 'human_key', synthetic: false });
    assert.equal(supervisor.getTask(task.id, 'owner-tk')?.paused, true);
    assert.equal(engine2.getStatus().userTakeoverPaused, true);
    const resumed = supervisor.resumeTask(task.id, 'owner-tk');
    assert.equal(resumed.ok, true);
    engine2.clearTakeoverState(task.id);
    assert.equal(engine2.getStatus().userTakeoverPaused, false);
    stopMon();
    stop2();
    supervisor.confirmTaskCancelled(task.id, 'owner-tk', 'cleanup');
  });

  // 13. Sensitive-window handling
  await check('13. Sensitive windows skip screenshots and cache zero element descriptors', () => {
    assert.equal(isSensitiveContext('1Password Vault'), true);
    const engine = new UnifiedPerceptionEngine();
    const entry = engine.cache.put({
      ownerId: 'u-sens',
      scope: 'window',
      identity: 'win-pw',
      title: '1Password - Logins',
      elementDescriptors: [{ role: 'edit', name: 'Master Password' }],
      source: 'windows_uia',
    });
    assert.equal(entry.sensitiveWindow, true);
    assert.equal(entry.title, '[SENSITIVE_WINDOW]');
    assert.equal(entry.elementDescriptors.length, 0);

    const decision = engine.decideObservationStrategy({
      ownerId: 'u-sens',
      scope: 'window',
      sensitiveWindow: true,
    });
    assert.equal(decision.requiresScreenshot, false);
    assert.equal(decision.requiresAiVision, false);
  });

  // 14. Adaptive Observation Decision & screenshot fallback
  await check('14. Adaptive engine prefers recent event -> cache -> CDP AX -> UIA -> screenshot', () => {
    const engine = new UnifiedPerceptionEngine();
    // Recent event wins
    engine.emitNormalized({ source: 'windows_uia', type: 'window_focused', ownerId: 'u-ad', windowOrTabId: 'w1', target: 'Editor' });
    const d1 = engine.decideObservationStrategy({ ownerId: 'u-ad', scope: 'window', identity: 'w1', uiaAvailable: true });
    assert.equal(d1.source, 'recent_event');
    assert.equal(d1.requiresScreenshot, false);

    // Cache wins when no recent matching event age
    engine.cache.put({
      ownerId: 'u-ad',
      scope: 'window',
      identity: 'w2',
      title: 'Settings',
      elementDescriptors: [{ role: 'button', name: 'Apply' }],
      source: 'windows_uia',
    });
    const d2 = engine.decideObservationStrategy({ ownerId: 'u-ad', scope: 'window', identity: 'w2', targetElement: 'Apply', maxEventAgeMs: 0 });
    assert.equal(d2.source, 'cached_uia');
    assert.equal(d2.cacheHit, true);

    // CDP AX tree wins for browser task
    const d3 = engine.decideObservationStrategy({ ownerId: 'u-ad-cdp', scope: 'tab', isBrowserTask: true, cdpConnected: true });
    assert.equal(d3.source, 'browser_ax_tree');
    assert.equal(d3.requiresScreenshot, false);

    // Targeted UIA wins when available
    const d4 = engine.decideObservationStrategy({ ownerId: 'u-ad-uia', scope: 'window', uiaAvailable: true });
    assert.equal(d4.source, 'targeted_uia');
    assert.equal(d4.requiresScreenshot, false);

    // Canvas triggers targeted screenshot + AI vision
    const d5 = engine.decideObservationStrategy({ ownerId: 'u-ad', scope: 'window', isCanvasOrUnlabeled: true });
    assert.equal(d5.source, 'ai_vision');
    assert.equal(d5.requiresScreenshot, true);
    assert.equal(d5.screenshotKind, 'targeted');
    assert.equal(d5.requiresAiVision, true);
  });

  // 15. Telemetry & secret redaction
  await check('15. Secrets, tokens, and passwords are redacted from perception events and metadata', () => {
    assert.equal(redactPerceptionText('api_key=sk-1234567890abcdef123456'), '[REDACTED_SENSITIVE]');
    const engine = new UnifiedPerceptionEngine();
    const ev = engine.emitNormalized({
      source: 'windows_uia',
      type: 'uia_element_changed',
      ownerId: 'u-sec',
      target: 'password=SuperSecretValue99!',
      metadata: {
        authToken: 'Bearer abcdef1234567890',
        cookie: 'sid=xyz',
        safeNote: 'Submit button',
      },
    });
    assert.ok(ev);
    assert.equal(ev.target, '[REDACTED_SENSITIVE]');
    assert.equal(ev.metadata?.authToken, '[REDACTED]');
    assert.equal(ev.metadata?.cookie, '[REDACTED]');
    assert.equal(ev.metadata?.safeNote, 'Submit button');
  });

  // 16. TaskSupervisor integration & dialog warning
  await check('16. Unexpected dialog updates monitored TaskSupervisor stage', () => {
    const engine = new UnifiedPerceptionEngine();
    engine.attachSupervisor(supervisor);
    const task = supervisor.startTask({
      ownerId: 'owner-dlg',
      name: 'Dialog Task',
      module: 'desktop-hands',
      state: 'running',
      stage: 'Working',
      progressPct: 40,
      cancellable: true,
      idempotent: true,
      requiresExternalAck: false,
      source: 'api',
    });
    const stopMon = engine.monitorTask({ taskId: task.id, ownerId: 'owner-dlg' });
    engine.emitNormalized({ source: 'windows_uia', type: 'dialog_appeared', ownerId: 'owner-dlg', target: 'Confirm Save' });
    assert.ok(supervisor.getTask(task.id, 'owner-dlg')?.stage.includes('dialog appeared'));
    stopMon();
    supervisor.confirmTaskCancelled(task.id, 'owner-dlg', 'cleanup');
  });

  // 17. Stage 3 skill fast-path compatibility
  await check('17. Stage 3 SQLite skill registry remains intact and queryable', () => {
    const testOwner = 'fb:test_stage5_owner';
    const probe = compileSkillMetadata({
      id: 'stage5-probe-skill',
      name: 'Stage 5 Probe Skill',
      triggers: ['run stage 5 probe'],
      steps: [{ mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Notepad' }],
      source: 'manual',
    }).skill;
    try {
      upsertSkillSync(probe, false, testOwner);
      const miss = routeIntent('nonexistent_stage5_probe_xyz_999', undefined, { ownerId: testOwner });
      assert.equal(miss.skill, undefined);
      const skills = listSkillsSync(undefined, testOwner);
      assert.ok(skills.some((s) => s.id === probe.id));
    } finally {
      deleteSkillSync(probe.id, testOwner);
    }
  });

  // 18. Stage 4 Browser CDP event-driven wait compatibility
  await check('18. Stage 4 browser_wait_for_element wakes on CDP page_loaded event', async () => {
    const transport = new MockCdpTransport();
    const discovery: CdpDiscoveryClient = {
      fetchVersion: async (): Promise<CdpVersionInfo> => ({ Browser: 'Chrome/130.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1' }),
      listTargets: async (): Promise<CdpTargetDescriptor[]> => [{ id: 'tab-1', type: 'page', title: 'Docs', url: 'https://example.com/docs' }],
      connectWebSocket: async () => transport,
    };
    const cdp = new BrowserConnectionManager(discovery);
    await cdp.connect({ endpoint: 'http://127.0.0.1:9222', userAuthorized: true });

    const waitP = cdp.executeAction({
      id: 'w-1',
      action: 'browser_wait_for_element',
      controlName: 'Ready Banner',
      timeoutMs: 2000,
    });
    setTimeout(() => {
      transport.axNodes = [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Mock Page' } },
        { nodeId: '2', role: { value: 'heading' }, name: { value: 'Ready Banner' } },
      ];
      transport.emitEvent('Page.loadEventFired', { timestamp: 456 }, 'sess-tab-1');
    }, 30);
    const res = await waitP;
    assert.equal(res.ok, true);
    assert.equal((res.data as Record<string, unknown>)?.waitMode, 'event');
    await cdp.disconnect();
  });

  // Benchmarks (mocked Linux headless)
  const benchEngine = new UnifiedPerceptionEngine();
  const ingestSamples: number[] = [];
  const invalidateSamples: number[] = [];
  const decisionSamples: number[] = [];
  for (let i = 0; i < 60; i++) {
    const t0 = performance.now();
    benchEngine.emitNormalized({
      source: 'windows_uia',
      type: 'window_focused',
      ownerId: 'bench',
      windowOrTabId: `bw-${i}`,
      target: `Window ${i}`,
    });
    ingestSamples.push(performance.now() - t0);

    const t1 = performance.now();
    benchEngine.cache.invalidate('bench', 'window', `bw-${i}`);
    invalidateSamples.push(performance.now() - t1);

    const t2 = performance.now();
    benchEngine.decideObservationStrategy({ ownerId: 'bench', scope: 'window', identity: `bw-${i}`, uiaAvailable: true });
    decisionSamples.push(performance.now() - t2);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\nStage 5 Perception Tests (mocked_linux): ${passed}/${results.length} passed`);
  for (const r of results) {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  console.log('\nStage 5 Benchmarks (mocked_linux, n=60 — NOT live Windows COM/UIA):');
  console.log(JSON.stringify({
    environment: 'mocked_linux',
    eventIngestMs: { p50: pct(ingestSamples, 50), p95: pct(ingestSamples, 95) },
    cacheInvalidateMs: { p50: pct(invalidateSamples, 50), p95: pct(invalidateSamples, 95) },
    observationDecisionMs: { p50: pct(decisionSamples, 50), p95: pct(decisionSamples, 95) },
    fullScreenshotsTaken: benchEngine.getMetrics().fullScreenshots,
    aiVisionCallsMade: benchEngine.getMetrics().aiVisionCalls,
    windowsLiveComValidation: 'NOT EXECUTED',
  }, null, 2));

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

void runTests();
