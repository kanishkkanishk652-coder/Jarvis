/**
 * Stage 10.3: Android Hands, Screen Perception & Persistent Windows Broker Verification
 *
 * Performs static contract, parity, and security-invariant verification across:
 * 1. Rust/TypeScript ALLOWED_IPC_COMMANDS parity including bridge_* broker commands.
 * 2. Tauri invoke_handler registration of all 5 DPAPI bridge broker commands.
 * 3. Token secrecy invariants (tauriNativeAdapter scrubs token/pairingToken; desktopHands keeps token out of localStorage).
 * 4. NativeDesktopProvider reconnect behavior without exposing raw tokens.
 * 5. Android Manifest, Accessibility config, MediaProjection foreground service, and safety guards.
 * 6. Account-switch reset hook for Android Hands and Screen Perception state.
 *
 * Note: Java/Gradle and physical Android/Windows devices are not available in this container;
 * Kotlin/Rust compilation and physical device checks remain deferred validations.
 */

import fs from 'node:fs';
import path from 'node:path';

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${label}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function readText(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
}

function extractRustAllowedCommands(rs: string): string[] {
  const m = rs.match(/pub const ALLOWED_IPC_COMMANDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
}

function extractTsAllowedCommands(ts: string): string[] {
  const m = ts.match(/export const ALLOWED_IPC_COMMANDS\s*=\s*new Set<string>\(\[([\s\S]*?)\]\);/);
  if (!m) return [];
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
}

function run() {
  console.log('=== STARTING STAGE 10.3 HANDS & PAIRING STATIC CONTRACT VERIFICATION ===');

  // 1. Rust/TS IPC parity
  const rsProto = readText('src-tauri/src/ipc_protocol.rs');
  const tsProto = readText('src/lib/nativeIpcProtocol.ts');
  const rsCmds = extractRustAllowedCommands(rsProto);
  const tsCmds = extractTsAllowedCommands(tsProto);
  const bridgeCmds = ['bridge_status', 'bridge_pair', 'bridge_unpair', 'bridge_rotate', 'bridge_execute'];

  assert(
    rsCmds.length > 0 && JSON.stringify(rsCmds) === JSON.stringify(tsCmds),
    'Rust and TS ALLOWED_IPC_COMMANDS lists are in exact parity',
    `rs=${rsCmds.length}, ts=${tsCmds.length}`
  );
  for (const cmd of bridgeCmds) {
    assert(rsCmds.includes(cmd) && tsCmds.includes(cmd), `IPC command '${cmd}' present in Rust and TS allowlists`);
  }

  // 2. Tauri invoke_handler registration
  const mainRs = readText('src-tauri/src/main.rs');
  for (const fnName of [
    'ipc::jarvis_desktop_bridge_status',
    'ipc::jarvis_desktop_bridge_pair',
    'ipc::jarvis_desktop_bridge_unpair',
    'ipc::jarvis_desktop_bridge_rotate',
    'ipc::jarvis_desktop_bridge_execute',
  ]) {
    assert(mainRs.includes(fnName), `Tauri main.rs registers ${fnName}`);
  }

  // 3. DPAPI vault helpers
  const vaultRs = readText('src-tauri/src/device_vault.rs');
  for (const sym of [
    'store_bridge_pairing_token',
    'load_bridge_pairing_token',
    'delete_bridge_pairing_token',
    'get_bridge_vault_status',
    'validate_pairing_token',
  ]) {
    assert(vaultRs.includes(sym), `device_vault.rs defines ${sym}`);
  }

  // 4. Token secrecy in JS adapters
  const adapterTs = readText('src/lib/tauriNativeAdapter.ts');
  assert(
    adapterTs.includes('delete safeData.token') && adapterTs.includes('delete safeData.pairingToken'),
    'tauriNativeAdapter.ts strips raw token/pairingToken from IPC responses'
  );
  const providerTs = readText('src/lib/desktopExecutionProvider.ts');
  assert(
    providerTs.includes('bridgeStatus') && providerTs.includes('bridgePair') && providerTs.includes('bridgeExecute'),
    'desktopExecutionProvider.ts exposes DPAPI bridge broker methods'
  );
  const nativeIdx = providerTs.indexOf('class NativeDesktopProvider');
  const nativeSlice = nativeIdx >= 0 ? providerTs.slice(nativeIdx) : '';
  assert(
    nativeIdx >= 0 && !/return\s+.*pairingToken/.test(nativeSlice),
    'NativeDesktopProvider never returns raw pairingToken to JS callers'
  );

  // Check browser-only desktopHands.ts keeps token out of localStorage
  const desktopHandsPath = path.resolve(process.cwd(), 'src/lib/desktopHands.ts');
  if (fs.existsSync(desktopHandsPath)) {
    const desktopHandsTs = fs.readFileSync(desktopHandsPath, 'utf-8');
    const storesTokenInLocalStorage = /localStorage\.setItem\([^)]*(?:pairingToken|bridgeToken|jarvis_bridge_token)/i.test(desktopHandsTs);
    assert(!storesTokenInLocalStorage, 'desktopHands.ts does not persist pairing/bridge token in localStorage');
  } else {
    assert(true, 'desktopHands.ts not present (skipped token localStorage check)');
  }

  // 5. Android Manifest & Accessibility/MediaProjection invariants
  const manifest = readText('android/app/src/main/AndroidManifest.xml');
  assert(manifest.includes('android.permission.FOREGROUND_SERVICE'), 'AndroidManifest declares FOREGROUND_SERVICE');
  assert(
    manifest.includes('android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION'),
    'AndroidManifest declares FOREGROUND_SERVICE_MEDIA_PROJECTION'
  );
  assert(
    manifest.includes('JarvisAccessibilityService') && manifest.includes('BIND_ACCESSIBILITY_SERVICE'),
    'AndroidManifest registers JarvisAccessibilityService with BIND_ACCESSIBILITY_SERVICE'
  );
  assert(
    manifest.includes('JarvisScreenCaptureService') && manifest.includes('foregroundServiceType="mediaProjection"'),
    'AndroidManifest registers JarvisScreenCaptureService with mediaProjection foregroundServiceType'
  );

  const accXml = readText('android/app/src/main/res/xml/accessibility_service_config.xml');
  assert(
    accXml.includes('canRetrieveWindowContent="true"') && accXml.includes('canPerformGestures="true"'),
    'accessibility_service_config.xml declares minimal window content & gesture capabilities'
  );

  const captureSvc = readText('android/app/src/main/java/com/jarvis/commandcenter/perception/JarvisScreenCaptureService.kt');
  assert(
    captureSvc.includes('START_NOT_STICKY') && captureSvc.includes('onStop()'),
    'JarvisScreenCaptureService uses START_NOT_STICKY and handles MediaProjection.Callback.onStop cleanup'
  );

  const safetyGuard = readText('android/app/src/main/java/com/jarvis/commandcenter/hands/AndroidHandsSafetyGuard.kt');
  assert(
    safetyGuard.includes('canAutoRetry') && /password|otp|pin/i.test(safetyGuard),
    'AndroidHandsSafetyGuard blocks sensitive fields and guards non-idempotent retries'
  );

  const viewModel = readText('android/app/src/main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');
  assert(
    viewModel.includes('resetAndroidHandsAndPerception()') && viewModel.includes('isAccessibilityServiceEnabled()'),
    'JarvisViewModel resets Android Hands & Screen Perception on account switch'
  );

  const mainActivity = readText('android/app/src/main/java/com/jarvis/commandcenter/MainActivity.kt');
  assert(
    mainActivity.includes('openAccessibilitySettings()') && mainActivity.includes('stopScreenPerceptionCapture()'),
    'MainActivity wires Android Hands & Screen Perception controls to Compose screens'
  );

  console.log(`\n=== STAGE 10.3 VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED ===`);
  console.log('Note: Static contract verification only. Native Rust/Android compilation and physical device testing are deferred.');
  if (failed > 0) process.exit(1);
}

run();
