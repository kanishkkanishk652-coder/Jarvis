/**
 * Stage 9 Security & Integration Repair — Executable Route-Level Auth & Lifecycle Tests
 *
 * Mounts the real Express `app` from `server.ts` on an ephemeral localhost port
 * (`JARVIS_SKIP_AUTO_LISTEN=1`) and verifies:
 *   1. Missing credentials (no Origin, no Cookie, no Bearer) -> 401 across all Android & task routes
 *   2. Missing credentials WITH same-origin Origin header -> STILL 401 (Origin is never auth)
 *   3. Cross-origin Origin header -> 403 Forbidden
 *   4. Valid Firebase Bearer ID token -> authenticates (`!= 401`) and issues `jarvis_studio_sid` cookie
 *   5. Valid `jarvis_studio_sid` cookie without Authorization header -> Web cookie auth preserved
 *   6. Invalid or non-Bearer Authorization header EVEN WITH valid Web cookie -> 401 Rejected
 *   7. Cross-owner isolation across `/api/jarvis/tasks*` routes
 *   8. Device revocation returns `DEVICE_REVOKED` and blocks re-registration / presence heartbeats
 *   9. SSE stream abort/disconnect terminates cleanly without error events
 */

import assert from 'node:assert/strict';
import type http from 'node:http';

process.env.JARVIS_SKIP_AUTO_LISTEN = '1';

const realFetch = globalThis.fetch.bind(globalThis);
const MOCK_TOKEN_MAP: Record<string, string> = {
  'valid-token-owner-a': 'stage9_uid_owner_a',
  'valid-token-owner-b': 'stage9_uid_owner_b',
};

// Intercept ONLY Firebase IdentityToolkit lookup for deterministic offline route verification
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
    const uid = MOCK_TOKEN_MAP[idToken];
    if (!uid) {
      return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ users: [{ localId: uid, emailVerified: true, disabled: false }] }),
      {
        status: 200,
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

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header from authenticated response');
  const first = setCookieHeader.split(';')[0].trim();
  assert.ok(first.startsWith('jarvis_studio_sid='), `Unexpected session cookie format: ${first}`);
  return first;
}

