import assert from 'node:assert/strict';

const store = new Map<string, string>();
const winObj: Record<string, unknown> = {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  },
  setTimeout,
  clearTimeout,
};
(globalThis as Record<string, unknown>).window = winObj;

class MockWS {
  static OPEN = 1;
  static instances: MockWS[] = [];
  readyState = 0;
  url: string;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }
}
(globalThis as Record<string, unknown>).WebSocket = MockWS;

import {
  DesktopExecutionProviderManager,
  detectDesktopExecutionEnvironment,
  NATIVE_DESKTOP_EXTENDED_COMMANDS,
  NATIVE_DESKTOP_IPC_COMMANDS,
  NativeDesktopProvider,
  WebBridgeProvider,
  type NativeDesktopHostAdapter,
} from '../src/lib/desktopExecutionProvider';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function makeNativeAdapter(overrides?: Partial<NativeDesktopHostAdapter>): NativeDesktopHostAdapter {
  return {
    isAvailable: () => true,
    health: async () => ({
      ready: true,
      authorized: true,
      platform: 'win32',
      version: 'native-0.1.0',
      screenWidth: 1920,
      screenHeight: 1080,
      capabilities: {
        batch: true,
        hybrid: true,
        websocket: false,
        recording: true,
        globalEsc: true,
        tokenRotation: false,
        screenCapture: true,
        modes: { system: true, browser: true, uia: true, vision: true, websocket: false },
      },
    }),
    execute: async (command) => ({
      ok: true,
      commandType: command.type,
      summary: 'native-ok',
      durationMs: 1,
    }),
    cancel: async () => ({ ok: true, state: 'cancelled' }),
    pause: async () => ({ ok: true, state: 'paused' }),
    resume: async () => ({ ok: true, state: 'resumed' }),
    ...overrides,
  };
}

