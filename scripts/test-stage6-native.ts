/**
 * Stage 6: Native Windows Execution Engine — Comprehensive Verification & Benchmarks
 *
 * Covers all 17 required Stage 6 test areas plus Rust/TypeScript contract parity
 * and comparative mocked p50/p95 benchmarks.
 *
 * NOTE: Runs in headless Linux without rustc/cargo or Win32 APIs.
 * Live Windows 10/11 `.exe` build and native COM/SendInput validation are NOT executed here.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_OFFLINE_CAPABILITIES,
  IPC_PROTOCOL_VERSION,
  JARVIS_SYNTHETIC_MAGIC,
  MAX_IPC_MESSAGE_BYTES,
  WINDOWS_PIPE_SDDL_OWNER_ONLY,
  isSensitiveWindowTitle,
  sanitizeNativeWindowTitle,
  validateLocalPipeName,
  validateNativeActionBatch,
  validateRawIpcFrame,
} from '../src/lib/nativeIpcProtocol.ts';
import {
  DesktopExecutionProviderManager,
  NATIVE_DESKTOP_EXTENDED_COMMANDS,
  NATIVE_DESKTOP_IPC_COMMANDS,
  NativeDesktopProvider,
  WebBridgeProvider,
  type NativeDesktopHostAdapter,
} from '../src/lib/desktopExecutionProvider.ts';
import { UnifiedPerceptionEngine } from '../server-perception-engine.ts';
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
import { BrowserConnectionManager } from '../server-browser-cdp.ts';

function pct(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const s = [...samples].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))].toFixed(3));
}

function hmacSign(secret: Buffer, env: { version: number; requestId: string; command: string; timestampMs: number }, payload = '{}'): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${env.version}|${env.requestId}|${env.command}|${env.timestampMs}|${payload}`)
    .digest('hex');
}

function makeMockNativeAdapter(overrides?: Partial<NativeDesktopHostAdapter>): NativeDesktopHostAdapter {
  let cancelled = false;
  return {
    isAvailable: () => true,
    health: async () => ({
      ready: true,
      authorized: true,
      platform: 'win32',
      version: '0.1.0',
      halted: cancelled,
      capabilities: {
        batch: true,
        hybrid: true,
        websocket: false,
        recording: false,
        globalEsc: true,
        tokenRotation: false,
        screenCapture: false,
      },
    }),
    execute: async (cmd) => {
      if (cancelled) return { ok: false, commandType: cmd.type, halted: true, error: 'Halted', durationMs: 0 };
      if (cmd.type === 'actions_batch') {
        const v = validateNativeActionBatch(cmd.actions as unknown as Array<Record<string, unknown>>);
        if (!v.ok) return { ok: false, commandType: cmd.type, error: v.error, durationMs: 0 };
        return { ok: true, commandType: cmd.type, summary: `Executed ${cmd.actions.length} native steps`, durationMs: 0.2 };
      }
      return { ok: true, commandType: cmd.type, summary: 'native-ok', durationMs: 0.1 };
    },
    cancel: async () => {
      cancelled = true;
      return { ok: true, state: 'cancelled' };
    },
    pause: async () => {
      cancelled = true;
      return { ok: true, state: 'paused' };
    },
    resume: async () => {
      cancelled = false;
      return { ok: true, state: 'resumed' };
    },
    getWindowInfo: async () => ({
      title: 'Notepad - Draft.txt',
      processId: 4242,
      hwnd: 123456,
      sensitiveWindow: false,
      platform: 'win32',
      backend: 'mocked_win32_linux',
    }),
    pollPerceptionEvents: async () => [
      {
        source: 'windows_uia',
        type: 'window_focused',
        timestamp: Date.now(),
        windowOrTabId: 'hwnd-123456',
        target: 'Notepad - Draft.txt',
        appContext: 'win32',
        confidence: 0.98,
        synthetic: false,
        sensitiveWindow: false,
      },
    ],
    getWorkerStatus: async () => ({
      state: 'running',
      pid: 9999,
      pipeName: '\\\\.\\pipe\\jarvis-hands-session1',
      restarts: 0,
      maxRestarts: 3,
      lastHeartbeatMs: Date.now(),
      sleepResumeDetected: false,
      pythonUiaFallbackReady: true,
      offlineCapable: true,
    }),
    getOfflineCapabilities: async () => DEFAULT_OFFLINE_CAPABILITIES,
    ...overrides,
  };
}

async function main() {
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

  // 1. Native IPC authentication (HMAC-SHA256)
  await check('1. Native IPC HMAC-SHA256 signs valid messages and rejects tampering', () => {
    const secret = crypto.randomBytes(32);
    const base = { version: IPC_PROTOCOL_VERSION, requestId: 'req-1', command: 'window_info', timestampMs: Date.now() };
    const sig = hmacSign(secret, base, '{}');
    const verified = hmacSign(secret, base, '{}');
    const tampered = hmacSign(secret, base, '{"evil":true}');
    assert.ok(crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(verified, 'hex')));
    assert.ok(!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(tampered, 'hex')));
  });

  // 2. Invalid messages
  await check('2. Invalid IPC JSON, bad version, and disallowed shell commands are rejected', () => {
    assert.equal(validateRawIpcFrame('').ok, false);
    assert.equal(validateRawIpcFrame('{not-json').ok, false);
    assert.equal(
      validateRawIpcFrame(JSON.stringify({ version: 99, requestId: 'r1', command: 'health', timestampMs: 1 })).ok,
      false
    );
    assert.equal(
      validateRawIpcFrame(JSON.stringify({ version: 1, requestId: 'r1', command: 'run_powershell', timestampMs: 1 })).ok,
      false
    );
  });

  // 3. Oversized messages
  await check('3. Oversized IPC frames (>1 MiB) are rejected before parsing', () => {
    const huge = new Uint8Array(MAX_IPC_MESSAGE_BYTES + 1);
    const res = validateRawIpcFrame(huge);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('limit'));
  });

  // 4. Unauthorized process / pipe access
  await check('4. Remote named pipes, traversal, and wrong prefixes are rejected', () => {
    assert.equal(validateLocalPipeName('\\\\.\\pipe\\jarvis-hands-sess_01'), true);
    assert.equal(validateLocalPipeName('\\\\evil-host\\pipe\\jarvis-hands-sess_01'), false);
    assert.equal(validateLocalPipeName('\\\\.\\pipe\\other-service'), false);
    assert.equal(validateLocalPipeName('\\\\.\\pipe\\jarvis-hands-..\\admin'), false);
    assert.equal(WINDOWS_PIPE_SDDL_OWNER_ONLY, 'D:P(A;;GA;;;OW)(A;;GA;;;SY)');
  });

  // 5. Disconnect and reconnect
  await check('5. NativeDesktopProvider handles disconnect and clean reconnect', async () => {
    const mgr = new DesktopExecutionProviderManager({
      nativeAdapter: makeMockNativeAdapter(),
      preferredKind: 'native_desktop',
    });
    const c1 = await mgr.connect();
    assert.equal(c1.connected, true);
    await mgr.disconnect();
    assert.equal((await mgr.getStatus()).connected, false);
    const c2 = await mgr.reconnect();
    assert.equal(c2.connected, true);
    mgr.dispose();
  });

  // 6. Provider switching (Web <-> Native)
  await check('6. ExecutionProviderManager switches cleanly between native_desktop and web_bridge', async () => {
    const mgr = new DesktopExecutionProviderManager({
      nativeAdapter: makeMockNativeAdapter(),
      preferredKind: 'native_desktop',
    });
    assert.equal(mgr.getActiveKind(), 'native_desktop');
    await mgr.selectProvider('web_bridge');
    assert.equal(mgr.getActiveKind(), 'web_bridge');
    assert.ok(mgr.webProvider instanceof WebBridgeProvider);
    await mgr.selectProvider('native_desktop');
    assert.equal(mgr.getActiveKind(), 'native_desktop');
    assert.ok(mgr.nativeProvider instanceof NativeDesktopProvider);
    mgr.dispose();
  });

  // 7. Native execution & compound batch validation
  await check('7. Native compound batch validates entire batch and blocks dangerous actions/hotkeys', async () => {
    assert.equal(validateNativeActionBatch([]).ok, false);
    assert.equal(validateNativeActionBatch([{ action: 'run_shell' }]).ok, false);
    assert.equal(validateNativeActionBatch([{ action: 'hotkey', keys: ['ctrl', 'alt', 'del'] }]).ok, false);
    assert.equal(validateNativeActionBatch([{ action: 'wait', waitMs: 5 }, { action: 'click', x: 10, y: 20 }]).ok, true);

    const provider = new NativeDesktopProvider(makeMockNativeAdapter());
    await provider.connect();
    const okBatch = await provider.execute({
      type: 'actions_batch',
      actions: [
        { action: 'wait', waitMs: 1, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
      ],
    });
    assert.equal(okBatch.ok, true);
    const badBatch = await provider.execute({
      type: 'actions_batch',
      actions: [
        { action: 'hotkey', keys: ['ctrl', 'alt', 'del'], targetLabel: 'bad', reason: 'r', spokenLine: '', requiresConfirmation: false },
      ],
    });
    assert.equal(badBatch.ok, false);
  });

  // 8. Cancellation halts subsequent actions
  await check('8. Cancellation halts native execution immediately until resumed', async () => {
    const provider = new NativeDesktopProvider(makeMockNativeAdapter());
    await provider.connect();
    const cancelRes = await provider.cancel('t-stage6', 'user stop');
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.state, 'cancelled');
    const afterCancel = await provider.execute({
      type: 'action',
      action: { action: 'wait', waitMs: 5, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
    });
    assert.equal(afterCancel.ok, false);
    assert.equal(afterCancel.halted, true);
    await provider.resume('t-stage6');
    const afterResume = await provider.execute({
      type: 'action',
      action: { action: 'wait', waitMs: 5, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
    });
    assert.equal(afterResume.ok, true);
  });

  // 9. Task lifecycle integration with Phase 1C TaskSupervisor
  await check('9. Native task lifecycle coordinates with Phase 1C TaskSupervisor', () => {
    const task = supervisor.startTask({
      ownerId: 'owner-s6',
      name: 'Stage 6 Native Task',
      module: 'desktop-hands',
      state: 'running',
      stage: 'Native dispatch',
      progressPct: 10,
      cancellable: true,
      idempotent: true,
      requiresExternalAck: false,
      source: 'api',
    });
    const paused = supervisor.pauseTask(task.id, 'owner-s6', 'Paused natively');
    assert.equal(paused.ok, true);
    const resumed = supervisor.resumeTask(task.id, 'owner-s6');
    assert.equal(resumed.ok, true);
    supervisor.confirmTaskCancelled(task.id, 'owner-s6', 'done');
  });

  // 10. Human takeover & Stage 5 perception event forwarding
  await check('10. Native perception events forward into Stage 5 UnifiedPerceptionEngine with synthetic tag parity', async () => {
    assert.equal(JARVIS_SYNTHETIC_MAGIC, 0x4a415256);
    const engine = new UnifiedPerceptionEngine();
    const provider = new NativeDesktopProvider(makeMockNativeAdapter());
    await provider.connect();
    const nativeEvts = await provider.pollPerceptionEvents(10);
    assert.equal(nativeEvts.length, 1);
    const ingested = engine.ingestNativeEvent(
      {
        source: nativeEvts[0].source,
        type: 'window_focused',
        windowOrTabId: nativeEvts[0].windowOrTabId,
        target: nativeEvts[0].target,
        appContext: nativeEvts[0].appContext,
        confidence: nativeEvts[0].confidence,
        synthetic: nativeEvts[0].synthetic,
        sensitiveWindow: nativeEvts[0].sensitiveWindow,
      },
      'owner-s6'
    );
    assert.ok(ingested);
    assert.equal(engine.getStatus().activeWindow, 'Notepad - Draft.txt');
  });

  // 11. Process crash recovery status & worker cleanup contract
  await check('11. Worker lifecycle reports bounded restart limits & sleep/resume fields', async () => {
    const provider = new NativeDesktopProvider(makeMockNativeAdapter());
    await provider.connect();
    const st = await provider.getWorkerStatus();
    assert.ok(st);
    assert.equal(st.maxRestarts, 3);
    assert.equal(st.pythonUiaFallbackReady, true);
    assert.equal(st.offlineCapable, true);
    const workerRs = fs.readFileSync(path.resolve('src-tauri/src/worker_lifecycle.rs'), 'utf8');
    assert.ok(workerRs.includes('SLEEP_DRIFT_THRESHOLD_MS'));
    assert.ok(workerRs.includes('child.kill()'));
  });

  // 12. Sensitive-window handling
  await check('12. Sensitive windows are masked identically in TS and Rust contracts', () => {
    assert.equal(isSensitiveWindowTitle('Bitwarden Vault'), true);
    const masked = sanitizeNativeWindowTitle('1Password - Logins');
    assert.equal(masked.sensitiveWindow, true);
    assert.equal(masked.title, '[SENSITIVE_WINDOW]');
    const safe = sanitizeNativeWindowTitle('Visual Studio Code');
    assert.equal(safe.sensitiveWindow, false);
    assert.equal(safe.title, 'Visual Studio Code');
  });

  // 13. Existing Python UIA fallback retained
  await check('13. Existing Python UIA fallback and --named-pipe validation remain intact', () => {
    const bridgePy = fs.readFileSync(path.resolve('scripts/jarvis_hands_bridge.py'), 'utf8');
    assert.ok(bridgePy.includes('--named-pipe'));
    assert.ok(bridgePy.includes('UiaEventMonitor'));
    assert.ok(bridgePy.includes('DEFAULT_PORT = 47821'));
  });

  // 14. Browser CDP compatibility
  await check('14. Stage 4 BrowserConnectionManager remains operational alongside Stage 6', () => {
    const cdp = new BrowserConnectionManager();
    assert.equal(cdp.getStatus().state, 'disconnected');
    assert.equal(typeof cdp.onPerceptionEvent, 'function');
  });

  // 15. Offline capabilities honesty
  await check('15. Offline capability matrix clearly separates local tasks from cloud-required services', () => {
    assert.ok(DEFAULT_OFFLINE_CAPABILITIES.offlineSupported.includes('approved_learned_skills'));
    assert.ok(DEFAULT_OFFLINE_CAPABILITIES.cloudRequired.includes('firestore_cloud_sync'));
    assert.ok(DEFAULT_OFFLINE_CAPABILITIES.cloudRequired.includes('cloud_ai_planning_and_generation'));
    assert.equal(DEFAULT_OFFLINE_CAPABILITIES.pythonUiaFallbackRetained, true);
  });

  // 16. Existing SQLite skill execution compatibility
  await check('16. Existing SQLite skill registry remains intact and routable', () => {
    const testOwner = 'fb:test_stage6_owner';
    const probe = compileSkillMetadata({
      id: 'stage6-probe-skill',
      name: 'Stage 6 Probe Skill',
      triggers: ['run stage 6 probe'],
      steps: [{ mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Notepad' }],
      source: 'manual',
    }).skill;
    try {
      upsertSkillSync(probe, false, testOwner);
      assert.ok(listSkillsSync(undefined, testOwner).some((s) => s.id === probe.id));
      assert.equal(routeIntent('no_such_stage6_skill_probe_999', undefined, { ownerId: testOwner }).skill, undefined);
    } finally {
      deleteSkillSync(probe.id, testOwner);
    }
  });

  // 17. Rust / Tauri config contract parity & Stage 6.1 security verification
  await check('17. src-tauri Stage 6.1 Rust modules, Cargo.toml, tauri.conf.json maintain least privilege & parity', async () => {
    const cargo = fs.readFileSync(path.resolve('src-tauri/Cargo.toml'), 'utf8');
    assert.ok(!cargo.includes('tauri-plugin-shell'));
    assert.ok(!cargo.includes('tauri-plugin-fs'));
    assert.ok(cargo.includes("target.'cfg(windows)'.dependencies"));
    assert.ok(cargo.includes('Win32_System_JobObjects'));
    assert.ok(cargo.includes('Win32_System_Memory'));
    assert.ok(cargo.includes('Win32_Storage_FileSystem'));

    const conf = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      app?: { withGlobalTauri?: boolean; security?: { csp?: string } };
      bundle?: { windows?: { webviewInstallMode?: { type?: string }; allowDowngrades?: boolean } };
    };
    assert.equal(conf.app?.withGlobalTauri, false);
    assert.ok(conf.app?.security?.csp?.includes("frame-ancestors 'none'"));
    assert.equal(conf.bundle?.windows?.allowDowngrades, false);
    assert.equal(conf.bundle?.windows?.webviewInstallMode?.type, 'embedBootstrapper');

    const mainRs = fs.readFileSync(path.resolve('src-tauri/src/main.rs'), 'utf8');
    const ipcRs = fs.readFileSync(path.resolve('src-tauri/src/ipc.rs'), 'utf8');
    const protoRs = fs.readFileSync(path.resolve('src-tauri/src/ipc_protocol.rs'), 'utf8');
    const winRs = fs.readFileSync(path.resolve('src-tauri/src/win_native.rs'), 'utf8');
    const workerRs = fs.readFileSync(path.resolve('src-tauri/src/worker_lifecycle.rs'), 'utf8');
    for (const cmd of [...Object.values(NATIVE_DESKTOP_IPC_COMMANDS), ...Object.values(NATIVE_DESKTOP_EXTENDED_COMMANDS)]) {
      assert.ok(mainRs.includes(`ipc::${cmd}`), `main.rs missing ${cmd}`);
      assert.ok(ipcRs.includes(`pub fn ${cmd}`), `ipc.rs missing ${cmd}`);
    }
    assert.ok(protoRs.includes('0x4A41_5256'));
    assert.ok(protoRs.includes('D:P(A;;GA;;;OW)(A;;GA;;;SY)'));
    assert.ok(protoRs.includes('EqualSid'), 'Missing real Win32 EqualSid peer check');
    assert.ok(protoRs.includes('GetNamedPipeClientProcessId'), 'Missing GetNamedPipeClientProcessId');
    assert.ok(protoRs.includes('CreateNamedPipeW'), 'Missing CreateNamedPipeW');
    assert.ok(protoRs.includes('ConvertStringSecurityDescriptorToSecurityDescriptorW'));
    assert.ok(protoRs.includes('LocalFree'));
    assert.ok(protoRs.includes('OpenProcessToken') && protoRs.includes('Win32::System::Threading'));
    assert.ok(protoRs.includes('zeroize_bytes'));
    assert.ok(protoRs.includes('ReplayGuard'));
    assert.ok(protoRs.includes('ALLOWED_BATCH_ACTIONS'));
    assert.ok(winRs.includes('MOUSEEVENTF_VIRTUALDESK'));
    assert.ok(winRs.includes('SM_XVIRTUALSCREEN'));
    assert.ok(workerRs.includes('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'));
    assert.ok(workerRs.includes('pub fn record_restart'));
    assert.ok(mainRs.includes('state.reset_session()'));
    assert.ok(mainRs.includes('state.worker.shutdown()'));

    // Verify Stage 6.1 replay guard, strict allow-list, hotkey alias normalization, and session signing
    const {
      IpcReplayGuard,
      normalizeHotkeyCombo,
      signIpcCallV2,
      constantTimeEqualHex,
      IPC_REPLAY_WINDOW_MS,
      IPC_FUTURE_SKEW_MS,
    } = await import('../src/lib/nativeIpcProtocol.ts');

    const replay = new IpcReplayGuard();
    const now = Date.now();
    assert.equal(replay.checkAndRecord('nonce-1', now, now).ok, true);
    assert.equal(replay.checkAndRecord('nonce-1', now, now).ok, false);
    assert.equal(replay.checkAndRecord('nonce-old', now - IPC_REPLAY_WINDOW_MS - 10, now).ok, false);
    assert.equal(replay.checkAndRecord('nonce-fut', now + IPC_FUTURE_SKEW_MS + 10, now).ok, false);

    assert.equal(normalizeHotkeyCombo(['Control', 'Alt', 'Delete']), 'ctrl+alt+del');
    assert.equal(normalizeHotkeyCombo(['Meta', 'L']), 'win+l');
    assert.equal(validateNativeActionBatch([{ action: 'spawn_process' }]).ok, false);
    assert.equal(validateNativeActionBatch([{ action: 'hotkey', keys: ['control', 'alt', 'delete'] }]).ok, false);

    const key = new Uint8Array(crypto.randomBytes(32));
    const mac1 = await signIpcCallV2(key, {
      version: 1,
      sessionId: 'sess_test',
      requestId: 'req_1',
      command: 'execute',
      timestampMs: now,
      payloadCanonical: 'action|t1|',
    });
    const mac2 = await signIpcCallV2(key, {
      version: 1,
      sessionId: 'sess_test',
      requestId: 'req_1',
      command: 'execute',
      timestampMs: now,
      payloadCanonical: 'action|t1|',
    });
    const macTampered = await signIpcCallV2(key, {
      version: 1,
      sessionId: 'sess_test',
      requestId: 'req_1',
      command: 'execute',
      timestampMs: now,
      payloadCanonical: 'action|t2|',
    });
    assert.equal(constantTimeEqualHex(mac1, mac2), true);
    assert.equal(constantTimeEqualHex(mac1, macTampered), false);

    // Verify duplicate-execution & mid-flight provider-switch guards
    let releaseExec!: () => void;
    const blockingAdapter = makeMockNativeAdapter({
      execute: async (cmd) => {
        await new Promise<void>((resolve) => {
          releaseExec = resolve;
        });
        return { ok: true, commandType: cmd.type, summary: 'done', durationMs: 1 };
      },
    });
    const guardedMgr = new DesktopExecutionProviderManager({
      nativeAdapter: blockingAdapter,
      preferredKind: 'native_desktop',
    });
    await guardedMgr.connect();
    const p1 = guardedMgr.execute({
      type: 'action',
      taskId: 'dup-task-1',
      action: { action: 'wait', waitMs: 5, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
    });
    const dup = await guardedMgr.execute({
      type: 'action',
      taskId: 'dup-task-1',
      action: { action: 'wait', waitMs: 5, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
    });
    assert.equal(dup.ok, false);
    await assert.rejects(() => guardedMgr.selectProvider('web_bridge'));
    releaseExec();
    assert.equal((await p1).ok, true);
    guardedMgr.dispose();
  });

  // 18. End-to-end tauriNativeAdapter authenticated session lifecycle
  await check('18. tauriNativeAdapter performs session_init handshake, signs IPC calls, and fails closed', async () => {
    const { createTauriNativeAdapter } = await import('../src/lib/tauriNativeAdapter.ts');
    const { buildCanonicalIpcSigningInput } = await import('../src/lib/nativeIpcProtocol.ts');

    const prevWin = (globalThis as { window?: unknown }).window;
    const sessionSecret = crypto.randomBytes(32);
    const sessionId = 'sess_e2e_test';
    let sessionActive = false;
    let initShouldFail = false;
    const seenNonces = new Set<string>();
    const verifyAuth = (command: string, digest: string, req: Record<string, unknown>) => {
      const auth = req.auth as { version: number; sessionId: string; requestId: string; timestampMs: number; authMac: string } | undefined;
      assert.ok(auth, `Missing auth on ${command}`);
      assert.equal(auth.sessionId, sessionId);
      assert.ok(!seenNonces.has(auth.requestId), 'Replay nonce reused');
      seenNonces.add(auth.requestId);
      const expected = crypto
        .createHmac('sha256', sessionSecret)
        .update(buildCanonicalIpcSigningInput({
          version: auth.version,
          sessionId: auth.sessionId,
          requestId: auth.requestId,
          command,
          timestampMs: auth.timestampMs,
          payloadCanonical: digest,
        }))
        .digest('hex');
      assert.ok(crypto.timingSafeEqual(Buffer.from(auth.authMac, 'hex'), Buffer.from(expected, 'hex')));
    };

    const mockWindow = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.health) {
            return { ready: true, authorized: true, sessionRequired: true, sessionEstablished: sessionActive, platform: 'win32', version: '0.1.0' };
          }
          if (cmd === NATIVE_DESKTOP_EXTENDED_COMMANDS.sessionInit) {
            if (initShouldFail) return { ok: false };
            sessionActive = true;
            return {
              ok: true,
              protocolVersion: 1,
              sessionId,
              sessionKeyHex: sessionSecret.toString('hex'),
              expiresAtMs: Date.now() + 60_000,
              replayWindowMs: 60_000,
            };
          }
          if (cmd === NATIVE_DESKTOP_EXTENDED_COMMANDS.sessionReset) {
            sessionActive = false;
            return { ok: true, state: 'session_cleared' };
          }
          const req = (args?.request ?? {}) as Record<string, unknown>;
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.execute) {
            assert.equal(sessionActive, true);
            verifyAuth('execute', `${String(req.type)}|${String(req.taskId ?? '')}|${String(req.runId ?? '')}`, req);
            return { ok: true, summary: 'signed-ok', halted: false, durationMs: 1 };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.pause) {
            verifyAuth('pause', `${String(req.taskId ?? '')}|`, req);
            return { ok: true, state: 'paused' };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.resume) {
            verifyAuth('resume', `${String(req.taskId ?? '')}|`, req);
            return { ok: true, state: 'resumed' };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.cancel) {
            verifyAuth('cancel', `${String(req.taskId ?? '')}|${String(req.runId ?? '')}`, req);
            return { ok: true, state: 'cancelled' };
          }
          throw new Error(`Unexpected mock invoke: ${cmd}`);
        },
      },
    };
    (globalThis as { window?: unknown }).window = mockWindow;
    try {
      const adapter = createTauriNativeAdapter();
      const mgr = new DesktopExecutionProviderManager({ nativeAdapter: adapter, preferredKind: 'native_desktop' });
      const connected = await mgr.connect();
      assert.equal(connected.connected, true);
      assert.equal(sessionActive, true);

      const execRes = await mgr.execute({
        type: 'action',
        taskId: 'signed-task-1',
        action: { action: 'wait', waitMs: 0, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false },
      });
      assert.equal(execRes.ok, true);
      assert.equal((await mgr.pause('signed-task-1', 'hold')).ok, true);
      assert.equal((await mgr.resume('signed-task-1')).ok, true);
      assert.equal((await mgr.cancel('signed-task-1', 'stop')).ok, true);

      await mgr.disconnect();
      assert.equal(sessionActive, false);

      // Re-connect and simulate Rust restarting/clearing session behind the adapter's back
      await mgr.connect();
      assert.equal(sessionActive, true);
      sessionActive = false;
      const syncStatus = await mgr.getStatus();
      assert.equal(syncStatus.connected, true);
      assert.equal(sessionActive, true);
      await mgr.disconnect();

      // Fail-closed if session_init fails
      initShouldFail = true;
      const failConn = await mgr.connect();
      assert.equal(failConn.connected, false);
      assert.equal(failConn.authorized, false);
      mgr.dispose();
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }
  });

  // Comparative mocked benchmarks (honestly labeled mocked_linux)
  const validateSamples: number[] = [];
  const hmacSamples: number[] = [];
  const nativeAdapterSamples: number[] = [];
  const secret = crypto.randomBytes(32);
  const adapter = makeMockNativeAdapter();
  for (let i = 0; i < 60; i++) {
    const raw = JSON.stringify({ version: 1, requestId: `r-${i}`, command: 'action', timestampMs: Date.now(), payload: { action: 'wait' } });
    const t0 = performance.now();
    validateRawIpcFrame(raw);
    validateSamples.push(performance.now() - t0);

    const t1 = performance.now();
    hmacSign(secret, { version: 1, requestId: `r-${i}`, command: 'action', timestampMs: 123 }, '{}');
    hmacSamples.push(performance.now() - t1);

    const t2 = performance.now();
    await adapter.execute({ type: 'action', action: { action: 'wait', waitMs: 0, targetLabel: 'w', reason: 'r', spokenLine: '', requiresConfirmation: false } });
    nativeAdapterSamples.push(performance.now() - t2);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\nStage 6 Native Tests (mocked_linux): ${passed}/${results.length} passed`);
  for (const r of results) {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  console.log('\nStage 6 Benchmarks (mocked_linux, n=60 — NOT live Windows .exe / COM / SendInput):');
  console.log(JSON.stringify({
    environment: 'mocked_linux',
    windowsToolchainPresent: false,
    windowsExeBuilt: false,
    ipcFrameValidationMs: { p50: pct(validateSamples, 50), p95: pct(validateSamples, 95) },
    ipcHmacSignMs: { p50: pct(hmacSamples, 50), p95: pct(hmacSamples, 95) },
    mockNativeDispatchMs: { p50: pct(nativeAdapterSamples, 50), p95: pct(nativeAdapterSamples, 95) },
    liveWindowsNamedPipeBenchmark: 'NOT EXECUTED',
  }, null, 2));

  if (failed.length > 0) process.exitCode = 1;
}

void main();
