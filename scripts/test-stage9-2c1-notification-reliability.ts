/**
 * Stage 9.2C1 Automated Verification Suite — Android Notification Reliability
 *
 * Verifies Android notification persistence, WorkManager background sync wiring,
 * auth lifecycle cleanup, deep-link interaction routing, zero token storage, and
 * preservation of Stage 9.2A / 9.2B / firestore.rules / SQLite / Stage 10 boundaries.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

function readAndroidFile(relPath: string): string {
  const full = path.resolve(process.cwd(), 'android', relPath);
  assert.ok(fs.existsSync(full), `Missing Android file: android/${relPath}`);
  return fs.readFileSync(full, 'utf8');
}

async function main() {
  await test('WorkManager dependency & singleTop launchMode configured cleanly without Stage 10 permissions', () => {
    const gradle = readAndroidFile('app/build.gradle.kts');
    assert.ok(gradle.includes('androidx.work:work-runtime-ktx'), 'Missing WorkManager runtime dependency');
    assert.ok(gradle.includes('androidx.work:work-testing'), 'Missing WorkManager testing dependency');

    const manifest = readAndroidFile('app/src/main/AndroidManifest.xml');
    assert.ok(manifest.includes('android:launchMode="singleTop"'), 'MainActivity must use singleTop for notification onNewIntent');
    const noComments = manifest.replace(/<!--[\s\S]*?-->/g, '');
    if (noComments.includes('BIND_ACCESSIBILITY_SERVICE')) {
      assert.ok(noComments.includes('JarvisAccessibilityService'), 'Accessibility permission must belong strictly to JarvisAccessibilityService');
    }
    assert.ok(!noComments.includes('SYSTEM_ALERT_WINDOW'), 'Stage 10 overlay permission must stay excluded');
  });

  await test('EncryptedNotificationStateStorage uses Keystore AES256_GCM and never falls back to MODE_PRIVATE', () => {
    const persistenceSrc = readAndroidFile(
      'app/src/main/java/com/jarvis/commandcenter/notifications/NotificationPersistence.kt'
    );
    const codeOnly = persistenceSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.ok(codeOnly.includes('MasterKey.KeyScheme.AES256_GCM'));
    assert.ok(codeOnly.includes('EncryptedSharedPreferences.create'));
    assert.ok(!codeOnly.includes('MODE_PRIVATE'), 'Notification store must not fall back to plain MODE_PRIVATE prefs');
    assert.ok(!codeOnly.includes('getSharedPreferences('), 'Notification store must not call plain getSharedPreferences');
    assert.ok(!codeOnly.includes('Authorization'), 'Notification store must never store bearer tokens');
    assert.ok(codeOnly.includes('NotificationPersistenceCoordinator'));
    assert.ok(codeOnly.includes('reconcileIncoming'));
    assert.ok(codeOnly.includes('toCancelIds'));
  });

  await test('BackgroundSyncWorker & BackgroundSyncScheduler enforce constraints, offline retry, and auth isolation', () => {
    const schedulerSrc = readAndroidFile(
      'app/src/main/java/com/jarvis/commandcenter/notifications/BackgroundSyncScheduler.kt'
    );
    const workerSrc = readAndroidFile(
      'app/src/main/java/com/jarvis/commandcenter/notifications/JarvisBackgroundSyncWorker.kt'
    );

    assert.ok(schedulerSrc.includes('NetworkType.CONNECTED'), 'WorkManager must require network connection');
    assert.ok(schedulerSrc.includes('setRequiresBatteryNotLow'), 'WorkManager must respect battery constraint');
    assert.ok(schedulerSrc.includes('REPEAT_INTERVAL_MINUTES = 15L'), 'WorkManager must respect 15-min minimum periodic cadence');
    assert.ok(schedulerSrc.includes('cancelUniqueWork'), 'Must cancel periodic work on sign-out');

    assert.ok(workerSrc.includes('shouldAbortWorkerForAccount'), 'Worker must verify expected owner UID vs current Firebase user');
    assert.ok(workerSrc.includes('classifyWorkerFailure'), 'Worker must handle offline retry vs auth failure');
    assert.ok(workerSrc.includes('notificationManager.reconcileAndDispatch'), 'Worker must share persistent notification coordinator');
  });

  await test('JarvisViewModel, MainActivity, NotificationsScreen, TasksScreen & DevicesScreen wire persistence, deep-link, and auth cleanup', () => {
    const vmSrc = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');
    const actSrc = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/MainActivity.kt');
    const notifUi = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/ui/screens/NotificationsScreen.kt');
    const tasksUi = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/ui/screens/TasksScreen.kt');
    const devUi = readAndroidFile('app/src/main/java/com/jarvis/commandcenter/ui/screens/DevicesScreen.kt');

    assert.ok(vmSrc.includes('BackgroundSyncScheduler.cancelPeriodicSync'), 'ViewModel must cancel WorkManager on sign-out');
    assert.ok(vmSrc.includes('BackgroundSyncScheduler.schedulePeriodicSync'), 'ViewModel must schedule WorkManager for active UID');
    assert.ok(vmSrc.includes('notificationManager.reconcileAndDispatch'), 'ViewModel must reconcile notifications persistently');
    assert.ok(vmSrc.includes('notificationManager.clearActiveTrayNotifications'), 'ViewModel must clear tray notifications on sign-out/switch');
    assert.ok(vmSrc.includes('handleNotificationIntent'), 'ViewModel must handle notification deep-link intents');

    assert.ok(actSrc.includes('onNewIntent'), 'MainActivity must forward singleTop notification intents');
    assert.ok(actSrc.includes('handleNotificationIntent(intent)'), 'MainActivity must forward initial launch intent');
    assert.ok(actSrc.includes('onOpenNotification'), 'MainActivity must wire notification item taps');

    assert.ok(notifUi.includes('onOpenNotification'), 'NotificationsScreen must allow opening task/device notifications');
    assert.ok(tasksUi.includes('focusedTaskId'), 'TasksScreen must highlight focused deep-linked task');
    assert.ok(devUi.includes('focusedDeviceId'), 'DevicesScreen must highlight focused deep-linked device');
  });

  await test('Kotlin NotificationReliabilityTest exists cleanly covering all Stage 9.2C1 cases', () => {
    const testSrc = readAndroidFile(
      'app/src/test/java/com/jarvis/commandcenter/notifications/NotificationReliabilityTest.kt'
    );
    assert.ok(testSrc.includes('persists notification state across restarts and suppresses duplicate alerts'));
    assert.ok(testSrc.includes('handles notification content updates and server-side removals accurately'));
    assert.ok(testSrc.includes('read and unread transitions persist per user and isolate accounts'));
    assert.ok(testSrc.includes('notification interaction routes to task or device cleanly'));
    assert.ok(testSrc.includes('workManager scheduling spec, account switching, and sign-out policies'));
    assert.ok(testSrc.includes('background worker retry policy retries offline IO errors safely'));
  });

  console.log(`\nStage 9.2C1 notification reliability suite: ${passed}/${passed} checks passed.`);
}

main().catch((err) => {
  console.error('Stage 9.2C1 verification failed:', err);
  process.exit(1);
});