async function main() {
  console.log('Running Stage One DesktopExecutionProvider tests...');
  const origFetch = globalThis.fetch;

  try {
    await test('environment detection defaults to web_bridge and detects native host', () => {
      delete winObj.__TAURI_INTERNALS__;
      assert.equal(detectDesktopExecutionEnvironment(), 'web_bridge');
      assert.equal(detectDesktopExecutionEnvironment(makeNativeAdapter()), 'native_desktop');
      winObj.__TAURI_INTERNALS__ = {};
      assert.equal(detectDesktopExecutionEnvironment(), 'native_desktop');
      delete winObj.__TAURI_INTERNALS__;
    });

    await test('IPC allow-list excludes unrestricted shell execution commands', () => {
      const names = Object.values(NATIVE_DESKTOP_IPC_COMMANDS).join(' ').toLowerCase();
      assert.ok(!names.includes('shell'));
      assert.ok(!names.includes('cmd'));
      assert.ok(!names.includes('powershell'));
      assert.ok(!names.includes('eval'));
    });

    await test('NativeDesktopProvider fails closed when host is missing or not ready', async () => {
      const missing = new NativeDesktopProvider();
      const s1 = await missing.connect();
      assert.equal(s1.connected, false);
      assert.equal(s1.authorized, false);
      assert.equal(s1.state, 'unreachable');

      const notReady = new NativeDesktopProvider(
        makeNativeAdapter({
          health: async () => ({ ready: false, authorized: true, error: 'Starting IPC pipe' }),
        })
      );
      const s2 = await notReady.connect();
      assert.equal(s2.connected, false);
      assert.equal(s2.state, 'unreachable');

      const unauth = new NativeDesktopProvider(
        makeNativeAdapter({
          health: async () => ({ ready: true, authorized: false, error: 'Denied' }),
        })
      );
      const s3 = await unauth.connect();
      assert.equal(s3.connected, false);
      assert.equal(s3.state, 'unauthorized');

      const execRes = await missing.execute({
        type: 'action',
        action: {
          action: 'wait',
          waitMs: 100,
          targetLabel: 'Pause briefly',
          reason: 'Unit test wait',
          spokenLine: 'Waiting briefly.',
          requiresConfirmation: false,
        },
      });
      assert.equal(execRes.ok, false);
      const cancelRes = await missing.cancel('t1', 'stop');
      assert.equal(cancelRes.ok, false);
      assert.equal(cancelRes.state, 'unavailable');
    });

    await test('NativeDesktopProvider connects only after host confirms ready + authorized', async () => {
      const native = new NativeDesktopProvider(makeNativeAdapter());
      const st = await native.connect();
      assert.equal(st.connected, true);
      assert.equal(st.authorized, true);
      assert.equal(st.providerKind, 'native_desktop');
      assert.equal(st.platform, 'win32');

      const exec = await native.execute({
        type: 'action',
        action: {
          action: 'wait',
          waitMs: 50,
          targetLabel: 'Pause briefly',
          reason: 'Unit test wait',
          spokenLine: 'Waiting briefly.',
          requiresConfirmation: false,
        },
      });
      assert.equal(exec.ok, true);
      assert.equal(exec.summary, 'native-ok');

      assert.equal((await native.pause('t1', 'hold')).ok, true);
      assert.equal((await native.resume('t1')).ok, true);
      assert.equal((await native.cancel('t1', 'stop')).ok, true);
      await native.disconnect();
      assert.equal((await native.getStatus()).connected, false);
    });

    await test('WebBridgeProvider rejects unauthorized/invalid connections and keeps tokens out of localStorage', async () => {
      store.clear();
      const web = new WebBridgeProvider();

      const badUrl = await web.connect({ url: 'https://evil.example:47821', token: 'tok' });
      assert.equal(badUrl.connected, false);
      assert.equal(badUrl.state, 'unreachable');

      const noTok = await web.connect({ url: 'http://127.0.0.1:47821', token: '  ' });
      assert.equal(noTok.connected, false);
      assert.equal(noTok.state, 'unauthorized');

      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          authorized: false,
          tokenMode: 'persistent',
          persistentToken: true,
        }),
      })) as unknown as typeof fetch;

      const mismatch = await web.connect({ url: 'http://127.0.0.1:47821', token: 'wrong-tok', persist: true });
      assert.equal(mismatch.connected, false);
      assert.equal(mismatch.authorized, false);
      assert.equal(mismatch.state, 'unauthorized');
      assert.equal(mismatch.tokenMode, 'persistent');
      assert.ok(mismatch.lastError?.includes('saved token'));
      assert.equal(store.size, 0);
    });

    await test('WebBridgeProvider connect, execute, pause, resume, cancel, disconnect', async () => {
      store.clear();
      let stopShouldFail = false;
      const calls: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              authorized: true,
              tokenMode: 'persistent',
              persistentToken: true,
              supportsBatch: true,
              supportsHybrid: true,
              websocket: true,
              platform: 'win32',
              screenWidth: 1920,
              screenHeight: 1080,
              version: '1.2.0',
            }),
          };
        }
        if (url.includes('/api/screen')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              mimeType: 'image/jpeg',
              imageBase64: 'YWJj',
              imageWidth: 1280,
              imageHeight: 720,
              screenWidth: 1920,
              screenHeight: 1080,
            }),
          };
        }
        if (url.endsWith('/api/action')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, summary: 'Clicked OK' }),
          };
        }
        if (url.endsWith('/api/actions')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, results: [{ ok: true, summary: 'step1' }] }),
          };
        }
        if (url.endsWith('/api/hybrid/step')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ type: 'step_result', ok: true }),
          };
        }
        if (url.endsWith('/api/hybrid/cancel') || url.endsWith('/api/stop')) {
          return {
            ok: !stopShouldFail,
            status: stopShouldFail ? 500 : 200,
            json: async () => ({ ok: !stopShouldFail }),
          };
        }
        if (url.endsWith('/api/resume')) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }) as unknown as typeof fetch;

      const web = new WebBridgeProvider();
      const status = await web.connect({
        url: 'http://127.0.0.1:47821',
        token: 'Pairing Token: "secret_tok_123"',
        persist: true,
      });
      assert.equal(status.connected, true);
      assert.equal(status.authorized, true);
      assert.equal(status.tokenMode, 'persistent');
      assert.equal(status.persistentToken, true);
      // URL saved, token NEVER saved
      for (const val of store.values()) {
        assert.ok(!val.includes('secret_tok_123'));
      }

      const cap = await web.execute({ type: 'capture_screen', options: { maxWidth: 1280 } });
      assert.equal(cap.ok, true);
      assert.equal(cap.frame?.base64, 'YWJj');

      const act = await web.execute({
        type: 'action',
        action: {
          action: 'click',
          x: 10,
          y: 20,
          targetLabel: 'OK button',
          reason: 'Confirm dialog',
          spokenLine: 'Clicking OK.',
          requiresConfirmation: false,
        },
      });
      assert.equal(act.ok, true);
      assert.equal(act.summary, 'Clicked OK');

      const batch = await web.execute({
        type: 'actions_batch',
        actions: [
          {
            action: 'wait',
            waitMs: 50,
            targetLabel: 'Wait',
            reason: 'Batch wait',
            spokenLine: 'Waiting.',
            requiresConfirmation: false,
          },
        ],
      });
      assert.equal(batch.ok, true);

      const hs = await web.execute({
        type: 'hybrid_step',
        step: { id: 's1', mode: 'system', action: 'wait', targetLabel: 'Wait', waitMs: 50 },
      });
      assert.equal(hs.ok, true);

      const pauseRes = await web.pause('task-1', 'checkpoint');
      assert.equal(pauseRes.ok, true);
      assert.equal(pauseRes.state, 'pause_requested');

      const cancelOk = await web.cancel('task-1', 'stop now', 'run-1');
      assert.equal(cancelOk.ok, true);
      assert.equal(cancelOk.state, 'cancelled');

      const resumeOk = await web.resume('task-1');
      assert.equal(resumeOk.ok, true);
      assert.equal(resumeOk.state, 'resumed');

      stopShouldFail = true;
      const cancelFail = await web.cancel('task-1', 'stop fail', 'run-2');
      assert.equal(cancelFail.ok, false);
      assert.equal(cancelFail.state, 'cancel_failed');

      await web.disconnect();
      assert.deepEqual(web.getActiveCredentials(), { url: '', token: '' });
      assert.equal((await web.getStatus()).connected, false);
      assert.ok(calls.some((u) => u.endsWith('/api/stop')));
    });

    await test('ProviderManager enforces controlled fallback and supports reconnection', async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              authorized: true,
              tokenMode: 'ephemeral',
              persistentToken: false,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }) as unknown as typeof fetch;

      // Without fallback flag, manager MUST NOT silently fall back from unavailable native host.
      const strictMgr = new DesktopExecutionProviderManager({
        preferredKind: 'native_desktop',
        allowWebBridgeFallback: false,
      });
      const strictRes = await strictMgr.connect({
        url: 'http://127.0.0.1:47821',
        token: 'valid_tok',
      });
      assert.equal(strictRes.connected, false);
      assert.equal(strictMgr.getActiveKind(), 'native_desktop');

      // With fallback flag enabled, missing token MUST STILL block fallback.
      const fbMgr = new DesktopExecutionProviderManager({
        preferredKind: 'native_desktop',
        allowWebBridgeFallback: true,
      });
      const blockedNoToken = await fbMgr.connect({ url: 'http://127.0.0.1:47821', token: '' });
      assert.equal(blockedNoToken.connected, false);
      assert.equal(fbMgr.getActiveKind(), 'native_desktop');

      // With fallback flag enabled + valid loopback URL + token, controlled fallback succeeds.
      const fbOk = await fbMgr.connect({
        url: 'http://127.0.0.1:47821',
        token: 'valid_tok',
      });
      assert.equal(fbOk.connected, true);
      assert.equal(fbMgr.getActiveKind(), 'web_bridge');

      // Reconnect reuses last validated connection options.
      const reconn = await fbMgr.reconnect();
      assert.equal(reconn.connected, true);
      await fbMgr.disconnect();
      fbMgr.dispose();
    });

    await test('createTauriNativeAdapter enforces allow-listed IPC and fails closed on malformed responses', async () => {
      const { createTauriNativeAdapter } = await import('../src/lib/tauriNativeAdapter');
      delete winObj.__TAURI_INTERNALS__;
      const adapter = createTauriNativeAdapter();
      assert.equal(adapter.isAvailable(), false);
      assert.equal((await adapter.health()).ready, false);

      const called: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
      let nextHealth: unknown = 'not-an-object';
      winObj.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          called.push({ cmd, args });
          if (cmd === NATIVE_DESKTOP_EXTENDED_COMMANDS.sessionInit) {
            return { ok: false, error: 'session not required in unit test' };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.health) return nextHealth;
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.execute) {
            return { ok: true, summary: 'ipc-ok', halted: false, durationMs: 2 };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.cancel) {
            return { ok: true, state: 'cancelled' };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.pause) {
            return { ok: true, state: 'paused' };
          }
          if (cmd === NATIVE_DESKTOP_IPC_COMMANDS.resume) {
            return { ok: true, state: 'resumed' };
          }
          throw new Error(`Unexpected IPC command: ${cmd}`);
        },
      };

      try {
        assert.equal(adapter.isAvailable(), true);
        const malformed = await adapter.health();
        assert.equal(malformed.ready, false);
        assert.equal(malformed.authorized, false);

        nextHealth = { ready: true, authorized: true, platform: 'win32', version: '0.1.0' };
        const mgr = new DesktopExecutionProviderManager();
        assert.equal(mgr.getActiveKind(), 'native_desktop');
        const status = await mgr.connect();
        assert.equal(status.connected, true);
        assert.equal(status.platform, 'win32');

        const exec = await mgr.execute({
          type: 'action',
          taskId: 't-native-1',
          action: {
            action: 'wait',
            waitMs: 50,
            targetLabel: 'Wait',
            reason: 'Test',
            spokenLine: 'Waiting.',
            requiresConfirmation: false,
          },
        });
        assert.equal(exec.ok, true);
        assert.equal(exec.summary, 'ipc-ok');
        assert.equal((await mgr.pause('t-native-1', 'hold')).ok, true);
        assert.equal((await mgr.resume('t-native-1')).ok, true);
        assert.equal((await mgr.cancel('t-native-1', 'stop')).ok, true);

        const allowSet = new Set<string>([
          ...Object.values(NATIVE_DESKTOP_IPC_COMMANDS),
          ...Object.values(NATIVE_DESKTOP_EXTENDED_COMMANDS),
        ]);
        for (const call of called) {
          assert.ok(allowSet.has(call.cmd), `Disallowed IPC command called: ${call.cmd}`);
        }
        mgr.dispose();
      } finally {
        delete winObj.__TAURI_INTERNALS__;
      }
    });

    await test('src-tauri config, capabilities, and Rust IPC handler uphold least-privilege & contract parity', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const root = path.resolve('.');

      const tauriConf = JSON.parse(
        fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8')
      ) as {
        app?: { withGlobalTauri?: boolean; security?: { csp?: string } };
        build?: { frontendDist?: string };
      };
      assert.equal(tauriConf.app?.withGlobalTauri, false);
      assert.equal(tauriConf.build?.frontendDist, '../dist');
      assert.ok(tauriConf.app?.security?.csp?.includes("frame-ancestors 'none'"));

      const cap = JSON.parse(
        fs.readFileSync(path.join(root, 'src-tauri/capabilities/default.json'), 'utf8')
      ) as { windows?: string[]; permissions?: string[] };
      assert.deepEqual(cap.windows, ['main']);
      assert.deepEqual(cap.permissions, ['core:default']);

      const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
      assert.ok(!cargoToml.includes('tauri-plugin-shell'));
      assert.ok(!cargoToml.includes('tauri-plugin-fs'));

      const mainRs = fs.readFileSync(path.join(root, 'src-tauri/src/main.rs'), 'utf8');
      const ipcRs = fs.readFileSync(path.join(root, 'src-tauri/src/ipc.rs'), 'utf8');
      for (const cmd of Object.values(NATIVE_DESKTOP_IPC_COMMANDS)) {
        assert.ok(mainRs.includes(`ipc::${cmd}`), `main.rs missing handler for ${cmd}`);
        assert.ok(ipcRs.includes(`pub fn ${cmd}`), `ipc.rs missing function for ${cmd}`);
      }
      assert.ok(ipcRs.includes('ready: false'));
      assert.ok(ipcRs.includes('authorized: false'));
    });

    console.log(`ALL_EXECUTION_PROVIDER_TESTS_PASSED (${passed}/${passed})`);
  } finally {
    globalThis.fetch = origFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
