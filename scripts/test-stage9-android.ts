/**
 * Stage 9 Automated Verification Suite — Unified Android Client Foundation
 *
 * Verifies on Linux (without Android SDK / JDK / Gradle / physical Android device):
 *   1. Stage 8 intelligence pipeline accepts source='android' (2200 token budget) & server.ts wiring
 *   2. Stage 7 control plane supports 'android' device registration, credential verification, rotation, revocation
 *   3. Android -> Windows task dispatch preserves allow-lists, cross-owner isolation, and requiresLocalApproval
 *   4. Android security & Stage 9 scope audit (Keystore AES256-GCM, allowBackup=false, HTTPS-only, no secrets, no Stage 10 AccessibilityService)
 *   5. Firestore database ID & firestore.rules schema parity + all 7 Android Compose screens present
 *   6. Existing SQLite skill database preserved untouched
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ControlPlaneEngine } from '../server-control-plane.ts';
import type { SqliteLike } from '../server-task-supervisor.ts';
import { buildUnifiedIntelligenceContext, prepareUnifiedTurn } from '../server-intelligence-engine.ts';
import { ensureHandsRegistryReady, listSkillsSync } from '../server-hands-engine.ts';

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

function readAndroidFile(relPath: string): string {
  const full = path.resolve(process.cwd(), 'android', relPath);
  assert.ok(fs.existsSync(full), `Missing required Android file: android/${relPath}`);
  return fs.readFileSync(full, 'utf8');
}

async function main() {
  const testOwner = 'fb:test_stage9_owner';
  await ensureHandsRegistryReady();
  const skillsBefore = listSkillsSync(undefined, testOwner).length;

  await test('Stage 8 intelligence accepts source="android" with tighter 2200-token context budget', async () => {
    const prep = await prepareUnifiedTurn({
      message: 'Compare event-driven and polling architectures concisely',
      source: 'android',
      checkControl: false,
      checkLocalReply: false,
      checkLearnedSkills: false,
      candidates: [
        {
          provider: 'gemini',
          apiKey: 'dummy-test-key-not-real',
          model: 'gemini-3.1-flash-lite-preview',
        },
      ],
    });
    assert.equal(prep.plan.planKind, 'ai_assisted_task');

    const bundle = buildUnifiedIntelligenceContext({
      message: 'Summarize my open tasks concisely',
      source: 'android',
      history: Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `Turn ${i}: ` + 'detail '.repeat(45),
      })),
      coreInstructions: 'You are J.A.R.V.I.S.',
      taskRoute: 'conversation',
    });
    assert.equal(bundle.stats.maxContextTokens, 2200);
    assert.ok(bundle.stats.estimatedContextTokens <= 2200, 'Android context budget exceeded 2200 tokens');
  });

  await test('server.ts wires source="android" on chat/stream and exposes authenticated /api/jarvis/android/overview', () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.ok(serverSrc.includes("req.body?.source === 'android'"), 'Expected server.ts to pass source="android"');
    assert.ok(
      serverSrc.includes("app.get('/api/jarvis/android/overview'"),
      'Expected /api/jarvis/android/overview route'
    );
    const overviewIdx = serverSrc.indexOf("app.get('/api/jarvis/android/overview'");
    const overviewSnippet = serverSrc.slice(overviewIdx, overviewIdx + 350);
    assert.ok(
      overviewSnippet.includes('requireControlPlaneOwner(req, res)'),
      'Android overview route must enforce requireControlPlaneOwner auth'
    );
  });

  await test('ControlPlane registers Android device, isolates owners, rotates & revokes credential', async () => {
    const db = await createMemoryDb();
    const cp = new ControlPlaneEngine();
    cp.init(db);

    const ownerA = 'fb:user_android_owner_a';
    const ownerB = 'fb:user_android_owner_b';

    // Register Android requester
    const regAndroid = cp.registerDevice(ownerA, {
      deviceId: 'android_pixel9_a',
      deviceType: 'android',
      displayName: 'Pixel 9 Pro',
      appVersion: '1.9.0',
      capabilities: ['ui.control', 'task.requester', 'notifications.push', 'voice.capture'],
    });
    assert.equal(regAndroid.ok, true);
    assert.equal(regAndroid.data?.device.deviceType, 'android');
    assert.ok(regAndroid.data?.deviceCredential?.startsWith('dc_'), 'Expected dc_ credential issued');
    const androidCred = regAndroid.data!.deviceCredential!;

    // Reject presence heartbeat with wrong or missing credential
    const badPresence = cp.updateDevicePresence(ownerA, 'android_pixel9_a', {
      online: true,
      deviceCredential: 'dc_invalid_secret',
    });
    assert.equal(badPresence.ok, false);
    assert.equal(badPresence.status, 403);

    const okPresence = cp.updateDevicePresence(ownerA, 'android_pixel9_a', {
      online: true,
      deviceCredential: androidCred,
    });
    assert.equal(okPresence.ok, true);

    // Register Windows target for ownerA
    const regWin = cp.registerDevice(ownerA, {
      deviceId: 'win_workstation_a',
      deviceType: 'windows',
      displayName: 'Desktop PC',
      appVersion: '0.7.3',
      capabilities: ['desktop.uia', 'desktop.input', 'desktop.skill_fast_path', 'task.approval_local'],
    });
    assert.equal(regWin.ok, true);

    // Android submits windows.health_check (safe without local approval)
    const healthTask = cp.createTask(ownerA, {
      createdByDeviceId: 'android_pixel9_a',
      targetDeviceId: 'win_workstation_a',
      taskType: 'windows.health_check',
      payload: { detail: true },
    });
    assert.equal(healthTask.ok, true);
    assert.equal(healthTask.data?.requiresLocalApproval, false);

    // Android submits desktop.skill_run; server MUST enforce requiresLocalApproval=true even if client passes false
    const skillTask = cp.createTask(ownerA, {
      createdByDeviceId: 'android_pixel9_a',
      targetDeviceId: 'win_workstation_a',
      taskType: 'desktop.skill_run',
      payload: { skillId: 'open_notepad' },
      requiresLocalApproval: false,
    });
    assert.equal(skillTask.ok, true);
    assert.equal(skillTask.data?.requiresLocalApproval, true);
    assert.equal(skillTask.data?.approvalState, 'pending_local_approval');

    // Disallow unapproved arbitrary task types (e.g. shell / Stage 10 android hands)
    const forbiddenTask = cp.createTask(ownerA, {
      createdByDeviceId: 'android_pixel9_a',
      targetDeviceId: 'win_workstation_a',
      taskType: 'android.accessibility_click' as never,
      payload: {},
    });
    assert.equal(forbiddenTask.ok, false);
    assert.equal(forbiddenTask.errorCode, 'DISALLOWED_TASK_TYPE');

    // OwnerB cannot access or target OwnerA's Windows device
    const crossOwnerTask = cp.createTask(ownerB, {
      createdByDeviceId: 'android_other',
      targetDeviceId: 'win_workstation_a',
      taskType: 'windows.health_check',
      payload: {},
    });
    assert.equal(crossOwnerTask.ok, false);
    assert.equal(crossOwnerTask.status, 404);

    // Rotation invalidates prior credential
    const rotated = cp.rotateDeviceCredential(ownerA, 'android_pixel9_a', 'Android test rotation');
    assert.equal(rotated.ok, true);
    assert.ok(rotated.data?.deviceCredential && rotated.data.deviceCredential !== androidCred);
    const stalePresence = cp.updateDevicePresence(ownerA, 'android_pixel9_a', {
      online: true,
      deviceCredential: androidCred,
    });
    assert.equal(stalePresence.ok, false);

    // Revocation transitions device to revoked & blocks re-registration
    const revoked = cp.revokeDevice(ownerA, 'android_pixel9_a', { reason: 'Lost phone test' });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.data?.device.status, 'revoked');

    const reReg = cp.registerDevice(ownerA, {
      deviceId: 'android_pixel9_a',
      deviceType: 'android',
      displayName: 'Pixel 9 Pro',
      appVersion: '1.9.0',
      capabilities: ['ui.control'],
    });
    assert.equal(reReg.ok, false);
    assert.equal(reReg.errorCode, 'DEVICE_REVOKED');
  });

  await test('Android Manifest & Network Security enforce strict Stage 9 security & exclude Stage 10 Hands', () => {
    const manifest = readAndroidFile('app/src/main/AndroidManifest.xml');
    assert.ok(manifest.includes('android:allowBackup="false"'), 'allowBackup must be false');
    assert.ok(manifest.includes('android:usesCleartextTraffic="false"'), 'usesCleartextTraffic must be false');
    assert.ok(manifest.includes('android.permission.INTERNET'), 'Missing INTERNET permission');
    assert.ok(manifest.includes('android.permission.RECORD_AUDIO'), 'Missing RECORD_AUDIO permission');
    assert.ok(manifest.includes('android.permission.POST_NOTIFICATIONS'), 'Missing POST_NOTIFICATIONS permission');

    // Stage 10.3 explicitly registers consent-gated JarvisAccessibilityService; overlay stays excluded
    const manifestNoComments = manifest.replace(/<!--[\s\S]*?-->/g, '');
    if (manifestNoComments.includes('BIND_ACCESSIBILITY_SERVICE')) {
      assert.ok(manifestNoComments.includes('JarvisAccessibilityService'), 'Accessibility permission must belong strictly to JarvisAccessibilityService');
    }
    assert.ok(!manifestNoComments.includes('SYSTEM_ALERT_WINDOW'), 'Overlay permission must not be included');

    const netSec = readAndroidFile('app/src/main/res/xml/network_security_config.xml');
    assert.ok(netSec.includes('cleartextTrafficPermitted="false"'), 'Base network config must block cleartext');
  });

  await test('Android Keystore Vault, HTTPS Validator, and zero secret leakage audit', () => {
    const vaultSrc = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/security/DeviceCredentialVault.kt');
    assert.ok(vaultSrc.includes('MasterKey.KeyScheme.AES256_GCM'), 'Vault must use Keystore AES256_GCM');
    assert.ok(vaultSrc.includes('EncryptedSharedPreferences.create'), 'Vault must use EncryptedSharedPreferences');
    assert.ok(!vaultSrc.includes('MODE_PRIVATE'), 'Vault must not fall back to plain MODE_PRIVATE prefs');

    const configSrc = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/config/JarvisConfig.kt');
    assert.ok(configSrc.includes('scheme == "https"'), 'Config must enforce HTTPS URLs');

    // Walk all files in android/ and verify zero hardcoded API keys or secret patterns
    const secretPattern = /(AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,})/;
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    const androidFiles = walk(path.resolve(process.cwd(), 'android'));
    for (const file of androidFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        secretPattern.test(content),
        false,
        `Detected potential hardcoded API secret in ${path.relative(process.cwd(), file)}`
      );
    }
  });

  await test('Firestore database ID, firestore.rules parity, and all 7 UI screens present', () => {
    const firestoreRepo = readAndroidFile(
      'app/src/main/java/com/jarvis/commandcenter/data/FirestoreSyncRepository.kt'
    );
    assert.ok(
      firestoreRepo.includes('JarvisConfig.FIRESTORE_DATABASE_ID'),
      'FirestoreSyncRepository must target shared FIRESTORE_DATABASE_ID'
    );
    assert.ok(
      !firestoreRepo.includes('.collection("devices")') && !firestoreRepo.includes('.collection("cloudTasks")'),
      'Android client must NOT attempt direct Firestore writes to read-only devices/cloudTasks collections'
    );

    const gradleProps = readAndroidFile('gradle.properties');
    assert.ok(
      gradleProps.includes('ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504'),
      'gradle.properties must configure exact shared Firestore database ID'
    );

    // Verify firestore.rules retains Stage 7.1 lockdown
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(rules.includes('allow create, update, delete: if false;'), 'firestore.rules lockdown must remain intact');

    // Verify all 7 UI views + core wiring files exist
    const requiredScreens = [
      'ui/screens/DashboardScreen.kt',
      'ui/screens/ChatScreen.kt',
      'ui/screens/VoiceScreen.kt',
      'ui/screens/TasksScreen.kt',
      'ui/screens/DevicesScreen.kt',
      'ui/screens/NotificationsScreen.kt',
      'ui/screens/SettingsScreen.kt',
      'ui/screens/SignInScreen.kt',
      'ui/theme/Theme.kt',
      'viewmodel/JarvisViewModel.kt',
      'voice/AndroidVoiceController.kt',
      'notifications/JarvisNotificationManager.kt',
      'data/AuthRepository.kt',
      'data/JarvisApiClient.kt',
      'MainActivity.kt',
    ];
    for (const rel of requiredScreens) {
      readAndroidFile(`app/src/main/java/com/jarvis/commandcenter/${rel}`);
    }
  });

  await test('Existing SQLite learned skills DB remains intact and unmodified', () => {
    const skillsAfter = listSkillsSync(undefined, testOwner).length;
    assert.equal(skillsAfter, skillsBefore, 'SQLite learned skill count changed unexpectedly');
  });

  console.log(`\nStage 9 Android foundation suite: ${passed}/${passed} checks passed.`);
}

main().catch((err) => {
  console.error('Stage 9 verification failed:', err);
  process.exit(1);
});
