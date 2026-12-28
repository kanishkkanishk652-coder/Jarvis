/**
 * Stage 7.3 Automated Verification — Production Windows Installer & First-Run Experience
 *
 * Verifies config parity, NSIS upgrade/uninstall safety hooks, zero new dependencies,
 * IPC command allow-list parity, FirstRunWizard pure logic, and credential isolation.
 * Explicitly reports Windows-only runtime checks as NOT RUN on Linux.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIRST_RUN_APP_VERSION,
  FIRST_RUN_STORAGE_KEY,
  shouldAutoOpenFirstRunWizard,
  WIZARD_STEPS,
} from '../src/components/FirstRunWizard';
import { NATIVE_DESKTOP_EXTENDED_COMMANDS } from '../src/lib/desktopExecutionProvider';
import { ALLOWED_IPC_COMMANDS } from '../src/lib/nativeIpcProtocol';

const ROOT = process.cwd();
let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${name}: ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

function readText(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

// 1. Version parity across Cargo.toml, tauri.conf.json, and FirstRunWizard
test('Version parity is locked at 0.7.3 across Rust, Tauri, and UI wizard', () => {
  const conf = JSON.parse(readText('src-tauri/tauri.conf.json'));
  const cargo = readText('src-tauri/Cargo.toml');
  assert.equal(conf.version, '0.7.3');
  assert.match(cargo, /^version\s*=\s*"0\.7\.3"/m);
  assert.equal(FIRST_RUN_APP_VERSION, '0.7.3');
});

// 2. Security invariants preserved in tauri.conf.json & capabilities/default.json
test('Tauri security settings and least-privilege capabilities are intact', () => {
  const conf = JSON.parse(readText('src-tauri/tauri.conf.json'));
  const cap = JSON.parse(readText('src-tauri/capabilities/default.json'));
  assert.equal(conf.app.withGlobalTauri, false);
  assert.ok(String(conf.app.security.csp).includes("frame-ancestors 'none'"));
  assert.deepEqual(cap.permissions, ['core:default']);
  assert.equal(conf.bundle.windows.allowDowngrades, false);
  assert.equal(conf.bundle.windows.webviewInstallMode?.type, 'embedBootstrapper');
  assert.equal(conf.bundle.windows.nsis?.installMode, 'currentUser');
  assert.equal(conf.bundle.windows.nsis?.installerHooks, './nsis/installer-hooks.nsh');
});

// 3. bundle.resources never ships or overwrites user data
test('Installer bundles read-only bridge scripts and never bundles user data', () => {
  const conf = JSON.parse(readText('src-tauri/tauri.conf.json'));
  const resources: string[] = Array.isArray(conf.bundle.resources) ? conf.bundle.resources : [];
  assert.ok(resources.some((r) => r.includes('jarvis_hands_bridge.py')));
  assert.ok(resources.some((r) => r.includes('windows_uia_events_validation.py')));
  assert.ok(!resources.some((r) => r.includes('jarvis_skills.db') || r.includes('device_vault')));
});

// 4. NSIS hooks preserve user data on upgrade and default uninstall prompt to No
test('NSIS hooks protect user data on upgrade, silent uninstall, and default prompt', () => {
  const hooks = readText('src-tauri/nsis/installer-hooks.nsh');
  assert.match(hooks, /NSIS_HOOK_PREINSTALL/);
  assert.match(hooks, /NSIS_HOOK_POSTINSTALL/);
  assert.match(hooks, /NSIS_HOOK_PREUNINSTALL/);
  assert.match(hooks, /previous_version\.txt/);
  assert.match(hooks, /installed_version\.txt/);
  assert.match(hooks, /\$UpdateMode/);
  assert.match(hooks, /IfSilent/);
  assert.match(hooks, /MB_DEFBUTTON2/);
  assert.match(hooks, /IDYES/);
  // Ensure hooks never unconditionally delete data before checking user confirmation
  assert.ok(hooks.indexOf('MB_DEFBUTTON2') < hooks.indexOf('RMDir /r "$LOCALAPPDATA\\JarvisCommandCenter\\device_vault"'));
});

// 5. Zero forbidden plugins or new Cargo crates introduced
test('Cargo.toml remains free of shell/fs plugins', () => {
  const cargo = readText('src-tauri/Cargo.toml');
  assert.ok(!cargo.includes('tauri-plugin-shell'));
  assert.ok(!cargo.includes('tauri-plugin-fs'));
});

// 6. Stage 7.3 IPC command parity across Rust and TypeScript
test('Stage 7.3 diagnostics and managed worker IPC commands match across Rust and TS', () => {
  const ipcProtocolRs = readText('src-tauri/src/ipc_protocol.rs');
  const ipcRs = readText('src-tauri/src/ipc.rs');
  const mainRs = readText('src-tauri/src/main.rs');
  for (const cmd of ['system_diagnostics', 'worker_start', 'worker_stop']) {
    assert.ok(ALLOWED_IPC_COMMANDS.has(cmd), `TS ALLOWED_IPC_COMMANDS missing ${cmd}`);
    assert.ok(ipcProtocolRs.includes(`"${cmd}"`), `Rust ALLOWED_IPC_COMMANDS missing ${cmd}`);
  }
  assert.equal(NATIVE_DESKTOP_EXTENDED_COMMANDS.systemDiagnostics, 'jarvis_desktop_system_diagnostics');
  assert.equal(NATIVE_DESKTOP_EXTENDED_COMMANDS.workerStart, 'jarvis_desktop_worker_start');
  assert.equal(NATIVE_DESKTOP_EXTENDED_COMMANDS.workerStop, 'jarvis_desktop_worker_stop');
  for (const fnName of [
    'jarvis_desktop_system_diagnostics',
    'jarvis_desktop_worker_start',
    'jarvis_desktop_worker_stop',
  ]) {
    assert.ok(ipcRs.includes(`pub fn ${fnName}`), `ipc.rs missing ${fnName}`);
    assert.ok(mainRs.includes(`ipc::${fnName}`), `main.rs missing ${fnName}`);
  }
  // All 3 commands must call verify_authenticated_call
  const diagIdx = ipcRs.indexOf('pub fn jarvis_desktop_system_diagnostics');
  const startIdx = ipcRs.indexOf('pub fn jarvis_desktop_worker_start');
  const stopIdx = ipcRs.indexOf('pub fn jarvis_desktop_worker_stop');
  assert.ok(ipcRs.slice(diagIdx, startIdx).includes('verify_authenticated_call("system_diagnostics"'));
  assert.ok(ipcRs.slice(startIdx, stopIdx).includes('verify_authenticated_call("worker_start"'));
  assert.ok(ipcRs.slice(stopIdx).includes('verify_authenticated_call("worker_stop"'));
});

// 7. Managed worker hardening in worker_lifecycle.rs
test('Managed worker uses CREATE_NO_WINDOW, Job Object, no shell, and bounded restarts', () => {
  const wl = readText('src-tauri/src/worker_lifecycle.rs');
  assert.ok(wl.includes('CREATE_NO_WINDOW'));
  assert.ok(wl.includes('attach_child_to_kill_on_close_job'));
  assert.ok(wl.includes('MAX_WORKER_RESTARTS'));
  assert.ok(wl.includes('"--named-pipe"'));
  assert.ok(!wl.includes('Command::new("cmd")'));
  assert.ok(!wl.includes('Command::new("powershell")'));
});

// 8. FirstRunWizard behavior & credential isolation
test('FirstRunWizard auto-opens only on first run in native desktop and stores no secrets', () => {
  assert.equal(shouldAutoOpenFirstRunWizard(false, false), false); // Web mode unchanged
  assert.equal(shouldAutoOpenFirstRunWizard(false, true), false);
  assert.equal(shouldAutoOpenFirstRunWizard(true, false), true); // Desktop first run
  assert.equal(shouldAutoOpenFirstRunWizard(true, true), false); // Already completed
  assert.equal(WIZARD_STEPS.length, 7);
  assert.equal(FIRST_RUN_STORAGE_KEY, 'jarvis_first_run_completed_v1');

  const wizardSrc = readText('src/components/FirstRunWizard.tsx');
  assert.ok(wizardSrc.includes('createNativeControlPlaneTransport'));
  assert.ok(!/sessionStorage\s*\.\s*(getItem|setItem|removeItem|clear)\b/.test(wizardSrc));
  assert.ok(!wizardSrc.includes('deviceCredential'));
  const setItemCalls = wizardSrc.match(/localStorage\.setItem\([^)]*\)/g) ?? [];
  assert.equal(setItemCalls.length, 1);
  assert.equal(setItemCalls[0], "localStorage.setItem(FIRST_RUN_STORAGE_KEY, 'true')");
});

// 9. Packaging script & documentation present
test('Windows packaging script, validation updates, and upgrade/rollback docs exist', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/build_windows_installer.ps1')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/WINDOWS_INSTALLER_AND_UPGRADES.md')));
  const valPs1 = readText('scripts/windows_stage6_validation.ps1');
  assert.ok(valPs1.includes('MB_DEFBUTTON2'));
  assert.ok(valPs1.includes('allowDowngrades'));
});

// 10. Existing user SQLite skills database remains untouched
test('Local data/jarvis_skills.db still exists and is non-empty', () => {
  const dbPath = path.join(ROOT, 'data/jarvis_skills.db');
  assert.ok(fs.existsSync(dbPath));
  assert.ok(fs.statSync(dbPath).size > 0);
});

console.log('');
console.log(`Stage 7.3 Linux Summary: ${passed} PASS, ${failed} FAIL`);
console.log('[NOT RUN] Windows NSIS installer compilation (requires Windows 10/11 + Rust + MSVC + Tauri CLI)');
console.log('[NOT RUN] Real WebView2 embedBootstrapper check on clean Windows VM');
console.log('[NOT RUN] Real managed Python worker launch + Job Object + named-pipe SDDL/SID check on Windows');
console.log('[NOT RUN] Real DPAPI CurrentUser registration + upgrade/uninstall preservation test on Windows');

if (failed > 0) process.exit(1);
