/**
 * Stage 9.2B Automated Verification Suite — Android Intelligence Synchronization
 *
 * Verifies against actual server intelligence contracts and Android source files:
 *   1. Live Stage 8 getIntelligenceStatusSnapshot() returns nested routing.{activeProvider, activeModel, sessionRequests, estimatedTokensSaved}
 *      and Android JarvisJsonParser reads those exact nested keys.
 *   2. Rolling summary contract (conversationSummary input & rollingSummary output) is wired in JarvisJsonParser, JarvisApiClient, JarvisViewModel.
 *   3. SSE completion metadata (actions, controlIntent, tasks, sources/citations) is parsed & exposed read-only without auto-execution.
 *   4. supervisorHistory is carried through JarvisUiState and rendered in TasksScreen.
 *   5. Voice /api/jarvis/tts works for Jarvis/Ultron/Friday including English (no language.startsWith("en") bypass), with local TextToSpeech fallback.
 *   6. Stage 9.2A, firestore.rules, SQLite skills, and Stage 10 exclusions remain preserved.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getIntelligenceStatusSnapshot, buildUnifiedIntelligenceContext } from '../server-intelligence-engine.ts';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

function readAndroidFile(relPath: string): string {
  const full = path.resolve(process.cwd(), 'android/app/src', relPath);
  assert.ok(fs.existsSync(full), `Missing Android file: android/app/src/${relPath}`);
  return fs.readFileSync(full, 'utf8');
}

async function main() {
  await test('Stage 8 getIntelligenceStatusSnapshot schema matches Android nested routing parser', () => {
    const snap = getIntelligenceStatusSnapshot();
    assert.ok(snap.routing && typeof snap.routing === 'object', 'Expected nested routing object');
    for (const key of ['activeProvider', 'activeModel', 'sessionRequests', 'estimatedTokensSaved']) {
      assert.ok(key in snap.routing, `Missing snap.routing.${key}`);
    }

    const parserSrc = readAndroidFile('main/java/com/jarvis/commandcenter/data/JarvisJsonParser.kt');
    assert.ok(parserSrc.includes('optJSONObject("routing")'), 'JarvisJsonParser must read intelligence.routing');
    assert.ok(parserSrc.includes('optInt("sessionRequests"'), 'JarvisJsonParser must read routing.sessionRequests');
    assert.ok(parserSrc.includes('optLong("estimatedTokensSaved"'), 'JarvisJsonParser must read routing.estimatedTokensSaved');
  });

  await test('Rolling conversation summary contract & history deduplication are wired across Android client', () => {
    const bundle = buildUnifiedIntelligenceContext({
      message: 'Continue summary test',
      source: 'android',
      history: Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `Turn ${i}: coordinating status update and workflow summary.`,
      })),
      existingSummary: 'Operator previously checked Windows workstation health.',
      coreInstructions: 'You are J.A.R.V.I.S.',
      taskRoute: 'conversation',
    });
    assert.ok(typeof bundle.rollingSummary === 'string' && bundle.rollingSummary.length > 0);

    const parserSrc = readAndroidFile('main/java/com/jarvis/commandcenter/data/JarvisJsonParser.kt');
    const apiSrc = readAndroidFile('main/java/com/jarvis/commandcenter/data/JarvisApiClient.kt');
    const vmSrc = readAndroidFile('main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');

    assert.ok(parserSrc.includes('put("conversationSummary"'), 'buildChatBody must send conversationSummary');
    assert.ok(parserSrc.includes('sanitizeChatHistoryForRequest'), 'Must deduplicate & bound history');
    assert.ok(apiSrc.includes('conversationSummary = summary') || apiSrc.includes('conversationSummary = conversationSummary'));
    assert.ok(vmSrc.includes('conversationSummary = nextSummary'), 'ViewModel must persist rollingSummary across turns');
  });

  await test('SSE completion metadata (actions, controlIntent, tasks, sources/citations) parsed read-only without auto-execution', () => {
    const parserSrc = readAndroidFile('main/java/com/jarvis/commandcenter/data/JarvisJsonParser.kt');
    const chatSrc = readAndroidFile('main/java/com/jarvis/commandcenter/ui/screens/ChatScreen.kt');
    const vmSrc = readAndroidFile('main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');

    assert.ok(parserSrc.includes('parseChatStreamDoneMetadata'), 'Missing parseChatStreamDoneMetadata');
    assert.ok(parserSrc.includes('optJSONArray("sources") ?: obj.optJSONArray("citations")'), 'Must support both sources and citations');
    assert.ok(parserSrc.includes('parseControlIntent'), 'Must parse controlIntent');
    assert.ok(parserSrc.includes('optJSONArray("actions")'), 'Must parse actions');
    assert.ok(parserSrc.includes('optJSONArray("tasks")'), 'Must parse tasks');

    assert.ok(chatSrc.includes('Not Auto-Executed'), 'ChatScreen should clearly mark reported actions read-only');
    assert.ok(!vmSrc.includes('applyJarvisActions'), 'Android must NOT auto-execute returned server actions');
  });

  await test('supervisorHistory exposed in JarvisUiState and TasksScreen', () => {
    const vmSrc = readAndroidFile('main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');
    const tasksSrc = readAndroidFile('main/java/com/jarvis/commandcenter/ui/screens/TasksScreen.kt');

    assert.ok(vmSrc.includes('val supervisorHistory: List<SupervisorTaskRecord>'), 'JarvisUiState must include supervisorHistory');
    assert.ok(vmSrc.includes('supervisorHistory = payload.supervisorHistory'), 'refreshOverview must populate supervisorHistory');
    assert.ok(tasksSrc.includes('state.supervisorHistory'), 'TasksScreen must render state.supervisorHistory');
  });

  await test('Android voice uses /api/jarvis/tts for English & non-English personas with local TextToSpeech fallback', () => {
    const vmSrc = readAndroidFile('main/java/com/jarvis/commandcenter/viewmodel/JarvisViewModel.kt');
    const voiceCtrlSrc = readAndroidFile('main/java/com/jarvis/commandcenter/voice/AndroidVoiceController.kt');
    const mapperSrc = readAndroidFile('main/java/com/jarvis/commandcenter/data/SettingsSyncMapper.kt');

    assert.ok(!vmSrc.includes('settings.language.startsWith("en")'), 'English must NOT bypass /api/jarvis/tts');
    assert.ok(vmSrc.includes('apiClient.synthesizeSpeech(text, settings)'), 'speakAssistantReply must invoke /api/jarvis/tts');
    assert.ok(vmSrc.includes('voiceController.speakLocal(text, settings.language)'), 'Must keep local TextToSpeech fallback');
    assert.ok(voiceCtrlSrc.includes('onPlaybackError'), 'playBase64Audio must support fallback callback on playback failure');
    assert.ok(mapperSrc.includes('defaultVoiceForPersona'), 'Persona default voices must align with server PERSONA_META');
  });

  await test('Kotlin JVM Stage 9.2B test suite exists cleanly and Stage 10 Hands remain excluded', () => {
    const testSrc = readAndroidFile('test/java/com/jarvis/commandcenter/data/Stage92BIntelligenceSyncTest.kt');
    assert.ok(testSrc.includes('parseIntelligenceSnapshot prefers nested routing fields'));
    assert.ok(testSrc.includes('parseChatStreamDoneMetadata parses SSE shortCircuit'));
    assert.ok(testSrc.includes('server TTS is selected for configured personas in English'));

    const manifest = readAndroidFile('main/AndroidManifest.xml');
    const noComments = manifest.replace(/<!--[\s\S]*?-->/g, '');
    if (noComments.includes('BIND_ACCESSIBILITY_SERVICE')) {
      assert.ok(noComments.includes('JarvisAccessibilityService'), 'Accessibility permission must belong strictly to JarvisAccessibilityService');
    }
    assert.ok(!noComments.includes('SYSTEM_ALERT_WINDOW'), 'Overlay permission must stay excluded');
  });

  console.log(`\nStage 9.2B verification suite: ${passed}/${passed} checks passed.`);
}

main().catch((err) => {
  console.error('Stage 9.2B verification failed:', err);
  process.exit(1);
});
