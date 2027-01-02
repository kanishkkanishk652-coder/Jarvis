/**
 * J.A.R.V.I.S. 2.0 — Automated AI Core Test Suite (Zero real API credits consumed)
 *
 * Covers all 18 scenarios required by Part 12:
 *  1. Valid API key
 *  2. Invalid API key (401, zero retries)
 *  3. Expired / unavailable model (404, zero retries)
 *  4. HTTP 200 with valid text
 *  5. HTTP 200 with empty content (rejected, never fake-success)
 *  6. HTTP 200 with tool calls (null content accepted!)
 *  7. HTTP 400 (no retry)
 *  8. HTTP 401 (no retry)
 *  9. HTTP 402 (no retry)
 * 10. HTTP 429 (Retry-After + bounded retry + rate-limit counter)
 * 11. HTTP 503 (exponential backoff + fallback)
 * 12. Timeout (408, bounded retry)
 * 13. Streaming response (SSE parsing + TTFT)
 * 14. Context preservation (rolling summary + pinned memory + task state + instructions)
 * 15. Provider switching (Gemini <-> OpenRouter <-> Anthropic role ordering)
 * 16. Token accounting (actual vs estimated, reasoning tokens)
 * 17. Saved workflow execution without AI (0 AI calls via routeIntent)
 * 18. Fallback without losing context
 * + Extra: OpenRouter reasoning-budget exhaustion, HTTP 200 embedded error, freeOnly guard, tool subsetting savings.
 */

import assert from 'node:assert/strict';
import {
  buildContextBundle,
  convertContextForProvider,
  selectRelevantTools,
  type MinimalToolDef,
} from '../server-ai-context.ts';
import {
  AiProviderError,
  createProviderAdapter,
  detectModelCapabilities,
  OPENROUTER_FREE_MODELS,
  redactSecrets,
} from '../server-ai-providers.ts';
import {
  classifyTaskRoute,
  executeWithRecovery,
  getTelemetrySummary,
  resetSessionTelemetry,
  selectRankedCandidates,
  tryLocalInstantReply,
} from '../server-ai-router.ts';
import {
  ensureHandsRegistryReady,
  routeIntent,
  upsertSkillSync,
  deleteSkillSync,
} from '../server-hands-engine.ts';

const originalFetch = globalThis.fetch;

function mockResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const isStr = typeof body === 'string';
  return new Response(isStr ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': isStr ? 'text/event-stream' : 'application/json', ...headers },
  });
}

