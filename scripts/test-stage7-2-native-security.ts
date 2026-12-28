/**
 * Jarvis Stage 7.2 — Native Windows DPAPI Credential Security & Broker Test Suite
 *
 * Clearly labels every check:
 * - [static Rust/TS] verifies source invariants & least-privilege contracts (NOT Windows MSVC compilation).
 * - [mocked IPC/broker] verifies adapter + native control-plane transport behavior in Node.js (NOT real WinHTTP/DPAPI).
 * - Windows-only DPAPI protect/unprotect, WinHTTP TLS, named-pipe SDDL/SID, SendInput, and NSIS build
 *   are explicitly listed as NOT RUN on Linux.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ControlPlaneEngine } from '../server-control-plane.ts';
import { TaskSupervisor, type SqliteLike } from '../server-task-supervisor.ts';
import {
  CloudTaskReceiver,
  ControlPlaneApiError,
  createNativeControlPlaneTransport,
  type NativeBrokerCaller,
} from '../src/lib/controlPlaneClient.ts';
import {
  NATIVE_DESKTOP_EXTENDED_COMMANDS,
  NATIVE_DESKTOP_IPC_COMMANDS,
} from '../src/lib/desktopExecutionProvider.ts';
import { ALLOWED_IPC_COMMANDS } from '../src/lib/nativeIpcProtocol.ts';
import { createTauriNativeAdapter } from '../src/lib/tauriNativeAdapter.ts';

async function createMemoryDb(): Promise<SqliteLike> {
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (filePath: string) => SqliteLike;
  };
  return new mod.DatabaseSync(':memory:');
}

function stripRustLineComments(src: string): string {
  return src
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

async function run() {
  let passed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  }

  console.log('Running Jarvis Stage 7.2 Native Credential Security suite...\n');

  // 1. Static Rust vault invariants
  await test('1. [static Rust] device_vault.rs enforces DPAPI CurrentUser scope, per-device entropy, SHA-256 filenames, and volatile zeroization', () => {
    const vaultSrc = fs.readFileSync(path.resolve('src-tauri/src/device_vault.rs'), 'utf8');
    const codeOnly = stripRustLineComments(vaultSrc);

    assert.ok(codeOnly.includes('CryptProtectData'));
    assert.ok(codeOnly.includes('CryptUnprotectData'));
    assert.ok(codeOnly.includes('CRYPTPROTECT_UI_FORBIDDEN'));
    assert.ok(!codeOnly.includes('CRYPTPROTECT_LOCAL_MACHINE'), 'Must NOT use machine-wide DPAPI scope');
    assert.ok(codeOnly.includes('device_vault_entropy'));
    assert.ok(codeOnly.includes('zeroize_bytes'));
    assert.ok(codeOnly.includes('LocalFree'));
    assert.ok(codeOnly.includes('Sha256'));
    assert.ok(codeOnly.includes('ZeroizingCredential([REDACTED])'));
    // Must fail closed on non-Windows hosts
    assert.ok(codeOnly.includes('#[cfg(not(windows))]'));
    assert.ok(codeOnly.includes('only available on Windows 10/11'));
  });

  // 2. Static Rust broker invariants & zero extra Cargo dependencies
  await test('2. [static Rust] control_plane_broker.rs uses native WinHTTP, strips deviceCredential, and adds zero extra Cargo crates', () => {
    const cargo = fs.readFileSync(path.resolve('src-tauri/Cargo.toml'), 'utf8');
    assert.ok(cargo.includes('Win32_Security_Cryptography'));
    assert.ok(cargo.includes('Win32_Networking_WinHttp'));
    assert.ok(!cargo.includes('tauri-plugin-shell'));
    assert.ok(!cargo.includes('tauri-plugin-fs'));
    assert.ok(!cargo.includes('reqwest'));
    assert.ok(!cargo.includes('ureq'));

    const brokerSrc = fs.readFileSync(path.resolve('src-tauri/src/control_plane_broker.rs'), 'utf8');
    const codeOnly = stripRustLineComments(brokerSrc);
    assert.ok(codeOnly.includes('WinHttpOpen'));
    assert.ok(codeOnly.includes('WINHTTP_FLAG_SECURE'));
    assert.ok(codeOnly.includes('parse_and_validate_api_base_url'));
    assert.ok(codeOnly.includes('169.254.169.254'));
    assert.ok(codeOnly.includes('sanitize_broker_payload'));
    assert.ok(codeOnly.includes('map.remove("deviceCredential")'));
    assert.ok(codeOnly.includes('map.remove("device_credential")'));
    assert.ok(codeOnly.includes('DEVICE_REVOKED'));
    assert.ok(codeOnly.includes('delete_device_credential'));
    assert.ok(codeOnly.includes('scrub_device_credentials'));
  });

  // 3. No Tauri command returns raw credential; IPC allow-list & HMAC session parity
  await test('3. [static Rust/TS] Tauri commands enforce HMAC auth, parity allow-list, and never expose raw device credentials', () => {
    const mainRs = fs.readFileSync(path.resolve('src-tauri/src/main.rs'), 'utf8');
    const ipcRs = fs.readFileSync(path.resolve('src-tauri/src/ipc.rs'), 'utf8');
    const protoRs = fs.readFileSync(path.resolve('src-tauri/src/ipc_protocol.rs'), 'utf8');

    for (const cmd of [
      ...Object.values(NATIVE_DESKTOP_IPC_COMMANDS),
      ...Object.values(NATIVE_DESKTOP_EXTENDED_COMMANDS),
    ]) {
      assert.ok(mainRs.includes(`ipc::${cmd}`), `main.rs missing ${cmd}`);
      assert.ok(ipcRs.includes(`pub fn ${cmd}`), `ipc.rs missing ${cmd}`);
    }

    // No "vault_get" / "get_credential" / "read_credential" command allowed
    assert.ok(!ipcRs.includes('jarvis_desktop_vault_get'));
    assert.ok(!ipcRs.includes('get_device_credential'));
    assert.ok(!mainRs.includes('vault_get'));

    for (const op of ['vault_status', 'vault_delete', 'control_plane_request']) {
      assert.ok(protoRs.includes(`"${op}"`), `ipc_protocol.rs missing ${op}`);
      assert.ok(ALLOWED_IPC_COMMANDS.has(op), `nativeIpcProtocol.ts missing ${op}`);
      assert.ok(ipcRs.includes(`verify_authenticated_call(\n        "${op}"`) || ipcRs.includes(`verify_authenticated_call("${op}"`), `ipc.rs missing HMAC auth for ${op}`);
    }
  });

  // 4. DesktopHandsPanel never stores device credentials in localStorage/sessionStorage/Firestore
  await test('4. [static TS] DesktopHandsPanel routes native Tauri hosts through DPAPI broker and never persists credentials in web storage', () => {
    const panelSrc = fs.readFileSync(path.resolve('src/components/DesktopHandsPanel.tsx'), 'utf8');
    assert.ok(panelSrc.includes('createNativeControlPlaneTransport'));
    assert.ok(panelSrc.includes('nativeAdapter.getVaultStatus'));
    assert.ok(panelSrc.includes('cloudDeviceCredRef.current = null'));
    assert.ok(!panelSrc.includes('localStorage.setItem(\'deviceCredential'));
    assert.ok(!panelSrc.includes('sessionStorage.setItem(\'deviceCredential'));
    assert.ok(!panelSrc.includes('localStorage.setItem("jarvis_device_cred'));
    assert.ok(!panelSrc.includes('sessionStorage.setItem("jarvis_device_cred'));
  });

  // 5. Adapter fails closed when Tauri runtime is absent
  await test('5. [mocked IPC] createTauriNativeAdapter fails closed for vault and broker outside Tauri', async () => {
    const adapter = createTauriNativeAdapter();
    assert.equal(adapter.isAvailable(), false);

    const vs = await adapter.getVaultStatus!('win-pc-1');
    assert.equal(vs.available, false);
    assert.equal(vs.hasCredential, false);

    const del = await adapter.deleteVaultCredential!('win-pc-1');
    assert.equal(del.ok, false);

    const br = await adapter.controlPlaneRequest!({
      operation: 'update_presence',
      apiBaseUrl: 'https://jarvis.example.com',
      firebaseIdToken: 'fake-token',
      deviceId: 'win-pc-1',
    });
    assert.equal(br.ok, false);
    assert.equal(br.errorCode, 'NATIVE_VAULT_UNAVAILABLE');
  });

  // 6. Native broker transport keeps device credential strictly inside simulated native vault
  await test('6. [mocked broker] createNativeControlPlaneTransport pairs, rotates, claims, renews, completes, and revokes without exposing raw dc_ secret to JS', async () => {
    const db = await createMemoryDb();
    const supervisor = new TaskSupervisor();
    supervisor.init(db);
    const cp = new ControlPlaneEngine();
    cp.init(db, supervisor, { onlineWindowMs: 5_000 });

    const owner = 'fb:stage72-user';
    const nativeVault = new Map<string, string>(); // simulates Windows DPAPI inside Rust only
    let leakedToJs = false;

    const fakeNativeBroker: NativeBrokerCaller = {
      async controlPlaneRequest(req) {
        if (req.body && ('deviceCredential' in req.body || 'device_credential' in req.body)) {
          throw new Error('JS must never pass deviceCredential to native broker!');
        }
        const deviceId = req.deviceId;
        const vaultCred = nativeVault.get(deviceId);

        const wrap = (
          res: { ok: boolean; status: number; errorCode?: string; error?: string; data?: unknown },
          opts?: { capture?: boolean; deleteOnOk?: boolean }
        ) => {
          let storedInVault = false;
          let vaultDeleted = false;
          const payload =
            res.data && typeof res.data === 'object' ? { ...(res.data as Record<string, unknown>) } : {};
          if (res.ok && opts?.capture && typeof payload.deviceCredential === 'string') {
            nativeVault.set(deviceId, payload.deviceCredential);
            delete payload.deviceCredential; // NEVER returned to JS!
            storedInVault = true;
          }
          if (res.ok && opts?.deleteOnOk) {
            vaultDeleted = nativeVault.delete(deviceId);
          }
          if (!res.ok && res.errorCode === 'DEVICE_REVOKED') {
            vaultDeleted = nativeVault.delete(deviceId);
          }
          if (JSON.stringify(payload).includes('dc_')) {
            leakedToJs = true;
          }
          return {
            ok: res.ok,
            status: res.status,
            storedInVault,
            vaultDeleted,
            errorCode: res.errorCode ?? null,
            error: res.error ?? null,
            data: payload,
          };
        };

        switch (req.operation) {
          case 'register_device':
            return wrap(
              cp.registerDevice(owner, {
                deviceId,
                deviceType: (req.body?.deviceType as 'windows') || 'windows',
                displayName: String(req.body?.displayName || 'Win PC'),
                appVersion: String(req.body?.appVersion || '1.7.2'),
                capabilities: (req.body?.capabilities as never[]) || [],
                deviceCredential: vaultCred,
              }),
              { capture: true }
            );
          case 'rotate_credential':
            return wrap(cp.rotateDeviceCredential(owner, deviceId, String(req.body?.reason || '')), {
              capture: true,
            });
          case 'revoke_device':
            return wrap(cp.revokeDevice(owner, deviceId, { reason: String(req.body?.reason || '') }), {
              deleteOnOk: true,
            });
          case 'update_presence':
            return wrap(
              cp.updateDevicePresence(owner, deviceId, {
                online: req.body?.online === true,
                deviceCredential: vaultCred,
              })
            );
          case 'list_tasks': {
            const list = cp.listTasks(owner, {
              targetDeviceId: deviceId,
              state: req.stateFilter as never,
              limit: req.limit,
            });
            return wrap({ ...list, data: { tasks: list.data ?? [] } });
          }
          case 'claim_task':
            return wrap(
              cp.claimTask(owner, req.taskId || '', {
                deviceId,
                deviceCredential: vaultCred,
                leaseDurationMs: Number(req.body?.leaseDurationMs) || 30_000,
              })
            );
          case 'renew_lease':
            return wrap(
              cp.renewLease(owner, req.taskId || '', {
                deviceId,
                deviceCredential: vaultCred,
                leaseToken: String(req.body?.leaseToken || ''),
                leaseDurationMs: Number(req.body?.leaseDurationMs) || 30_000,
              })
            );
          case 'ack_task': {
            if (req.body?.attachSupervisor === true) {
              cp.attachClaimedTaskToSupervisor(
                owner,
                req.taskId || '',
                deviceId,
                String(req.body?.leaseToken || ''),
                Date.now(),
                vaultCred
              );
            }
            const ack = cp.acknowledgeTask(owner, req.taskId || '', {
              deviceId,
              deviceCredential: vaultCred,
              leaseToken: String(req.body?.leaseToken || ''),
            });
            return wrap({ ...ack, data: { task: ack.data } });
          }
          case 'update_progress': {
            const upd = cp.updateTaskProgress(owner, req.taskId || '', {
              ...(req.body as object),
              deviceId,
              deviceCredential: vaultCred,
              leaseToken: String(req.body?.leaseToken || ''),
            } as never);
            return wrap({ ...upd, data: { task: upd.data } });
          }
          default:
            return {
              ok: false,
              status: 400,
              storedInVault: false,
              vaultDeleted: false,
              errorCode: 'DISALLOWED_OPERATION',
              error: 'Unsupported op',
              data: null,
            };
        }
      },
    };

    const transport = createNativeControlPlaneTransport({
      adapter: fakeNativeBroker,
      apiBaseUrl: 'https://jarvis.example.com',
      deviceId: 'win-dpapi-1',
      getFirebaseIdToken: async () => 'valid-firebase-id-token',
    });

    // Provision -> credential stored in native vault, never returned to JS
    const paired = await transport.registerOrPair({
      deviceId: 'win-dpapi-1',
      deviceType: 'windows',
      displayName: 'Win DPAPI PC',
      appVersion: '1.7.2',
      capabilities: ['desktop.input', 'task.approval_local'],
    });
    assert.equal(paired.storedInVault, true);
    assert.equal(nativeVault.has('win-dpapi-1'), true);
    assert.equal('deviceCredential' in paired, false);
    const initialSecret = nativeVault.get('win-dpapi-1')!;

    // Rotate -> vault holds new secret, JS still receives no raw credential
    const rotated = await transport.rotateAndStore('Scheduled rotation');
    assert.equal(rotated.storedInVault, true);
    assert.notEqual(nativeVault.get('win-dpapi-1'), initialSecret);

    // Queue a task and execute via CloudTaskReceiver with empty JS credential
    const created = cp.createTask(owner, {
      createdByDeviceId: 'win-dpapi-1',
      targetDeviceId: 'win-dpapi-1',
      taskType: 'desktop.action_batch',
      payload: { actions: [{ type: 'wait', ms: 10 }] },
    });
    assert.equal(created.ok, true);

    let approvalAsked = false;
    const receiver = new CloudTaskReceiver({
      deviceId: 'win-dpapi-1',
      deviceCredential: '', // deliberately empty: native broker owns the credential
      transport,
      pollIntervalMs: 50,
      leaseDurationMs: 2_000,
      requestLocalApproval: async () => {
        approvalAsked = true;
        return true;
      },
      runLocalTask: async () => ({ ok: true, summary: 'Native broker executed approved batch.' }),
    });
    receiver.start();
    await new Promise((r) => setTimeout(r, 350));
    receiver.stop();

    assert.equal(approvalAsked, true);
    assert.equal(cp.getTask(owner, created.data!.taskId).data?.state, 'COMPLETED');

    // Revoke -> native vault blob deleted immediately, subsequent presence fails closed
    const revoked = await transport.revokeAndClear('Lost laptop');
    assert.equal(revoked.vaultDeleted, true);
    assert.equal(nativeVault.has('win-dpapi-1'), false);

    await assert.rejects(
      () => transport.updatePresence('win-dpapi-1', '', true),
      (err: unknown) => err instanceof ControlPlaneApiError && err.errorCode === 'DEVICE_REVOKED'
    );
    assert.equal(leakedToJs, false, 'Device credential must never leak to JavaScript payloads');
  });

  // 7. Windows validation script integrity check
  await test('7. [static script] windows_stage6_validation.ps1 covers Stage 7.2 checks and never fakes Windows PASS', () => {
    const ps1 = fs.readFileSync(path.resolve('scripts/windows_stage6_validation.ps1'), 'utf8');
    assert.ok(ps1.includes('dpapi_vault'));
    assert.ok(ps1.includes('dpapi_revoke'));
    assert.ok(ps1.includes('tauri_ipc_auth'));
    assert.ok(ps1.includes('cloud_receiver_live'));
    assert.ok(ps1.includes('stage7_node_tests'));
    assert.ok(ps1.includes('CRYPTPROTECT_LOCAL_MACHINE'));
    assert.ok(ps1.includes('dpapi_roundtrip_rotation_and_delete_on_windows'));
    assert.ok(ps1.includes('if ($env:OS -ne "Windows_NT")'));
  });

  console.log(`\nStage 7.2 Native Credential Security Summary: ${passed} PASS, 0 FAIL, 0 NOT RUN (Linux-executable checks)`);
  console.log('NOT RUN (requires actual Windows 10/11 laptop): rustc/cargo Windows compilation, live DPAPI CurrentUser encrypt/decrypt/entropy/delete, WinHTTP TLS request broker, Tauri IPC live attack check, named-pipe SDDL/SID, SendInput, Job Objects, sleep/resume, NSIS installer.');
}

run().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});