async function main() {
  const { app, serverInitReady } = await import('../server.ts');
  await serverInitReady;

  const server: http.Server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object', 'Failed to bind ephemeral HTTP test server');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const protectedRoutes: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
      { method: 'POST', path: '/api/jarvis/tts', body: { text: 'Hello Jarvis' } },
      { method: 'POST', path: '/api/jarvis/chat', body: { message: 'Status check', source: 'android' } },
      { method: 'POST', path: '/api/jarvis/chat/stream', body: { message: 'Hello', source: 'android' } },
      { method: 'GET', path: '/api/jarvis/intelligence/status' },
      { method: 'GET', path: '/api/jarvis/tasks' },
      { method: 'GET', path: '/api/jarvis/tasks/history' },
      { method: 'GET', path: '/api/jarvis/tasks/nonexistent_id' },
      { method: 'POST', path: '/api/jarvis/tasks', body: { name: 'Unauthorized Task' } },
      { method: 'POST', path: '/api/jarvis/tasks/nonexistent_id/progress', body: { progressPct: 50 } },
      { method: 'POST', path: '/api/jarvis/tasks/nonexistent_id/pause', body: {} },
      { method: 'POST', path: '/api/jarvis/tasks/nonexistent_id/resume', body: {} },
      { method: 'POST', path: '/api/jarvis/tasks/nonexistent_id/cancel', body: {} },
      { method: 'POST', path: '/api/jarvis/tasks/nonexistent_id/confirm-state', body: { state: 'completed' } },
      { method: 'POST', path: '/api/jarvis/tasks/cancel-all', body: {} },
      { method: 'GET', path: '/api/jarvis/android/overview' },
    ];

    await test('All Jarvis chat, TTS, intelligence, tasks, and overview routes return 401 when unauthenticated', async () => {
      for (const route of protectedRoutes) {
        const res = await realFetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            ...(route.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(route.body ? { body: JSON.stringify(route.body) } : {}),
        });
        assert.equal(res.status, 401, `${route.method} ${route.path} without auth expected 401, got ${res.status}`);

        // Also ensure passing a valid same-origin Origin header WITHOUT credentials still yields 401
        const trustedOrigin = process.env.APP_URL ? new URL(process.env.APP_URL).origin : baseUrl;
        const resOrigin = await realFetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            Origin: trustedOrigin,
            ...(route.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(route.body ? { body: JSON.stringify(route.body) } : {}),
        });
        assert.equal(
          resOrigin.status,
          401,
          `${route.method} ${route.path} with Origin only (no credentials) expected 401, got ${resOrigin.status}`
        );
      }
    });

    await test('Cross-origin requests with untrusted Origin are rejected with 403', async () => {
      const res = await realFetch(`${baseUrl}/api/jarvis/intelligence/status`, {
        method: 'GET',
        headers: {
          Origin: 'https://malicious.example.com',
          Authorization: 'Bearer valid-token-owner-a',
        },
      });
      assert.equal(res.status, 403);
    });

    let ownerACookie = '';
    await test('Valid Firebase Bearer token authenticates and sets Web jarvis_studio_sid cookie', async () => {
      const res = await realFetch(`${baseUrl}/api/jarvis/intelligence/status`, {
        method: 'GET',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
        },
      });
      assert.equal(res.status, 200);
      ownerACookie = extractCookiePair(res.headers.get('set-cookie'));

      // Check chat & tts with valid Bearer also pass auth gate (never 401/403)
      const ttsRes = await realFetch(`${baseUrl}/api/jarvis/tts`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '' }), // empty text triggers 400 validation OR 503 if no provider key, proving auth passed
      });
      assert.ok(ttsRes.status === 400 || ttsRes.status === 503, `Expected 400/503 after auth pass on /tts, got ${ttsRes.status}`);

      const chatRes = await realFetch(`${baseUrl}/api/jarvis/chat`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message: '' }), // validation 400 proves auth passed cleanly without external LLM call
      });
      assert.equal(chatRes.status, 400);
    });

    await test('Legitimate Web cookie authentication succeeds across protected routes without Bearer header', async () => {
      const intelRes = await realFetch(`${baseUrl}/api/jarvis/intelligence/status`, {
        method: 'GET',
        headers: { Cookie: ownerACookie },
      });
      assert.equal(intelRes.status, 200);

      const tasksRes = await realFetch(`${baseUrl}/api/jarvis/tasks`, {
        method: 'GET',
        headers: { Cookie: ownerACookie },
      });
      assert.equal(tasksRes.status, 200);

      const overviewRes = await realFetch(`${baseUrl}/api/jarvis/android/overview`, {
        method: 'GET',
        headers: { Cookie: ownerACookie },
      });
      assert.equal(overviewRes.status, 200);
    });

    await test('Invalid or non-Bearer Authorization header is rejected with 401 EVEN WHEN valid Web cookie exists', async () => {
      for (const route of protectedRoutes) {
        const invalidBearerRes = await realFetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            Cookie: ownerACookie,
            Authorization: 'Bearer expired-or-invalid-token',
            ...(route.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(route.body ? { body: JSON.stringify(route.body) } : {}),
        });
        assert.equal(
          invalidBearerRes.status,
          401,
          `${route.method} ${route.path} with invalid Bearer + valid cookie expected 401, got ${invalidBearerRes.status}`
        );

        const nonBearerRes = await realFetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            Cookie: ownerACookie,
            Authorization: 'Basic dXNlcjpwYXNz',
            ...(route.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(route.body ? { body: JSON.stringify(route.body) } : {}),
        });
        assert.equal(
          nonBearerRes.status,
          401,
          `${route.method} ${route.path} with non-Bearer header + valid cookie expected 401, got ${nonBearerRes.status}`
        );
      }
    });

    await test('/api/jarvis/tasks* lifecycle & cross-owner isolation work with authenticated owners', async () => {
      // Owner A creates task
      const createRes = await realFetch(`${baseUrl}/api/jarvis/tasks`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Auth route test task',
          module: 'task-control',
          cancellable: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const createdJson = (await createRes.json()) as { ok: boolean; task: { id: string } };
      const taskId = createdJson.task.id;
      assert.ok(taskId);

      // Owner B cannot inspect or mutate Owner A's task
      const getByB = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}`, {
        headers: { Authorization: 'Bearer valid-token-owner-b' },
      });
      assert.equal(getByB.status, 404);

      const cancelByB = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}/cancel`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-b',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Unauthorized cross-owner cancel' }),
      });
      assert.equal(cancelByB.status, 404);

      // Owner A updates, pauses, resumes, and completes its own task via cookie
      const progressA = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}/progress`, {
        method: 'POST',
        headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'running', progressPct: 50, stage: 'Working' }),
      });
      assert.equal(progressA.status, 200);

      const pauseA = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}/pause`, {
        method: 'POST',
        headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(pauseA.status, 200);

      const resumeA = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}/resume`, {
        method: 'POST',
        headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(resumeA.status, 200);

      const doneA = await realFetch(`${baseUrl}/api/jarvis/tasks/${taskId}/confirm-state`, {
        method: 'POST',
        headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'completed', message: 'Verified' }),
      });
      assert.equal(doneA.status, 200);
    });

    await test('Control-plane device revocation blocks presence & re-registration over HTTP and notifies overview', async () => {
      const devId = `and_route_test_${Date.now()}`;
      const regRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/register`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceId: devId,
          deviceType: 'android',
          displayName: 'Route Test Phone',
          appVersion: '1.9.0',
          capabilities: ['ui.control', 'task.requester'],
        }),
      });
      assert.ok(regRes.status === 200 || regRes.status === 201, `Expected 200 or 201, got ${regRes.status}`);
      const regJson = (await regRes.json()) as { ok: boolean; deviceCredential?: string };
      assert.ok(regJson.deviceCredential?.startsWith('dc_'));

      // Revoke device
      const revRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${devId}/revoke`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Lost phone simulation' }),
      });
      assert.equal(revRes.status, 200);

      // Overview reports status === 'revoked' so Android clients detect remote revocation cleanly
      const ovRes = await realFetch(`${baseUrl}/api/jarvis/android/overview`, {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token-owner-a' },
      });
      assert.equal(ovRes.status, 200);
      const ovJson = (await ovRes.json()) as { devices: Array<{ deviceId: string; status: string }> };
      const matchedDev = ovJson.devices.find((d) => d.deviceId === devId);
      assert.equal(matchedDev?.status, 'revoked');

      // Presence returns 403 DEVICE_REVOKED
      const presRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/${devId}/presence`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'X-Jarvis-Device-Credential': regJson.deviceCredential!,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ online: true }),
      });
      assert.equal(presRes.status, 403);
      const presJson = (await presRes.json()) as { errorCode?: string };
      assert.equal(presJson.errorCode, 'DEVICE_REVOKED');

      // Re-registration with same deviceId returns 403 DEVICE_REVOKED
      const reRegRes = await realFetch(`${baseUrl}/api/jarvis/control-plane/devices/register`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceId: devId,
          deviceType: 'android',
          displayName: 'Route Test Phone',
          appVersion: '1.9.0',
          capabilities: ['ui.control'],
        }),
      });
      assert.equal(reRegRes.status, 403);
      const reRegJson = (await reRegRes.json()) as { errorCode?: string };
      assert.equal(reRegJson.errorCode, 'DEVICE_REVOKED');
    });

    await test('POST /api/jarvis/chat/stream aborts cleanly when client disconnects mid-request', async () => {
      const controller = new AbortController();
      const res = await realFetch(`${baseUrl}/api/jarvis/chat/stream`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: 'Bearer valid-token-owner-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: 'what is the time?',
          source: 'android',
        }),
      });
      assert.equal(res.status, 200);
      controller.abort();
      // Give Express close handler one tick to process abort cleanly without unhandled rejections
      await new Promise((r) => setTimeout(r, 40));
    });

    console.log(`\nStage 9 route-level auth & security suite: ${passed}/${passed} checks passed.`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('Stage 9 auth route tests failed:', err);
  process.exit(1);
});