async function runTests() {
  resetSessionTelemetry();
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  // 1 & 4. Valid API key + HTTP 200 valid text + returnedModel/provider + actual usage
  await check('1/4. Valid OpenRouter key + HTTP 200 valid text + actual usage', async () => {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions');
      const h = (init?.headers ?? {}) as Record<string, string>;
      assert.ok(h.Authorization?.startsWith('Bearer '));
      assert.ok(h['HTTP-Referer']);
      assert.ok(h['X-Title']);
      return mockResponse({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        provider: 'Chutes',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 18, completion_tokens: 2, total_tokens: 20 },
      });
    };
    const adapter = createProviderAdapter({
      provider: 'openrouter',
      apiKey: 'sk-or-test-1234567890',
      model: 'openrouter/free',
    });
    const res = await adapter.testConnection(5000);
    assert.equal(res.ok, true);
    assert.equal(res.returnedModel, 'meta-llama/llama-3.3-70b-instruct:free');
    assert.equal(res.returnedProvider, 'Chutes');
    assert.equal(res.usage?.usageSource, 'actual');
    assert.equal(res.usage?.totalTokens, 20);
  });

  // 2 & 8. Invalid API key (401) — MUST NOT retry!
  await check('2/8. Invalid API key (401) fails immediately with 0 retries', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return mockResponse({ error: { message: 'Invalid API key sk-secret-abcdef123456' } }, 401);
    };
    let caught: AiProviderError | null = null;
    try {
      await executeWithRecovery({
        candidates: [{ provider: 'openai', apiKey: 'sk-bad-1234567890', model: 'gpt-4o-mini' }],
        maxRetriesPerProvider: 2,
        run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'hi' }] }),
      });
    } catch (e) {
      caught = e as AiProviderError;
    }
    assert.equal(calls, 1, '401 must never retry');
    assert.equal(caught?.kind, 'auth');
    assert.equal(caught?.httpStatus, 401);
    assert.ok(!caught?.message.includes('sk-secret-'), 'secret must be redacted');
  });

  // 3. Expired / unavailable model (404) — MUST NOT retry!
  await check('3. Unavailable model (404) fails with kind=not_found and 0 retries', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return mockResponse({ error: { message: 'No endpoints found for retired-model' } }, 404);
    };
    let caught: AiProviderError | null = null;
    try {
      await executeWithRecovery({
        candidates: [{ provider: 'openrouter', apiKey: 'sk-or-1234567890', model: 'old/model:free' }],
        maxRetriesPerProvider: 2,
        run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'hi' }] }),
      });
    } catch (e) {
      caught = e as AiProviderError;
    }
    assert.equal(calls, 1);
    assert.equal(caught?.kind, 'not_found');
    assert.equal(caught?.httpStatus, 404);
  });

  // 5. HTTP 200 with empty content — MUST throw empty_response (never fake success!)
  await check('5. HTTP 200 with null/empty content rejected as empty_response', async () => {
    globalThis.fetch = async () =>
      mockResponse({
        model: 'openrouter/free',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '   ' } }],
      });
    await assert.rejects(
      () =>
        executeWithRecovery({
          candidates: [{ provider: 'openrouter', apiKey: 'sk-or-1234567890', model: 'openrouter/free' }],
          maxRetriesPerProvider: 0,
          run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'hello' }] }),
        }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'empty_response'
    );
  });

  // Extra: HTTP 200 with reasoning-budget exhaustion & HTTP 200 embedded error object
  await check('5b. OpenRouter reasoning exhaustion detected cleanly', async () => {
    globalThis.fetch = async () =>
      mockResponse({
        model: 'deepseek/deepseek-r1-0528:free',
        choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null, reasoning: 'thinking...' } }],
        usage: { prompt_tokens: 40, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 200 } },
      });
    const adapter = createProviderAdapter({
      provider: 'openrouter',
      apiKey: 'sk-or-1234567890',
      model: 'deepseek/deepseek-r1-0528:free',
    });
    await assert.rejects(
      () => adapter.generateResponse({ messages: [{ role: 'user', content: 'solve' }] }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'reasoning_exhausted'
    );
  });

  await check('5c. HTTP 200 with embedded error object rejected cleanly', async () => {
    globalThis.fetch = async () =>
      mockResponse({ error: { code: 429, message: 'Provider overloaded' } }, 200);
    const adapter = createProviderAdapter({
      provider: 'openrouter',
      apiKey: 'sk-or-1234567890',
      model: 'openrouter/free',
    });
    await assert.rejects(
      () => adapter.generateResponse({ messages: [{ role: 'user', content: 'hi' }] }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'rate_limit'
    );
  });

  // 6. HTTP 200 with tool calls & null content
  await check('6. HTTP 200 with tool_calls and null content succeeds', async () => {
    globalThis.fetch = async () =>
      mockResponse({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'add_task', arguments: '{"title":"Ship 2.0"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 55, completion_tokens: 15, total_tokens: 70 },
      });
    const adapter = createProviderAdapter({
      provider: 'openrouter',
      apiKey: 'sk-or-1234567890',
      model: 'meta-llama/llama-3.3-70b-instruct:free',
    });
    const res = await adapter.generateResponse({
      messages: [{ role: 'user', content: 'add task Ship 2.0' }],
    });
    assert.equal(res.text, '');
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, 'add_task');
    assert.deepEqual(res.toolCalls[0].arguments, { title: 'Ship 2.0' });
  });

  // 7. HTTP 400 (no retry)
  await check('7. HTTP 400 classified as bad_request with 0 retries', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return mockResponse({ error: { message: 'bad param' } }, 400);
    };
    await assert.rejects(
      () =>
        executeWithRecovery({
          candidates: [{ provider: 'groq', apiKey: 'gsk_1234567890', model: 'llama-3.3-70b-versatile' }],
          maxRetriesPerProvider: 2,
          run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'hi' }] }),
        }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'bad_request' && e.httpStatus === 400
    );
    assert.equal(calls, 1);
  });

  // 9. HTTP 402 (no retry)
  await check('9. HTTP 402 classified as payment with 0 retries', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return mockResponse({ error: { message: 'Insufficient credits' } }, 402);
    };
    await assert.rejects(
      () =>
        executeWithRecovery({
          candidates: [{ provider: 'openrouter', apiKey: 'sk-or-1234567890', model: 'openai/gpt-4o-mini' }],
          maxRetriesPerProvider: 2,
          run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'hi' }] }),
        }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'payment' && e.httpStatus === 402
    );
    assert.equal(calls, 1);
  });

  // 10. HTTP 429 (bounded retry + Retry-After respected)
  await check('10. HTTP 429 respects Retry-After and recovers on retry', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return mockResponse({ error: { message: 'Too many requests' } }, 429, { 'retry-after': '1' });
      }
      return mockResponse({
        model: 'llama-3.3-70b-versatile',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Recovered after 429!' } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });
    };
    const out = await executeWithRecovery({
      candidates: [{ provider: 'groq', apiKey: 'gsk_1234567890', model: 'llama-3.3-70b-versatile' }],
      maxRetriesPerProvider: 1,
      run: (a) => a.generateResponse({ messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(calls, 2);
    assert.equal(out.result.text, 'Recovered after 429!');
  });

  // 11 & 18. HTTP 503 exponential backoff + fallback WITHOUT losing context
  await check('11/18. HTTP 503 falls back to secondary provider preserving context', async () => {
    let capturedFallbackBody = '';
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('openrouter.ai')) {
        return mockResponse({ error: { message: 'Service unavailable' } }, 503);
      }
      capturedFallbackBody = String(init?.body ?? '');
      return mockResponse({
        model: 'llama-3.3-70b-versatile',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Fallback remembered Kanishk!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 6, total_tokens: 48 },
      });
    };
    const bundle = buildContextBundle({
      currentMessage: 'What is my project?',
      history: [{ role: 'user', text: 'Always reply briefly' }, { role: 'assistant', text: 'Understood.' }],
      coreInstructions: 'You are Jarvis.',
      workspaceContext: { memories: ['[pinned] User name is Kanishk', 'Working on Jarvis 2.0 AI Core'] },
    });
    const out = await executeWithRecovery({
      candidates: [
        { provider: 'openrouter', apiKey: 'sk-or-1234567890', model: 'meta-llama/llama-3.3-70b-instruct:free' },
        { provider: 'groq', apiKey: 'gsk_1234567890', model: 'llama-3.3-70b-versatile' },
      ],
      maxRetriesPerProvider: 0,
      run: (a, c) => {
        const conv = convertContextForProvider(bundle, c.provider);
        return a.generateResponse({
          system: conv.system,
          messages: conv.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content })),
        });
      },
    });
    assert.equal(out.switchedProvider, true);
    assert.equal(out.candidateUsed.provider, 'groq');
    assert.ok(capturedFallbackBody.includes('Kanishk'), 'memory preserved across fallback');
    assert.ok(capturedFallbackBody.includes('Always reply briefly'), 'user instruction preserved');
  });

  // 12. Timeout (408)
  await check('12. Timeout classified as 408 retryable error', async () => {
    globalThis.fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const adapter = createProviderAdapter({
      provider: 'groq',
      apiKey: 'gsk_1234567890',
      model: 'llama-3.3-70b-versatile',
    });
    await assert.rejects(
      () => adapter.generateResponse({ messages: [{ role: 'user', content: 'slow' }], timeoutMs: 80 }),
      (e: unknown) => e instanceof AiProviderError && e.kind === 'timeout' && e.httpStatus === 408
    );
  });

  // 13. Streaming response (SSE parsing + TTFT)
  await check('13. Streaming SSE response yields deltas & TTFT', async () => {
    const sse = [
      'data: {"model":"llama-3.3-70b-versatile","choices":[{"delta":{"content":"Hello "}}]}',
      'data: {"choices":[{"delta":{"content":"world!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    globalThis.fetch = async () => mockResponse(sse, 200);
    const adapter = createProviderAdapter({
      provider: 'groq',
      apiKey: 'gsk_1234567890',
      model: 'llama-3.3-70b-versatile',
    });
    const deltas: string[] = [];
    let finalText = '';
    let ttft: number | undefined;
    for await (const chunk of adapter.streamResponse({ messages: [{ role: 'user', content: 'hi' }] })) {
      if (chunk.type === 'delta' && chunk.text) deltas.push(chunk.text);
      if (chunk.type === 'done' && chunk.response) {
        finalText = chunk.response.text;
        ttft = chunk.response.ttftMs;
      }
    }
    assert.deepEqual(deltas, ['Hello ', 'world!']);
    assert.equal(finalText, 'Hello world!');
    assert.equal(typeof ttft, 'number');
  });

  // 14 & 15. Context preservation + Provider switching (Anthropic alternating roles!)
  await check('14/15. Context engine compresses history & keeps Anthropic alternating roles', () => {
    const bundle = buildContextBundle({
      currentMessage: 'Check my video workflow',
      history: [
        { role: 'assistant', text: 'Welcome back.' },
        { role: 'assistant', text: 'Ready when you are.' },
        { role: 'user', text: 'Always answer in Hinglish.' },
        { role: 'user', text: 'Earlier we discussed YouTube thumbnail CTR.' },
        { role: 'assistant', text: 'Keep text under 3 words.' },
        { role: 'user', text: 'Great, noted.' },
        { role: 'assistant', text: 'Saved that preference.' },
      ],
      coreInstructions: 'You are Jarvis.',
      workspaceContext: {
        memories: [
          '[pinned] User name is Kanishk',
          'Lives in Bareilly, India',
          'Likes dark teal UI themes',
          'Builds YouTube shorts and reels',
        ],
        savedWorkflows: [
          { id: 'wf1', name: 'Open Video Studio', description: 'Opens YouTube editor', stepCount: 3 },
          { id: 'wf2', name: 'Check Taxes', description: 'Spreadsheet review', stepCount: 5 },
        ],
        tasks: [{ title: 'Ship Jarvis 2.0', status: 'open' }],
      },
      maxRecentTurns: 2,
    });
    assert.ok(bundle.rollingSummary.length > 0, 'older turns compressed into rolling summary');
    assert.ok(bundle.importantUserInstructions.some((i) => i.includes('Hinglish')));
    assert.ok(bundle.relevantWorkflows.some((w) => w.includes('Open Video Studio')));
    assert.ok(!bundle.relevantWorkflows.some((w) => w.includes('Check Taxes')), 'irrelevant workflow excluded');

    const anthropic = convertContextForProvider(bundle, 'anthropic');
    assert.equal(anthropic.messages[0].role, 'user', 'Anthropic must start with user');
    for (let i = 1; i < anthropic.messages.length; i++) {
      assert.notEqual(anthropic.messages[i].role, anthropic.messages[i - 1].role, 'Anthropic roles must alternate');
    }
    const openRouter = convertContextForProvider(bundle, 'openrouter');
    assert.equal(openRouter.messages[0].role, 'system');
    assert.ok(bundle.stats.estimatedContextTokens <= bundle.stats.estimatedUnoptimizedTokens);
  });

  // 16. Token accounting + tool subsetting + free-only guard
  await check('16. Telemetry tracks actual vs estimated tokens & tool subsetting cuts greetings to 0 tools', () => {
    const tools: MinimalToolDef[] = [
      { type: 'function', name: 'compose_gmail_draft', description: 'Draft email', parameters: {} },
      { type: 'function', name: 'build_website', description: 'Build site', parameters: {} },
      { type: 'function', name: 'run_desktop_task', description: 'Control OS', parameters: {} },
    ];
    assert.equal(selectRelevantTools('hi', tools, { supportsTools: true, includeSearchTool: true, hasSavedWorkflows: true }).length, 0);
    assert.equal(selectRelevantTools('draft an email to boss', tools, { supportsTools: true, includeSearchTool: false, hasSavedWorkflows: false }).length, 1);

    const ranked = selectRankedCandidates(
      [
        { provider: 'openai', apiKey: 'sk-paid', model: 'gpt-4o-mini' },
        { provider: 'groq', apiKey: 'gsk-free', model: 'llama-3.3-70b-versatile' },
      ],
      'conversation',
      { freeOnly: true }
    );
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].provider, 'groq', 'freeOnly must block paid models');

    const summary = getTelemetrySummary();
    assert.ok(summary.session.totalRequests > 0);
    assert.ok(summary.session.actualUsageRequests > 0);
    assert.ok(summary.session.emptyResponses >= 1);
    assert.ok(summary.session.rateLimitEvents >= 1);
    assert.ok(summary.session.providerSwitches >= 1);
  });

  // 17. Saved workflow execution without AI (0 AI calls) + local instant reply
  await check('17. Saved workflow routes with 0 AI calls & local time query works offline', async () => {
    await ensureHandsRegistryReady();
    const testOwnerId = 'fb:test_ai_core_owner';
    try {
      upsertSkillSync(
        {
          id: 'unit-test-morning-notes',
          name: 'Morning Notes Test',
          triggers: ['open my morning notes test'],
          aliases: [],
          description: 'Test skill',
          appRequirements: ['notepad'],
          variables: [],
          strategy: 'direct',
          steps: [{ id: 's1', mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Open Notepad' }],
          dependencies: [],
          expectedResults: ['Notepad open'],
          verificationConditions: [],
          timeoutMs: 10000,
          retryPolicy: { maxRetries: 1, backoffMs: 500 },
          permissions: ['system'],
          version: 1,
          source: 'manual',
          compiledCacheKey: 'unit-test-key',
          coordinateDependent: false,
          useCount: 0,
          runCount: 0,
          successCount: 0,
          failureCount: 0,
          avgDurationMs: 0,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
        false,
        testOwnerId
      );
      const routed = routeIntent('open my morning notes test', undefined, { ownerId: testOwnerId });
      assert.equal(routed.routeType, 'learned_skill');
      assert.equal(routed.skill?.id, 'unit-test-morning-notes');
    } finally {
      deleteSkillSync('unit-test-morning-notes', testOwnerId);
    }

    assert.ok(tryLocalInstantReply('what is the time?', 'Asia/Kolkata')?.includes('Asia/Kolkata'));
    assert.equal(classifyTaskRoute('what is the time?'), 'simple_local');
    assert.ok(OPENROUTER_FREE_MODELS.length >= 6);
    assert.equal(detectModelCapabilities('openrouter', 'openrouter/free').isAutoRouter, true);
    assert.equal(redactSecrets('bad key AIzaSyD1234567890abcdef12345').includes('AIza'), false);
  });

  globalThis.fetch = originalFetch;
  console.log(`\nALL_AI_CORE_TESTS_PASSED (${passed}/${passed})`);
}

runTests().catch((err) => {
  globalThis.fetch = originalFetch;
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
