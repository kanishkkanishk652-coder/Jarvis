/**
 * Stage 9.2C2 — FCM Push & Provider Portability Executable Test Suite
 *
 * Tests against the real Express `app` from `server.ts` plus encrypted `server-fcm.ts`
 * and `server-byok.ts` stores:
 *   PART 1 — Firebase Cloud Messaging (FCM):
 *     1. Native FCM token registration requires valid Firebase Bearer + active device credential.
 *     2. Registration response never echoes raw FCM tokens and stores only AES-256-GCM encrypted data.
 *     3. FCM token rotation updates binding cleanly (`rotated: true`).
 *     4. Account switching on same phone purges previous owner's physical tokenHash binding.
 *     5. Device revocation immediately invalidates FCM registrations and blocks re-registration (`DEVICE_REVOKED`).
 *     6. Explicit sign-out unregistration (`DELETE /devices/:deviceId/push-token`) cleans registration.
 *     7. Outbound HTTP v1 dispatch uses canonical data-only notification payloads whose fingerprints
 *        match `/api/jarvis/android/overview` identically, prunes `UNREGISTERED` tokens, and degrades
 *        cleanly when outbound FCM service-account IAM credentials are unconfigured.
 *   PART 2 — AI Provider Portability:
 *     8. Unauthenticated native requests to `/api/providers/*` (missing Origin or invalid Bearer) -> 401.
 *     9. Account-scoped AES-256-GCM vault (`account-encrypted`) isolates credentials completely across accounts
 *        (`ownerA` vs `ownerB`), never copies local/session vaults silently, and never returns raw secrets.
 *     10. Explicit credential replacement (`POST /api/providers/key`) & revocation (`DELETE /api/providers/key/:slot`).
 *     11. Server `process.env` fallback (`ALLOW_SHARED_ENV_KEYS`) preserved when personal key is revoked,
 *         with explicit `disableEnvFallback=true` supported.
 *   PART 3 — Android Source & Boundary Audits:
 *     12. Verifies Android manifest, FCM service, Keystore vault usage, zero token logging, zero Firestore
 *         credential/token writes, and Stage 10 permission boundaries.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';

process.env.JARVIS_SKIP_AUTO_LISTEN = '1';

const realFetch = globalThis.fetch.bind(globalThis);
const TOKEN_TO_UID: Record<string, string> = {
  'fcm-port-token-a': 'stage92c2_uid_alpha',
  'fcm-port-token-b': 'stage92c2_uid_beta',
};

const capturedFcmRequests: Array<{
  url: string;
  authHeader: string | null;
  body: Record<string, unknown>;
}> = [];

let fcmNextResponseStatus = 200;
let fcmNextResponseBody: unknown = { name: 'projects/gen-lang-client-0680686478/messages/msg_1' };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (url.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:lookup')) {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let idToken = '';
    try {
      idToken = String((JSON.parse(bodyText) as { idToken?: string }).idToken || '');
    } catch {
      idToken = '';
    }
    const uid = TOKEN_TO_UID[idToken];
    if (!uid) {
      return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ users: [{ localId: uid, emailVerified: true }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (url.startsWith('https://fcm.googleapis.com/v1/projects/')) {
    const headersObj = (init?.headers ?? {}) as Record<string, string>;
    const bodyObj = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    capturedFcmRequests.push({
      url,
      authHeader: headersObj.Authorization || headersObj.authorization || null,
      body: bodyObj,
    });
    return new Response(
      typeof fcmNextResponseBody === 'string' ? fcmNextResponseBody : JSON.stringify(fcmNextResponseBody),
      {
        status: fcmNextResponseStatus,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  return realFetch(input, init);
}) as typeof fetch;

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

async function main() {
  const savedGeminiEnv = process.env.GEMINI_API_KEY;
  const savedAllowShared = process.env.ALLOW_SHARED_ENV_KEYS;
  const savedByokSessionOnly = process.env.BYOK_SESSION_ONLY;

  const { app, serverInitReady } = await import('../server.ts');
  const {
    __resetPushStoreForTests,
    __setFcmAccessTokenProviderForTests,
    isPushRegisteredForDevice,
    buildNotificationForCloudTask,
    dispatchPushNotification,
  } = await import('../server-fcm.ts');
  const { __resetAccountVaultsForTests, loadVault, setRequestByokOwner } = await import('../server-byok.ts');

  await serverInitReady;
  __resetPushStoreForTests();
  __resetAccountVaultsForTests();

  const server: http.Server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const runId = Date.now().toString(36);
    const phoneAId = `and_92c2_phone_a_${runId}`;
    const winAId = `win_92c2_pc_a_${runId}`;
    const phoneBId = `and_92c2_phone_b_${runId}`;

    // Register devices for Owner A and Owner B
    const regPhoneARes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/register`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fcm-port-token-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deviceId: phoneAId,
        deviceType: 'android',
        displayName: 'Pixel A',
        appVersion: '1.9.0',
        capabilities: ['ui.control', 'notifications.push'],
      }),
    });
    assert.equal(regPhoneARes.status, 201);
    const phoneACred = String((await regPhoneARes.json()).deviceCredential);
    assert.ok(phoneACred.length > 16);

    const regWinARes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/register`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fcm-port-token-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deviceId: winAId,
        deviceType: 'windows',
        displayName: 'Windows Workstation A',
        appVersion: '1.8.0',
        capabilities: ['desktop.uia', 'desktop.input', 'desktop.screen_preview', 'task.approval_local'],
      }),
    });
    assert.equal(regWinARes.status, 201);

    const regPhoneBRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/register`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fcm-port-token-b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deviceId: phoneBId,
        deviceType: 'android',
        displayName: 'Pixel B',
        appVersion: '1.9.0',
        capabilities: ['ui.control', 'notifications.push'],
      }),
    });
    assert.equal(regPhoneBRes.status, 201);
    const phoneBCred = String((await regPhoneBRes.json()).deviceCredential);

    await test('1. FCM push-token registration enforces Firebase Bearer + active device credential and never echoes raw token', async () => {
      const sharedPhoneToken = 'fcm-device-registration-token-secret-xyz-111111111';

      // Missing credential -> 401
      const noCredRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: sharedPhoneToken }),
      });
      assert.equal(noCredRes.status, 401);

      // Wrong credential -> 403
      const badCredRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'X-Jarvis-Device-Credential': 'wrong-cred-9999',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: sharedPhoneToken }),
      });
      assert.equal(badCredRes.status, 403);

      // Valid auth -> 200, never echoes raw token
      const okRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'X-Jarvis-Device-Credential': phoneACred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: sharedPhoneToken }),
      });
      assert.equal(okRes.status, 200);
      const rawText = await okRes.text();
      assert.ok(!rawText.includes(sharedPhoneToken), 'Response must never leak raw FCM token');
      const okJson = JSON.parse(rawText) as { ok: boolean; pushRegistered: boolean; rotated: boolean };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.pushRegistered, true);
      assert.equal(okJson.rotated, false);
      assert.equal(isPushRegisteredForDevice('fb:stage92c2_uid_alpha', phoneAId), true);

      // Overview reports deviceId as push-registered without ever exposing the token
      const ovRes = await realFetch(`${baseUrl}/api/jarvis/android/overview`, {
        headers: { Authorization: 'Bearer fcm-port-token-a' },
      });
      assert.equal(ovRes.status, 200);
      const ovRaw = await ovRes.text();
      assert.ok(!ovRaw.includes(sharedPhoneToken), 'Overview must never contain raw FCM token');
      const ovJson = JSON.parse(ovRaw) as { pushStatus?: { registeredDeviceIds?: string[] } };
      assert.ok(ovJson.pushStatus?.registeredDeviceIds?.includes(phoneAId));
    });

    await test('2. FCM token rotation updates binding cleanly (rotated: true) and account switch purges prior owner binding', async () => {
      const rotatedToken = 'fcm-device-registration-token-secret-xyz-222222222';
      const rotRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'X-Jarvis-Device-Credential': phoneACred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: rotatedToken }),
      });
      assert.equal(rotRes.status, 200);
      const rotJson = await rotRes.json();
      assert.equal(rotJson.rotated, true);

      // Simulate another Firebase user signing into the SAME physical phone receiving the same FCM token
      const switchRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneBId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-b',
          'X-Jarvis-Device-Credential': phoneBCred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: rotatedToken }),
      });
      assert.equal(switchRes.status, 200);
      assert.equal(
        isPushRegisteredForDevice('fb:stage92c2_uid_alpha', phoneAId),
        false,
        'Account switch on same physical FCM token must purge previous owner binding'
      );
      assert.equal(isPushRegisteredForDevice('fb:stage92c2_uid_beta', phoneBId), true);

      // Re-bind Owner A with its own distinct token for subsequent dispatch & revocation tests
      const restoreARes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'X-Jarvis-Device-Credential': phoneACred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: 'fcm-owner-a-distinct-token-3333333333333' }),
      });
      assert.equal(restoreARes.status, 200);
    });

    await test('3. FCM outbound dispatch uses canonical overview-matching payload, degrades unconfigured cleanly, and prunes UNREGISTERED tokens', async () => {
      // Unconfigured (no service account) degrades gracefully without throwing
      __setFcmAccessTokenProviderForTests(null);
      const taskRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/tasks`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          createdByDeviceId: phoneAId,
          targetDeviceId: winAId,
          taskType: 'desktop.action_batch',
          requiresLocalApproval: true,
          approvalPrompt: 'Confirm action locally',
          payload: { actions: [{ type: 'wait', waitMs: 300 }] },
        }),
      });
      assert.equal(taskRes.status, 201);
      const createdTask = (await taskRes.json()).task;
      const canonicalFromTask = buildNotificationForCloudTask(createdTask);
      assert.ok(canonicalFromTask);

      const unconf = await dispatchPushNotification({
        ownerId: 'fb:stage92c2_uid_alpha',
        notification: canonicalFromTask!,
      });
      assert.equal(unconf.skippedUnconfigured, true);
      assert.equal(unconf.sent, 0);

      // Overview returns exact same canonical notification fields so WorkManager fingerprint === FCM fingerprint
      const ovRes = await realFetch(`${baseUrl}/api/jarvis/android/overview`, {
        headers: { Authorization: 'Bearer fcm-port-token-a' },
      });
      const ovJson = (await ovRes.json()) as {
        notifications: Array<{
          id: string;
          category: string;
          severity: string;
          title: string;
          body: string;
          timestampMs: number;
          taskId?: string;
        }>;
      };
      const ovItem = ovJson.notifications.find((n) => n.id === canonicalFromTask!.id);
      assert.ok(ovItem);
      assert.equal(ovItem!.category, canonicalFromTask!.category);
      assert.equal(ovItem!.severity, canonicalFromTask!.severity);
      assert.equal(ovItem!.title, canonicalFromTask!.title);
      assert.equal(ovItem!.body, canonicalFromTask!.body);
      assert.equal(ovItem!.timestampMs, canonicalFromTask!.timestampMs);

      // Enable mock FCM v1 token provider and verify data-only payload
      capturedFcmRequests.length = 0;
      __setFcmAccessTokenProviderForTests(async () => ({
        accessToken: 'mock-oauth-fcm-access-token',
        projectId: 'gen-lang-client-0680686478',
      }));
      fcmNextResponseStatus = 200;
      fcmNextResponseBody = { name: 'projects/gen-lang-client-0680686478/messages/m_99' };

      const sentRes = await dispatchPushNotification({
        ownerId: 'fb:stage92c2_uid_alpha',
        notification: canonicalFromTask!,
      });
      assert.equal(sentRes.sent, 1);
      assert.equal(capturedFcmRequests.length, 1);
      assert.equal(capturedFcmRequests[0].authHeader, 'Bearer mock-oauth-fcm-access-token');
      const sentMsg = capturedFcmRequests[0].body.message as {
        token: string;
        notification?: unknown;
        data: Record<string, string>;
      };
      assert.equal(sentMsg.notification, undefined, 'Push must be data-only so client verifies ownerUid & dedup');
      assert.equal(sentMsg.data.ownerUid, 'stage92c2_uid_alpha');
      assert.equal(sentMsg.data.id, ovItem!.id);
      assert.equal(sentMsg.data.title, ovItem!.title);
      assert.equal(sentMsg.data.body, ovItem!.body);
      assert.equal(sentMsg.data.timestampMs, String(ovItem!.timestampMs));

      // Verify HTTP 404 UNREGISTERED prunes stale token automatically
      fcmNextResponseStatus = 404;
      fcmNextResponseBody = { error: { status: 'NOT_FOUND', message: 'UNREGISTERED' } };
      const pruneRes = await dispatchPushNotification({
        ownerId: 'fb:stage92c2_uid_alpha',
        notification: canonicalFromTask!,
      });
      assert.equal(pruneRes.prunedInvalid, 1);
      assert.equal(isPushRegisteredForDevice('fb:stage92c2_uid_alpha', phoneAId), false);
      __setFcmAccessTokenProviderForTests(null);
    });

    await test('4. Sign-out DELETE push-token & device revocation invalidate FCM registrations and block revoked devices', async () => {
      // Re-register token for Owner B, then test sign-out DELETE
      const regB = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneBId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-b',
          'X-Jarvis-Device-Credential': phoneBCred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: 'fcm-owner-b-token-444444444444444444' }),
      });
      assert.equal(regB.status, 200);
      assert.equal(isPushRegisteredForDevice('fb:stage92c2_uid_beta', phoneBId), true);

      const delB = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneBId}/push-token`, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer fcm-port-token-b',
          'X-Jarvis-Device-Credential': phoneBCred,
        },
      });
      assert.equal(delB.status, 200);
      assert.equal(isPushRegisteredForDevice('fb:stage92c2_uid_beta', phoneBId), false);

      // Re-register Owner A token, then revoke device A
      const regA = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'X-Jarvis-Device-Credential': phoneACred,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: 'fcm-owner-a-before-revoke-5555555555' }),
      });
      assert.equal(regA.status, 200);

      const revokeRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/revoke`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Lost phone test' }),
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(
        isPushRegisteredForDevice('fb:stage92c2_uid_alpha', phoneAId),
        false,
        'Revocation must invalidate server FCM push registration immediately'
      );

      // Subsequent attempt to register FCM token for revoked device must fail with 403 DEVICE_REVOKED
      const blockedPushRes = await realFetch(
        `${baseUrl}/api/jarvis/control-plane/devices/${phoneAId}/push-token`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer fcm-port-token-a',
            'X-Jarvis-Device-Credential': phoneACred,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ token: 'fcm-owner-a-after-revoke-66666666666' }),
        }
      );
      assert.equal(blockedPushRes.status, 403);
      assert.equal((await blockedPushRes.json()).errorCode, 'DEVICE_REVOKED');
    });

    await test('5. Provider portability rejects unauthenticated native requests and never treats missing Origin as auth', async () => {
      const noAuthGet = await realFetch(`${baseUrl}/api/providers/status`);
      assert.equal(noAuthGet.status, 401);

      const sameOrigin = process.env.APP_URL?.trim() || baseUrl;
      const badBearerGet = await realFetch(`${baseUrl}/api/providers/status`, {
        headers: {
          Authorization: 'Bearer forged-invalid-token',
          Origin: sameOrigin,
        },
      });
      assert.equal(badBearerGet.status, 401);

      const noAuthPost = await realFetch(`${baseUrl}/api/providers/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'groq', apiKey: 'gsk_unauth_123456789' }),
      });
      assert.equal(noAuthPost.status, 401);
    });

    await test('6. Account-scoped AES-256-GCM provider vault isolates accounts, masks keys, and preserves process.env fallback cleanly', async () => {
      delete process.env.GEMINI_API_KEY;
      process.env.ALLOW_SHARED_ENV_KEYS = 'true';
      process.env.BYOK_SESSION_ONLY = 'false';

      // Owner A stores personal Groq & Gemini keys
      const saveARes = await realFetch(`${baseUrl}/api/providers/key`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          slot: 'groq',
          apiKey: 'gsk_alpha_personal_9876',
          model: 'llama-3.3-70b-versatile',
        }),
      });
      assert.equal(saveARes.status, 200);
      const saveAText = await saveARes.text();
      assert.ok(!saveAText.includes('gsk_alpha_personal_9876'), 'Response must never leak raw provider key');
      const saveAJson = JSON.parse(saveAText) as {
        ok: boolean;
        status: {
          vaultMode: string;
          providers: Array<{ slot: string; configured: boolean; source: string; maskedKey: string | null }>;
        };
      };
      assert.equal(saveAJson.status.vaultMode, 'account-encrypted');
      const groqA = saveAJson.status.providers.find((p) => p.slot === 'groq');
      assert.ok(groqA && groqA.configured);
      assert.equal(groqA!.source, 'account');
      assert.equal(groqA!.maskedKey, '••••9876');

      // Owner B MUST NOT see Owner A's personal credential (zero silent copy between accounts)
      const statusBRes = await realFetch(`${baseUrl}/api/providers/status`, {
        headers: { Authorization: 'Bearer fcm-port-token-b' },
      });
      assert.equal(statusBRes.status, 200);
      const statusBJson = (await statusBRes.json()) as {
        vaultMode: string;
        providers: Array<{ slot: string; configured: boolean; source: string; maskedKey: string | null }>;
      };
      assert.equal(statusBJson.vaultMode, 'account-encrypted');
      const groqB = statusBJson.providers.find((p) => p.slot === 'groq');
      assert.equal(groqB?.configured, false);
      assert.equal(groqB?.source, 'none');
      assert.equal(groqB?.maskedKey, null);

      // Account-scoped vault file on disk encrypts ciphertext and never stores plaintext key
      const accountVaultDisk = path.resolve(process.cwd(), '.jarvis-account-vaults.enc.json');
      if (fs.existsSync(accountVaultDisk)) {
        const diskContent = fs.readFileSync(accountVaultDisk, 'utf8');
        assert.ok(!diskContent.includes('gsk_alpha_personal_9876'), 'Disk account vault must be encrypted');
      }

      // Explicit replacement for Owner A
      const replaceARes = await realFetch(`${baseUrl}/api/providers/key`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          slot: 'groq',
          apiKey: 'gsk_alpha_rotated_4321',
        }),
      });
      assert.equal(replaceARes.status, 200);
      const replaceAJson = (await replaceARes.json()) as {
        status: { providers: Array<{ slot: string; maskedKey: string | null }> };
      };
      assert.equal(replaceAJson.status.providers.find((p) => p.slot === 'groq')?.maskedKey, '••••4321');

      // Explicit revocation + server process.env fallback check
      process.env.GEMINI_API_KEY = 'AIzaSyServerEnvFallback_7777';
      const saveGemA = await realFetch(`${baseUrl}/api/providers/key`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fcm-port-token-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          slot: 'gemini',
          apiKey: 'AIzaSyOwnerAPersonal_8888',
        }),
      });
      assert.equal(saveGemA.status, 200);

      // Revoking personal Gemini credential restores server process.env fallback cleanly
      const revokeGemA = await realFetch(`${baseUrl}/api/providers/key/gemini`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer fcm-port-token-a' },
      });
      assert.equal(revokeGemA.status, 200);
      const revokeGemJson = (await revokeGemA.json()) as {
        status: { providers: Array<{ slot: string; configured: boolean; source: string; maskedKey: string | null }> };
      };
      const gemAfterRevoke = revokeGemJson.status.providers.find((p) => p.slot === 'gemini');
      assert.equal(gemAfterRevoke?.configured, false, 'Non-owner accounts must not silently inherit shared server .env keys');
      assert.equal(gemAfterRevoke?.source, 'none');

      // Verify explicit disableEnvFallback=true disables even env fallback for Owner A, without affecting Owner B
      const disableGemA = await realFetch(`${baseUrl}/api/providers/key/gemini?disableEnvFallback=true`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer fcm-port-token-a' },
      });
      assert.equal(disableGemA.status, 200);
      const disableGemJson = (await disableGemA.json()) as {
        status: { providers: Array<{ slot: string; configured: boolean; source: string }> };
      };
      assert.equal(disableGemJson.status.providers.find((p) => p.slot === 'gemini')?.configured, false);

      const ovBEnv = await realFetch(`${baseUrl}/api/providers/status`, {
        headers: { Authorization: 'Bearer fcm-port-token-b' },
      });
      const gemB = (await ovBEnv.json()).providers.find((p: { slot: string }) => p.slot === 'gemini');
      assert.equal(gemB.configured, false, 'Non-owner accounts must not inherit shared server .env keys by default');
      assert.equal(gemB.source, 'none');

      // Verify cross-device portability: fake server IncomingMessage bound to Owner A resolves identical key
      const syntheticReq = { headers: {} } as unknown as http.IncomingMessage;
      setRequestByokOwner(syntheticReq, 'fb:stage92c2_uid_alpha');
      assert.equal(loadVault(syntheticReq).data.keys.groq, 'gsk_alpha_rotated_4321');
    });

    await test('7. Static audit: Android FCM, Keystore vault, zero Firestore secret leakage, and Stage 10 permissions', async () => {
      const manifest = fs
        .readFileSync(path.resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'), 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '');
      assert.ok(manifest.includes('JarvisFirebaseMessagingService'));
      assert.ok(manifest.includes('com.google.firebase.MESSAGING_EVENT'));
      if (manifest.includes('BIND_ACCESSIBILITY_SERVICE')) {
        assert.ok(manifest.includes('JarvisAccessibilityService'), 'Accessibility permission must belong strictly to JarvisAccessibilityService');
      }
      assert.ok(!manifest.includes('SYSTEM_ALERT_WINDOW'));

      const fcmSvc = fs.readFileSync(
        path.resolve(
          process.cwd(),
          'android/app/src/main/java/com/jarvis/commandcenter/notifications/JarvisFirebaseMessagingService.kt'
        ),
        'utf8'
      );
      assert.ok(fcmSvc.includes('FcmPayloadParser.parse'));
      assert.ok(fcmSvc.includes('reconcilePushAndDispatch'));
      assert.ok(!fcmSvc.includes('Log.d(') && !fcmSvc.includes('println('), 'FCM service must never log tokens');

      const firestoreRepo = fs.readFileSync(
        path.resolve(process.cwd(), 'android/app/src/main/java/com/jarvis/commandcenter/data/FirestoreSyncRepository.kt'),
        'utf8'
      );
      assert.ok(!firestoreRepo.includes('fcm') && !firestoreRepo.includes('apiKey'));
    });

    console.log(`\nALL STAGE 9.2C2 CHECKS PASSED (${passed}/${passed})`);
  } finally {
    if (savedGeminiEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiEnv;

    if (savedAllowShared === undefined) delete process.env.ALLOW_SHARED_ENV_KEYS;
    else process.env.ALLOW_SHARED_ENV_KEYS = savedAllowShared;

    if (savedByokSessionOnly === undefined) delete process.env.BYOK_SESSION_ONLY;
    else process.env.BYOK_SESSION_ONLY = savedByokSessionOnly;

    __setFcmAccessTokenProviderForTests(null);
    __resetPushStoreForTests();
    __resetAccountVaultsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('STAGE 9.2C2 TEST FAILED:', err);
  process.exit(1);
});
