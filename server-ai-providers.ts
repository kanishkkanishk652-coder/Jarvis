/**
 * J.A.R.V.I.S. 2.0 — Unified Multi-Provider AI Engine & Adapters
 *
 * Implements a strict common adapter interface across:
 *   - Gemini (@google/genai Interactions API)
 *   - OpenRouter (https://openrouter.ai/api/v1 — repaired!)
 *   - Groq (https://api.groq.com/openai/v1)
 *   - OpenAI (https://api.openai.com/v1)
 *   - Anthropic (https://api.anthropic.com/v1)
 *   - Ollama (loopback / HTTPS OpenAI-compatible)
 *
 * Guarantees:
 *   - HTTP 200 with empty content, embedded error, or reasoning exhaustion is NEVER treated as success.
 *   - Provider-specific request formatting, response parsing, and capability detection.
 *   - Typed HTTP status error classification (400/401/402/403/404/408/413/429/5xx).
 *   - Raw API keys are NEVER logged or included in error messages.
 */

import { GoogleGenAI } from '@google/genai';
import { estimateTokens, type MinimalToolDef } from './server-ai-context.ts';

export type AdapterProviderId =
  | 'gemini'
  | 'openrouter'
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'ollama';

export type AiErrorKind =
  | 'bad_request'      // 400
  | 'auth'             // 401
  | 'payment'          // 402
  | 'permission'       // 403
  | 'not_found'        // 404
  | 'timeout'          // 408 / AbortError
  | 'too_large'        // 413
  | 'rate_limit'       // 429
  | 'server'           // 5xx
  | 'empty_response'   // HTTP 200 with null/empty content & no tool calls
  | 'reasoning_exhausted' // finish_reason=length with reasoning tokens and no visible output
  | 'malformed'        // Invalid JSON or missing choices/content
  | 'network'          // DNS/connection error
  | 'unsupported';     // Model lacks required capability

export class AiProviderError extends Error {
  readonly kind: AiErrorKind;
  readonly httpStatus: number;
  readonly provider: AdapterProviderId;
  readonly model: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly finishReason?: string;
  readonly returnedModel?: string;
  readonly returnedProvider?: string;

  constructor(opts: {
    message: string;
    kind: AiErrorKind;
    httpStatus: number;
    provider: AdapterProviderId;
    model: string;
    retryable: boolean;
    retryAfterMs?: number;
    finishReason?: string;
    returnedModel?: string;
    returnedProvider?: string;
  }) {
    super(opts.message);
    this.name = 'AiProviderError';
    this.kind = opts.kind;
    this.httpStatus = opts.httpStatus;
    this.provider = opts.provider;
    this.model = opts.model;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
    this.finishReason = opts.finishReason;
    this.returnedModel = opts.returnedModel;
    this.returnedProvider = opts.returnedProvider;
  }
}

export interface ModelCapabilities {
  provider: AdapterProviderId;
  model: string;
  supportsTools: boolean;
  supportsJsonMode: boolean;
  supportsVision: boolean;
  supportsStreaming: boolean;
  isFree: boolean;
  isAutoRouter: boolean;
  contextWindow: number;
  speedTier: 'fast' | 'balanced' | 'slow';
  reasoningTier: 'basic' | 'standard' | 'strong';
  notes?: string;
}

export interface OpenRouterCatalogEntry {
  id: string;
  label: string;
  isFree: boolean;
  isAutoRouter?: boolean;
  capabilities: Pick<ModelCapabilities, 'supportsTools' | 'supportsJsonMode' | 'supportsVision' | 'supportsStreaming' | 'contextWindow' | 'speedTier' | 'reasoningTier'>;
  note?: string;
}

export const OPENROUTER_FREE_MODELS: OpenRouterCatalogEntry[] = [
  {
    id: 'meta-llama/llama-3.3-70b-instruct:free',
    label: 'Llama 3.3 70B Instruct (Free)',
    isFree: true,
    capabilities: {
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: false,
      supportsStreaming: true,
      contextWindow: 65536,
      speedTier: 'balanced',
      reasoningTier: 'strong',
    },
    note: 'Reliable individual free model for chat and basic tool calls.',
  },
  {
    id: 'google/gemma-3-27b-it:free',
    label: 'Gemma 3 27B IT (Free)',
    isFree: true,
    capabilities: {
      supportsTools: false,
      supportsJsonMode: false,
      supportsVision: true,
      supportsStreaming: true,
      contextWindow: 96000,
      speedTier: 'balanced',
      reasoningTier: 'standard',
    },
    note: 'Good vision + text quality; no native function calling.',
  },
  {
    id: 'mistralai/mistral-small-3.1-24b-instruct:free',
    label: 'Mistral Small 3.1 24B (Free)',
    isFree: true,
    capabilities: {
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: true,
      supportsStreaming: true,
      contextWindow: 96000,
      speedTier: 'fast',
      reasoningTier: 'standard',
    },
    note: 'Fast free model with vision and tool-calling support.',
  },
  {
    id: 'qwen/qwen3-235b-a22b:free',
    label: 'Qwen 3 235B (Free)',
    isFree: true,
    capabilities: {
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: false,
      supportsStreaming: true,
      contextWindow: 40960,
      speedTier: 'balanced',
      reasoningTier: 'strong',
    },
    note: 'Strong reasoning model (watch reasoning budget on short max_tokens).',
  },
  {
    id: 'qwen/qwen3-coder:free',
    label: 'Qwen 3 Coder (Free)',
    isFree: true,
    capabilities: {
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: false,
      supportsStreaming: true,
      contextWindow: 128000,
      speedTier: 'balanced',
      reasoningTier: 'strong',
    },
    note: 'Tuned for code and structured JSON tasks.',
  },
  {
    id: 'deepseek/deepseek-r1-0528:free',
    label: 'DeepSeek R1 (Free Reasoning)',
    isFree: true,
    capabilities: {
      supportsTools: false,
      supportsJsonMode: false,
      supportsVision: false,
      supportsStreaming: true,
      contextWindow: 65536,
      speedTier: 'slow',
      reasoningTier: 'strong',
    },
    note: 'Deep reasoning only; slower and may exhaust short token limits before final text.',
  },
  {
    id: 'openrouter/free',
    label: 'OpenRouter Free Auto-Router',
    isFree: true,
    isAutoRouter: true,
    capabilities: {
      supportsTools: false,
      supportsJsonMode: false,
      supportsVision: false,
      supportsStreaming: true,
      contextWindow: 32768,
      speedTier: 'balanced',
      reasoningTier: 'standard',
    },
    note: 'Auto-routes to a changing free model. Capabilities vary per call; pick a specific model above for stability.',
  },
];

export interface TokenUsageReport {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  usageSource: 'actual' | 'estimated';
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AdapterMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolCalls?: NormalizedToolCall[];
}

export interface GenerateRequest {
  system?: string;
  messages: AdapterMessage[];
  tools?: MinimalToolDef[];
  maxOutputTokens?: number;
  temperature?: number;
  thinkingLevel?: 'minimal' | 'low' | 'medium';
  timeoutMs?: number;
  image?: { mimeType: string; data: string };
  jsonSchema?: Record<string, unknown>;
  jsonMode?: boolean;
  origin?: string;
  signal?: AbortSignal;
  rawGeminiSteps?: Array<Record<string, unknown>>;
}

function linkAbortSignal(external: AbortSignal | undefined, internal: AbortController): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    internal.abort(external.reason);
    return () => {};
  }
  const onAbort = () => internal.abort(external.reason);
  external.addEventListener('abort', onAbort, { once: true });
  return () => external.removeEventListener('abort', onAbort);
}

export interface GenerateResponse {
  text: string;
  toolCalls: NormalizedToolCall[];
  finishReason?: string;
  provider: AdapterProviderId;
  requestedModel: string;
  returnedModel: string;
  returnedProvider?: string;
  latencyMs: number;
  ttftMs?: number;
  usage: TokenUsageReport;
  warnings: string[];
  rawGeminiSteps?: Array<Record<string, unknown>>;
}

export interface StreamChunk {
  type: 'delta' | 'done';
  text?: string;
  response?: GenerateResponse;
}

export interface ConnectionTestResult {
  ok: boolean;
  provider: AdapterProviderId;
  requestedModel: string;
  returnedModel?: string;
  returnedProvider?: string;
  httpStatus: number;
  errorKind?: AiErrorKind;
  message: string;
  latencyMs: number;
  usage?: TokenUsageReport;
  capabilities: ModelCapabilities;
  testedAt: number;
}

export interface AdapterConfig {
  provider: AdapterProviderId;
  apiKey: string;
  baseUrl?: string;
  model: string;
  origin?: string;
}

export interface AiProviderAdapter {
  readonly provider: AdapterProviderId;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  connect(): void;
  testConnection(timeoutMs?: number): Promise<ConnectionTestResult>;
  generateResponse(req: GenerateRequest): Promise<GenerateResponse>;
  streamResponse(req: GenerateRequest): AsyncGenerator<StreamChunk, GenerateResponse, void>;
  generateStructuredResponse(req: GenerateRequest): Promise<{ parsed: Record<string, unknown>; response: GenerateResponse }>;
  executeToolCall(
    req: GenerateRequest,
    toolCalls: NormalizedToolCall[],
    results: Array<{ id: string; name: string; result: Record<string, unknown> }>,
    priorAssistant?: { text?: string; rawGeminiSteps?: Array<Record<string, unknown>> }
  ): Promise<GenerateResponse>;
  getUsage(): TokenUsageReport;
  getProviderStatus(): {
    provider: AdapterProviderId;
    model: string;
    connected: boolean;
    lastLatencyMs: number;
    lastError?: string;
    capabilities: ModelCapabilities;
  };
}

/** Strips accidental API keys from error messages before logging/returning. */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    .replace(/\b(AIza[0-9A-Za-z\-_]{12,}|sk-[A-Za-z0-9_\-]{12,}|gsk_[A-Za-z0-9_\-]{12,}|tvly-[A-Za-z0-9_\-]{12,}|Bearer\s+[A-Za-z0-9._\-]{12,})/gi, '[REDACTED]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 260);
}

/** Parses Retry-After header (seconds or HTTP-date) into ms, bounded safely. */
export function parseRetryAfterMs(headerVal: string | null | undefined): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(60_000, Math.max(500, Math.round(Number(trimmed) * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(60_000, Math.max(500, delta));
  }
  return undefined;
}

/** Classifies HTTP status into an actionable AiProviderError with strict retry semantics. */
export function classifyHttpError(opts: {
  provider: AdapterProviderId;
  model: string;
  httpStatus: number;
  rawMessage: string;
  retryAfterMs?: number;
}): AiProviderError {
  const detail = redactSecrets(opts.rawMessage);
  const s = opts.httpStatus;
  if (s === 400) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 400,
      kind: 'bad_request',
      retryable: false,
      message: `Invalid request (400)${detail ? `: ${detail}` : '.'}`,
    });
  }
  if (s === 401) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 401,
      kind: 'auth',
      retryable: false,
      message: `Authentication failed (401): invalid or expired API key for ${opts.provider}.`,
    });
  }
  if (s === 402) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 402,
      kind: 'payment',
      retryable: false,
      message: `Payment or credit restriction (402) on ${opts.provider}${detail ? `: ${detail}` : '.'}`,
    });
  }
  if (s === 403) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 403,
      kind: 'permission',
      retryable: false,
      message: `Permission denied (403) for ${opts.provider}${detail ? `: ${detail}` : '.'}`,
    });
  }
  if (s === 404) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 404,
      kind: 'not_found',
      retryable: false,
      message: `Model or endpoint unavailable (404): "${opts.model}" on ${opts.provider}${detail ? ` — ${detail}` : '.'}`,
    });
  }
  if (s === 408) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 408,
      kind: 'timeout',
      retryable: true,
      message: `Request timed out (408) waiting for ${opts.provider}.`,
    });
  }
  if (s === 413) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 413,
      kind: 'too_large',
      retryable: false,
      message: `Request too large (413) for ${opts.model}. Reduce context size or screenshot resolution.`,
    });
  }
  if (s === 429) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: 429,
      kind: 'rate_limit',
      retryable: true,
      retryAfterMs: opts.retryAfterMs,
      message: `Rate limit reached (429) on ${opts.provider}${opts.retryAfterMs ? ` (retry in ${Math.ceil(opts.retryAfterMs / 1000)}s)` : ''}${detail ? `: ${detail}` : '.'}`,
    });
  }
  if (s >= 500) {
    return new AiProviderError({
      provider: opts.provider,
      model: opts.model,
      httpStatus: s,
      kind: 'server',
      retryable: true,
      retryAfterMs: opts.retryAfterMs,
      message: `Provider-side failure (${s}) on ${opts.provider}${detail ? `: ${detail}` : '.'}`,
    });
  }
  return new AiProviderError({
    provider: opts.provider,
    model: opts.model,
    httpStatus: s || 500,
    kind: 'network',
    retryable: false,
    message: `Request failed (${s || 'error'}) on ${opts.provider}${detail ? `: ${detail}` : '.'}`,
  });
}

/** Detects capabilities per provider + model identifier. */
export function detectModelCapabilities(provider: AdapterProviderId, rawModel: string): ModelCapabilities {
  const model = (rawModel || '').trim();
  const low = model.toLowerCase();

  if (provider === 'gemini') {
    const isLite = low.includes('flash-lite');
    const isPro = low.includes('neon') || low.includes('carbon') || low.includes('argon') || low.includes('pro');
    return {
      provider,
      model,
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: true,
      supportsStreaming: true,
      isFree: !isPro,
      isAutoRouter: false,
      contextWindow: 1_000_000,
      speedTier: isLite ? 'fast' : isPro ? 'slow' : 'fast',
      reasoningTier: isPro ? 'strong' : isLite ? 'basic' : 'standard',
    };
  }

  if (provider === 'openrouter') {
    const catalog = OPENROUTER_FREE_MODELS.find((c) => c.id.toLowerCase() === low);
    if (catalog) {
      return {
        provider,
        model: catalog.id,
        ...catalog.capabilities,
        isFree: catalog.isFree,
        isAutoRouter: Boolean(catalog.isAutoRouter),
        notes: catalog.note,
      };
    }
    const isFree = low.endsWith(':free') || low === 'openrouter/free';
    const isAutoRouter = low === 'openrouter/free' || low === 'openrouter/auto';
    const isReasoningOnly = /\b(r1|qwq|o1|reasoning)\b/i.test(low);
    const likelyVision = /\b(vision|vl|gemini|gpt-4o|claude|gemma-3|mistral-small-3\.1|llama-3\.2-11b|llama-3\.2-90b)\b/i.test(low);
    return {
      provider,
      model,
      supportsTools: !isAutoRouter && !isReasoningOnly && !low.includes('gemma-3'),
      supportsJsonMode: !isAutoRouter && !isReasoningOnly && !low.includes('gemma-3'),
      supportsVision: likelyVision,
      supportsStreaming: true,
      isFree,
      isAutoRouter,
      contextWindow: isFree ? 32768 : 128000,
      speedTier: isReasoningOnly ? 'slow' : 'balanced',
      reasoningTier: isReasoningOnly ? 'strong' : 'standard',
      notes: isAutoRouter
        ? 'Auto-router changes actual model per request; capabilities cannot be guaranteed.'
        : undefined,
    };
  }

  if (provider === 'groq') {
    const likelyVision = /\b(vision|llama-4-scout|llama-4-maverick)\b/i.test(low);
    return {
      provider,
      model,
      supportsTools: !likelyVision,
      supportsJsonMode: true,
      supportsVision: likelyVision,
      supportsStreaming: true,
      isFree: true,
      isAutoRouter: false,
      contextWindow: 128000,
      speedTier: 'fast',
      reasoningTier: low.includes('70b') ? 'strong' : 'standard',
    };
  }

  if (provider === 'openai') {
    const isReasoning = /^o[134]/i.test(low);
    return {
      provider,
      model,
      supportsTools: true,
      supportsJsonMode: true,
      supportsVision: !low.includes('o1-mini'),
      supportsStreaming: true,
      isFree: false,
      isAutoRouter: false,
      contextWindow: 128000,
      speedTier: low.includes('mini') || low.includes('nano') ? 'fast' : 'balanced',
      reasoningTier: isReasoning ? 'strong' : 'standard',
    };
  }

  if (provider === 'anthropic') {
    return {
      provider,
      model,
      supportsTools: true,
      supportsJsonMode: false, // uses prompt/tool schema rather than OpenAI json_object
      supportsVision: true,
      supportsStreaming: true,
      isFree: false,
      isAutoRouter: false,
      contextWindow: 200000,
      speedTier: low.includes('haiku') ? 'fast' : 'balanced',
      reasoningTier: low.includes('opus') || low.includes('sonnet') ? 'strong' : 'standard',
    };
  }

  // Ollama / Local OpenAI-compatible
  return {
    provider: 'ollama',
    model,
    supportsTools: /\b(llama3\.[123]|qwen|mistral|tool)\b/i.test(low),
    supportsJsonMode: true,
    supportsVision: /\b(llava|vision|gemma3|qwen.*vl)\b/i.test(low),
    supportsStreaming: true,
    isFree: true,
    isAutoRouter: false,
    contextWindow: 32768,
    speedTier: 'balanced',
    reasoningTier: 'standard',
  };
}

/** Robust JSON extraction from model text (handles markdown code fences and trailing prose). */
export function parseStrictJsonObject(rawText: string): Record<string, unknown> {
  const cleaned = String(rawText ?? '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!cleaned) return {};
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { items: parsed };
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // fall through
      }
    }
    return {};
  }
}

function buildHeaders(cfg: AdapterConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.provider === 'anthropic') {
    headers['x-api-key'] = cfg.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  if (cfg.provider === 'openrouter') {
    headers['HTTP-Referer'] =
      process.env.APP_URL?.trim() ||
      (cfg.origin && /^https?:\/\//i.test(cfg.origin) ? cfg.origin : 'http://localhost:3000');
    headers['X-Title'] = 'J.A.R.V.I.S. Command Center';
  }
  return headers;
}

function normalizeTextContent(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function createZeroUsage(): TokenUsageReport {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, usageSource: 'estimated' };
}

function buildUsageFromInput(
  rawUsage: Record<string, unknown> | undefined,
  promptText: string,
  outputText: string
): TokenUsageReport {
  if (rawUsage) {
    const inp = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? rawUsage.total_input_tokens ?? NaN);
    const out = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? rawUsage.total_output_tokens ?? NaN);
    const compDetails = rawUsage.completion_tokens_details as Record<string, unknown> | undefined;
    const reasoning = Number(
      compDetails?.reasoning_tokens ?? rawUsage.reasoning_tokens ?? rawUsage.total_thought_tokens ?? 0
    );
    const total = Number(rawUsage.total_tokens ?? (Number.isFinite(inp) && Number.isFinite(out) ? inp + out : NaN));
    if (Number.isFinite(inp) && Number.isFinite(out) && (inp > 0 || out > 0)) {
      return {
        inputTokens: Math.max(0, Math.round(inp)),
        outputTokens: Math.max(0, Math.round(out)),
        reasoningTokens: Number.isFinite(reasoning) ? Math.max(0, Math.round(reasoning)) : 0,
        totalTokens: Number.isFinite(total) ? Math.max(0, Math.round(total)) : Math.round(inp + out),
        usageSource: 'actual',
      };
    }
  }
  const inputTokens = estimateTokens(promptText);
  const outputTokens = estimateTokens(outputText);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens: 0,
    totalTokens: inputTokens + outputTokens,
    usageSource: 'estimated',
  };
}

/**
 * Validates HTTP 200 OpenAI-compatible/OpenRouter JSON payloads strictly.
 * NEVER accepts embedded `error` objects, missing `choices`, or empty text with no tool calls.
 */
export function parseOpenAiCompatibleResponse(opts: {
  data: unknown;
  provider: AdapterProviderId;
  requestedModel: string;
  latencyMs: number;
  promptTextForEstimate: string;
}): GenerateResponse {
  const payload = (opts.data && typeof opts.data === 'object' ? opts.data : null) as Record<string, unknown> | null;
  if (!payload) {
    throw new AiProviderError({
      provider: opts.provider,
      model: opts.requestedModel,
      httpStatus: 502,
      kind: 'malformed',
      retryable: true,
      message: `${opts.provider} returned a malformed (non-JSON) response.`,
    });
  }

  // OpenRouter & some gateways return HTTP 200 with an embedded `error` object!
  if (payload.error && typeof payload.error === 'object') {
    const errObj = payload.error as Record<string, unknown>;
    const code = Number(errObj.code ?? 502);
    const msg = String(errObj.message ?? 'Upstream provider error inside HTTP 200 response.');
    throw classifyHttpError({
      provider: opts.provider,
      model: opts.requestedModel,
      httpStatus: Number.isFinite(code) && code >= 400 ? code : 502,
      rawMessage: msg,
    });
  }

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = (choices[0] && typeof choices[0] === 'object' ? choices[0] : null) as Record<string, unknown> | null;
  if (!first) {
    throw new AiProviderError({
      provider: opts.provider,
      model: opts.requestedModel,
      httpStatus: 502,
      kind: 'malformed',
      retryable: true,
      message: `${opts.provider} returned HTTP 200 with no choices.`,
    });
  }

  const msg = (first.message && typeof first.message === 'object' ? first.message : {}) as Record<string, unknown>;
  const returnedModel = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : opts.requestedModel;
  const returnedProvider = typeof payload.provider === 'string' && payload.provider.trim() ? payload.provider.trim() : undefined;
  const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : undefined;
  const warnings: string[] = [];

  if (opts.provider === 'openrouter' && (opts.requestedModel === 'openrouter/free' || opts.requestedModel === 'openrouter/auto')) {
    warnings.push(`Auto-routed via ${opts.requestedModel} to "${returnedModel}"${returnedProvider ? ` (${returnedProvider})` : ''}.`);
  }

  const text = normalizeTextContent(msg.content);
  const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const toolCalls: NormalizedToolCall[] = rawToolCalls
    .map((tc, idx) => {
      if (!tc || typeof tc !== 'object') return null;
      const rec = tc as Record<string, unknown>;
      const fn = (rec.function && typeof rec.function === 'object' ? rec.function : {}) as Record<string, unknown>;
      const name = typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!name) return null;
      return {
        id: typeof rec.id === 'string' && rec.id ? rec.id : `call_${idx}`,
        name,
        arguments: safeParseToolArgs(fn.arguments),
      };
    })
    .filter((x): x is NormalizedToolCall => Boolean(x));

  const usage = buildUsageFromInput(
    payload.usage && typeof payload.usage === 'object' ? (payload.usage as Record<string, unknown>) : undefined,
    opts.promptTextForEstimate,
    text
  );

  // Detect reasoning-budget exhaustion (HTTP 200, empty text, finish_reason='length', reasoning tokens > 0)
  const hasReasoningText = typeof msg.reasoning === 'string' && msg.reasoning.trim().length > 0;
  if (!text && toolCalls.length === 0) {
    if (finishReason === 'length' && (usage.reasoningTokens > 0 || hasReasoningText)) {
      throw new AiProviderError({
        provider: opts.provider,
        model: opts.requestedModel,
        returnedModel,
        returnedProvider,
        finishReason,
        httpStatus: 502,
        kind: 'reasoning_exhausted',
        retryable: true,
        message: `${returnedModel} exhausted its output token budget on internal reasoning and returned empty text. Increase max tokens or choose a non-reasoning model.`,
      });
    }
    throw new AiProviderError({
      provider: opts.provider,
      model: opts.requestedModel,
      returnedModel,
      returnedProvider,
      finishReason,
      httpStatus: 502,
      kind: 'empty_response',
      retryable: true,
      message: `${opts.provider} (${returnedModel}) returned HTTP 200 with empty content${finishReason ? ` (finish_reason: ${finishReason})` : ''}.`,
    });
  }

  return {
    text,
    toolCalls,
    finishReason,
    provider: opts.provider,
    requestedModel: opts.requestedModel,
    returnedModel,
    returnedProvider,
    latencyMs: opts.latencyMs,
    usage,
    warnings,
  };
}

/** Shared helper for SSE lines in OpenAI/OpenRouter/Groq/Ollama streaming responses. */
async function* readSseJsonStream(
  resp: Response,
  timeoutSignal: AbortSignal
): AsyncGenerator<Record<string, unknown>, void, void> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (!timeoutSignal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') return;
        try {
          const parsed = JSON.parse(dataStr);
          if (parsed && typeof parsed === 'object') {
            yield parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed keepalive fragments
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

/** Base class storing latest usage & latency state for adapters. */
abstract class BaseAdapter implements AiProviderAdapter {
  readonly provider: AdapterProviderId;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  protected readonly cfg: AdapterConfig;
  protected lastUsage: TokenUsageReport = createZeroUsage();
  protected lastLatencyMs = 0;
  protected lastError?: string;
  protected connected = false;

  constructor(cfg: AdapterConfig) {
    this.cfg = cfg;
    this.provider = cfg.provider;
    this.model = cfg.model;
    this.capabilities = detectModelCapabilities(cfg.provider, cfg.model);
  }

  connect(): void {
    // Stateless HTTP/SDK initialization; validated strictly by testConnection()
  }

  abstract generateResponse(req: GenerateRequest): Promise<GenerateResponse>;
  abstract streamResponse(req: GenerateRequest): AsyncGenerator<StreamChunk, GenerateResponse, void>;
  abstract executeToolCall(
    req: GenerateRequest,
    toolCalls: NormalizedToolCall[],
    results: Array<{ id: string; name: string; result: Record<string, unknown> }>,
    priorAssistant?: { text?: string; rawGeminiSteps?: Array<Record<string, unknown>> }
  ): Promise<GenerateResponse>;

  async testConnection(timeoutMs = 10_000): Promise<ConnectionTestResult> {
    const start = Date.now();
    try {
      const resp = await this.generateResponse({
        system: 'Connection health check. Reply with OK.',
        messages: [{ role: 'user', content: 'OK' }],
        maxOutputTokens: this.provider === 'openrouter' && /r1|reason/i.test(this.model) ? 256 : 64,
        thinkingLevel: 'minimal',
        timeoutMs,
      });
      this.connected = true;
      this.lastError = undefined;
      this.lastLatencyMs = resp.latencyMs;
      const autoNote = resp.warnings.length > 0 ? ` ${resp.warnings[0]}` : '';
      return {
        ok: true,
        provider: this.provider,
        requestedModel: this.model,
        returnedModel: resp.returnedModel,
        returnedProvider: resp.returnedProvider,
        httpStatus: 200,
        message: `Connected & verified (${resp.returnedModel}, ${resp.latencyMs}ms).${autoNote}`,
        latencyMs: resp.latencyMs,
        usage: resp.usage,
        capabilities: this.capabilities,
        testedAt: Date.now(),
      };
    } catch (err) {
      this.connected = false;
      const aiErr =
        err instanceof AiProviderError
          ? err
          : new AiProviderError({
              provider: this.provider,
              model: this.model,
              httpStatus: 500,
              kind: 'network',
              retryable: false,
              message: redactSecrets(err instanceof Error ? err.message : 'Connection test failed.'),
            });
      this.lastError = aiErr.message;
      this.lastLatencyMs = Date.now() - start;
      return {
        ok: false,
        provider: this.provider,
        requestedModel: this.model,
        returnedModel: aiErr.returnedModel,
        returnedProvider: aiErr.returnedProvider,
        httpStatus: aiErr.httpStatus,
        errorKind: aiErr.kind,
        message: aiErr.message,
        latencyMs: this.lastLatencyMs,
        capabilities: this.capabilities,
        testedAt: Date.now(),
      };
    }
  }

  async generateStructuredResponse(
    req: GenerateRequest
  ): Promise<{ parsed: Record<string, unknown>; response: GenerateResponse }> {
    const response = await this.generateResponse({
      ...req,
      jsonMode: this.capabilities.supportsJsonMode,
    });
    const parsed = parseStrictJsonObject(response.text);
    if (Object.keys(parsed).length === 0 && !response.text.trim().startsWith('{')) {
      throw new AiProviderError({
        provider: this.provider,
        model: this.model,
        returnedModel: response.returnedModel,
        httpStatus: 502,
        kind: 'malformed',
        retryable: true,
        message: `${response.returnedModel} did not return valid JSON.`,
      });
    }
    return { parsed, response };
  }

  getUsage(): TokenUsageReport {
    return this.lastUsage;
  }

  getProviderStatus() {
    return {
      provider: this.provider,
      model: this.model,
      connected: this.connected,
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError,
      capabilities: this.capabilities,
    };
  }
}

/** Shared OpenAI-compatible adapter used by OpenRouter, Groq, OpenAI, and Ollama. */
export class OpenAiCompatibleAdapter extends BaseAdapter {
  private readonly endpointUrl: string;

  constructor(cfg: AdapterConfig) {
    super(cfg);
    const base =
      cfg.baseUrl?.replace(/\/+$/, '') ||
      (cfg.provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : cfg.provider === 'groq'
          ? 'https://api.groq.com/openai/v1'
          : 'https://api.openai.com/v1');
    this.endpointUrl = `${base}/chat/completions`;
  }

  private buildBody(req: GenerateRequest, stream: boolean): Record<string, unknown> {
    const messages: Array<Record<string, unknown>> = [];
    const hasSystemMsg = req.messages.some((m) => m.role === 'system');
    if (req.system && !hasSystemMsg) {
      messages.push({ role: 'system', content: req.system });
    }
    for (const m of req.messages) {
      if (m.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: m.toolCallId || 'call_0', content: m.content });
      } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        // Strictly emit standard OpenAI assistant tool_calls shape (strip non-standard fields like reasoning/refusal)
        messages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
          })),
        });
      } else if (m.role === 'user' && req.image && m === req.messages[req.messages.length - 1]) {
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: m.content },
            { type: 'image_url', image_url: { url: `data:${req.image.mimeType};base64,${req.image.data}` } },
          ],
        });
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream,
    };
    if (stream && (this.provider === 'openai' || this.provider === 'openrouter' || this.provider === 'groq')) {
      body.stream_options = { include_usage: true };
    }
    if (typeof req.maxOutputTokens === 'number' && req.maxOutputTokens > 0) {
      body.max_tokens = Math.round(req.maxOutputTokens);
    }
    if (typeof req.temperature === 'number') {
      body.temperature = req.temperature;
    }
    if (req.tools && req.tools.length > 0 && this.capabilities.supportsTools) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (req.jsonMode && this.capabilities.supportsJsonMode && this.provider !== 'openrouter') {
      body.response_format = { type: 'json_object' };
    } else if (req.jsonMode && this.provider === 'openrouter' && this.capabilities.supportsJsonMode && !this.capabilities.isAutoRouter) {
      body.response_format = { type: 'json_object' };
    }
    return body;
  }

  async generateResponse(req: GenerateRequest): Promise<GenerateResponse> {
    if (req.image && !this.capabilities.supportsVision) {
      throw new AiProviderError({
        provider: this.provider,
        model: this.model,
        httpStatus: 400,
        kind: 'unsupported',
        retryable: false,
        message: `${this.model} on ${this.provider} does not support image/vision inputs. Select a vision-capable model or switch provider.`,
      });
    }
    const timeoutMs = req.timeoutMs ?? (this.provider === 'groq' ? 12_000 : 20_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;

    try {
      const resp = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: buildHeaders({ ...this.cfg, origin: req.origin ?? this.cfg.origin }),
        body: JSON.stringify(this.buildBody(req, false)),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const rawText = await resp.text();
      let data: unknown = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (!resp.ok) {
        const errObj = (data as { error?: { message?: string } | string } | null)?.error;
        const rawErr =
          typeof errObj === 'string'
            ? errObj
            : typeof errObj?.message === 'string'
              ? errObj.message
              : rawText.slice(0, 200);
        throw classifyHttpError({
          provider: this.provider,
          model: this.model,
          httpStatus: resp.status,
          rawMessage: rawErr,
          retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
        });
      }

      const parsed = parseOpenAiCompatibleResponse({
        data,
        provider: this.provider,
        requestedModel: this.model,
        latencyMs,
        promptTextForEstimate: promptEst,
      });

      this.connected = true;
      this.lastLatencyMs = latencyMs;
      this.lastUsage = parsed.usage;
      this.lastError = undefined;
      return parsed;
    } catch (err) {
      if (err instanceof AiProviderError) {
        this.lastError = err.message;
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        const e = classifyHttpError({
          provider: this.provider,
          model: this.model,
          httpStatus: 408,
          rawMessage: `Timed out after ${timeoutMs}ms`,
        });
        this.lastError = e.message;
        throw e;
      }
      const netErr = new AiProviderError({
        provider: this.provider,
        model: this.model,
        httpStatus: 503,
        kind: 'network',
        retryable: true,
        message: `Network error reaching ${this.provider}: ${redactSecrets(err instanceof Error ? err.message : 'connection failed')}`,
      });
      this.lastError = netErr.message;
      throw netErr;
    } finally {
      clearTimeout(timer);
    }
  }

  async *streamResponse(req: GenerateRequest): AsyncGenerator<StreamChunk, GenerateResponse, void> {
    const timeoutMs = req.timeoutMs ?? 25_000;
    const controller = new AbortController();
    const unlinkSignal = linkAbortSignal(req.signal, controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;

    try {
      const resp = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: buildHeaders({ ...this.cfg, origin: req.origin ?? this.cfg.origin }),
        body: JSON.stringify(this.buildBody(req, true)),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const rawErr = await resp.text().catch(() => '');
        let msg = rawErr.slice(0, 200);
        try {
          const parsed = JSON.parse(rawErr);
          msg = String(parsed?.error?.message ?? msg);
        } catch {
          // keep text
        }
        throw classifyHttpError({
          provider: this.provider,
          model: this.model,
          httpStatus: resp.status,
          rawMessage: msg,
          retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
        });
      }

      let fullText = '';
      let ttftMs: number | undefined;
      let returnedModel = this.model;
      let returnedProvider: string | undefined;
      let finishReason: string | undefined;
      let rawUsage: Record<string, unknown> | undefined;
      const toolAcc = new Map<number, { id: string; name: string; args: string }>();

      for await (const chunk of readSseJsonStream(resp, controller.signal)) {
        if (chunk.error && typeof chunk.error === 'object') {
          const errObj = chunk.error as Record<string, unknown>;
          throw classifyHttpError({
            provider: this.provider,
            model: this.model,
            httpStatus: Number(errObj.code ?? 502),
            rawMessage: String(errObj.message ?? 'Stream error'),
          });
        }
        if (typeof chunk.model === 'string' && chunk.model.trim()) returnedModel = chunk.model.trim();
        if (typeof chunk.provider === 'string' && chunk.provider.trim()) returnedProvider = chunk.provider.trim();
        if (chunk.usage && typeof chunk.usage === 'object') rawUsage = chunk.usage as Record<string, unknown>;

        const choice = (Array.isArray(chunk.choices) ? chunk.choices[0] : null) as Record<string, unknown> | null;
        if (!choice) continue;
        if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        const delta = (choice.delta && typeof choice.delta === 'object' ? choice.delta : {}) as Record<string, unknown>;
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
          fullText += delta.content;
          yield { type: 'delta', text: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const r = tc as Record<string, unknown>;
            const idx = Number(r.index ?? 0);
            const fn = (r.function && typeof r.function === 'object' ? r.function : {}) as Record<string, unknown>;
            const existing = toolAcc.get(idx) ?? { id: `call_${idx}`, name: '', args: '' };
            if (typeof r.id === 'string' && r.id) existing.id = r.id;
            if (typeof fn.name === 'string' && fn.name) existing.name += fn.name;
            if (typeof fn.arguments === 'string' && fn.arguments) existing.args += fn.arguments;
            toolAcc.set(idx, existing);
          }
        }
      }

      const toolCalls: NormalizedToolCall[] = Array.from(toolAcc.values())
        .filter((t) => Boolean(t.name))
        .map((t) => ({ id: t.id, name: t.name, arguments: safeParseToolArgs(t.args) }));

      const cleanText = fullText.trim();
      const usage = buildUsageFromInput(rawUsage, promptEst, cleanText);
      if (!cleanText && toolCalls.length === 0) {
        throw new AiProviderError({
          provider: this.provider,
          model: this.model,
          returnedModel,
          returnedProvider,
          finishReason,
          httpStatus: 502,
          kind: finishReason === 'length' && usage.reasoningTokens > 0 ? 'reasoning_exhausted' : 'empty_response',
          retryable: true,
          message: `${this.provider} (${returnedModel}) stream ended with empty content.`,
        });
      }

      const finalResp: GenerateResponse = {
        text: cleanText,
        toolCalls,
        finishReason,
        provider: this.provider,
        requestedModel: this.model,
        returnedModel,
        returnedProvider,
        latencyMs: Date.now() - startedAt,
        ttftMs,
        usage,
        warnings:
          this.provider === 'openrouter' && this.capabilities.isAutoRouter
            ? [`Auto-routed via ${this.model} to "${returnedModel}".`]
            : [],
      };
      this.connected = true;
      this.lastLatencyMs = finalResp.latencyMs;
      this.lastUsage = finalResp.usage;
      yield { type: 'done', response: finalResp };
      return finalResp;
    } catch (err) {
      if (req.signal?.aborted) {
        return {
          text: '',
          toolCalls: [],
          finishReason: 'aborted',
          provider: this.provider,
          requestedModel: this.model,
          returnedModel: this.model,
          latencyMs: Date.now() - startedAt,
          usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, usageSource: 'estimated' },
          warnings: [],
        };
      }
      if (err instanceof AiProviderError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw classifyHttpError({
          provider: this.provider,
          model: this.model,
          httpStatus: 408,
          rawMessage: `Stream timed out after ${timeoutMs}ms`,
        });
      }
      throw new AiProviderError({
        provider: this.provider,
        model: this.model,
        httpStatus: 503,
        kind: 'network',
        retryable: true,
        message: `Stream error on ${this.provider}: ${redactSecrets(err instanceof Error ? err.message : 'failed')}`,
      });
    } finally {
      unlinkSignal();
      clearTimeout(timer);
    }
  }

  async executeToolCall(
    req: GenerateRequest,
    toolCalls: NormalizedToolCall[],
    results: Array<{ id: string; name: string; result: Record<string, unknown> }>,
    priorAssistant?: { text?: string }
  ): Promise<GenerateResponse> {
    return this.generateResponse({
      ...req,
      messages: [
        ...req.messages,
        { role: 'assistant', content: priorAssistant?.text ?? '', toolCalls },
        ...results.map((r) => ({
          role: 'tool' as const,
          toolCallId: r.id,
          content: JSON.stringify(r.result),
        })),
      ],
    });
  }
}

/** Anthropic Claude Messages adapter. */
export class AnthropicAdapter extends BaseAdapter {
  private readonly endpointUrl: string;

  constructor(cfg: AdapterConfig) {
    super(cfg);
    this.endpointUrl = `${(cfg.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/messages`;
  }

  private buildBody(req: GenerateRequest, stream: boolean): Record<string, unknown> {
    const messages: Array<Record<string, unknown>> = [];
    for (const m of req.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: m.toolCallId || 'tool_0', content: m.content };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          (prev.content as Array<Record<string, unknown>>).push(block);
        } else {
          messages.push({ role: 'user', content: [block] });
        }
        continue;
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments ?? {} });
        }
        messages.push({ role: 'assistant', content: blocks });
        continue;
      }
      const isLastUser = m.role === 'user' && m === req.messages[req.messages.length - 1];
      if (isLastUser && req.image) {
        messages.push({
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: req.image.mimeType, data: req.image.data } },
            { type: 'text', text: m.content },
          ],
        });
      } else {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === m.role && typeof prev.content === 'string') {
          prev.content = `${prev.content}\n${m.content}`;
        } else {
          messages.push({ role: m.role, content: m.content || ' ' });
        }
      }
    }
    if (messages.length === 0 || messages[0].role !== 'user') {
      messages.unshift({ role: 'user', content: '[Session started]' });
    }

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: req.maxOutputTokens ?? 1024,
      messages,
      stream,
    };
    if (req.system) body.system = req.system;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    return body;
  }

  async generateResponse(req: GenerateRequest): Promise<GenerateResponse> {
    const timeoutMs = req.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;

    try {
      const resp = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: buildHeaders(this.cfg),
        body: JSON.stringify(this.buildBody(req, false)),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const rawText = await resp.text();
      let data: Record<string, unknown> | null = null;
      try {
        data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      } catch {
        data = null;
      }
      if (!resp.ok) {
        const errObj = data?.error as Record<string, unknown> | undefined;
        throw classifyHttpError({
          provider: 'anthropic',
          model: this.model,
          httpStatus: resp.status,
          rawMessage: String(errObj?.message ?? rawText.slice(0, 200)),
          retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
        });
      }
      const blocks = Array.isArray(data?.content) ? (data!.content as Array<Record<string, unknown>>) : [];
      const text = blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => String(b.text))
        .join(' ')
        .trim();
      const toolCalls: NormalizedToolCall[] = blocks
        .filter((b) => b.type === 'tool_use' && typeof b.name === 'string' && typeof b.id === 'string')
        .map((b) => ({
          id: String(b.id),
          name: String(b.name),
          arguments: safeParseToolArgs(b.input),
        }));
      if (!text && toolCalls.length === 0) {
        throw new AiProviderError({
          provider: 'anthropic',
          model: this.model,
          httpStatus: 502,
          kind: 'empty_response',
          retryable: true,
          message: `Anthropic (${this.model}) returned HTTP 200 with empty content.`,
        });
      }
      const usage = buildUsageFromInput(data?.usage as Record<string, unknown> | undefined, promptEst, text);
      this.connected = true;
      this.lastLatencyMs = latencyMs;
      this.lastUsage = usage;
      return {
        text,
        toolCalls,
        finishReason: typeof data?.stop_reason === 'string' ? data.stop_reason : undefined,
        provider: 'anthropic',
        requestedModel: this.model,
        returnedModel: typeof data?.model === 'string' ? data.model : this.model,
        latencyMs,
        usage,
        warnings: [],
      };
    } catch (err) {
      if (err instanceof AiProviderError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw classifyHttpError({ provider: 'anthropic', model: this.model, httpStatus: 408, rawMessage: `Timed out after ${timeoutMs}ms` });
      }
      throw new AiProviderError({
        provider: 'anthropic',
        model: this.model,
        httpStatus: 503,
        kind: 'network',
        retryable: true,
        message: `Network error reaching Anthropic: ${redactSecrets(err instanceof Error ? err.message : 'failed')}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async *streamResponse(req: GenerateRequest): AsyncGenerator<StreamChunk, GenerateResponse, void> {
    const timeoutMs = req.timeoutMs ?? 25_000;
    const controller = new AbortController();
    const unlinkSignal = linkAbortSignal(req.signal, controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;

    try {
      const resp = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: buildHeaders(this.cfg),
        body: JSON.stringify(this.buildBody(req, true)),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const rawErr = await resp.text().catch(() => '');
        throw classifyHttpError({
          provider: 'anthropic',
          model: this.model,
          httpStatus: resp.status,
          rawMessage: rawErr.slice(0, 200),
          retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
        });
      }
      let fullText = '';
      let ttftMs: number | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      for await (const ev of readSseJsonStream(resp, controller.signal)) {
        if (ev.type === 'message_start' && ev.message && typeof ev.message === 'object') {
          const u = (ev.message as Record<string, unknown>).usage as Record<string, unknown> | undefined;
          if (u) inputTokens = Number(u.input_tokens ?? 0);
        } else if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
          const d = ev.delta as Record<string, unknown>;
          if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
            if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
            fullText += d.text;
            yield { type: 'delta', text: d.text };
          }
        } else if (ev.type === 'message_delta' && ev.usage && typeof ev.usage === 'object') {
          outputTokens = Number((ev.usage as Record<string, unknown>).output_tokens ?? outputTokens);
        }
      }
      const cleanText = fullText.trim();
      if (!cleanText) {
        throw new AiProviderError({
          provider: 'anthropic',
          model: this.model,
          httpStatus: 502,
          kind: 'empty_response',
          retryable: true,
          message: `Anthropic (${this.model}) stream ended with empty content.`,
        });
      }
      const usage: TokenUsageReport =
        inputTokens > 0 || outputTokens > 0
          ? { inputTokens, outputTokens, reasoningTokens: 0, totalTokens: inputTokens + outputTokens, usageSource: 'actual' }
          : buildUsageFromInput(undefined, promptEst, cleanText);
      const finalResp: GenerateResponse = {
        text: cleanText,
        toolCalls: [],
        provider: 'anthropic',
        requestedModel: this.model,
        returnedModel: this.model,
        latencyMs: Date.now() - startedAt,
        ttftMs,
        usage,
        warnings: [],
      };
      this.connected = true;
      this.lastUsage = usage;
      yield { type: 'done', response: finalResp };
      return finalResp;
    } catch (err) {
      if (req.signal?.aborted) {
        return {
          text: '',
          toolCalls: [],
          finishReason: 'aborted',
          provider: 'anthropic',
          requestedModel: this.model,
          returnedModel: this.model,
          latencyMs: Date.now() - startedAt,
          usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, usageSource: 'estimated' },
          warnings: [],
        };
      }
      throw err;
    } finally {
      unlinkSignal();
      clearTimeout(timer);
    }
  }

  async executeToolCall(
    req: GenerateRequest,
    toolCalls: NormalizedToolCall[],
    results: Array<{ id: string; name: string; result: Record<string, unknown> }>,
    priorAssistant?: { text?: string }
  ): Promise<GenerateResponse> {
    return this.generateResponse({
      ...req,
      messages: [
        ...req.messages,
        { role: 'assistant', content: priorAssistant?.text ?? '', toolCalls },
        ...results.map((r) => ({ role: 'tool' as const, toolCallId: r.id, content: JSON.stringify(r.result) })),
      ],
    });
  }
}

/** Gemini adapter using the modern @google/genai Interactions API. */
const geminiClientCache = new Map<string, GoogleGenAI>();
function getSharedGeminiClient(apiKey: string): GoogleGenAI {
  let client = geminiClientCache.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    if (geminiClientCache.size > 20) geminiClientCache.clear();
    geminiClientCache.set(apiKey, client);
  }
  return client;
}

export class GeminiAdapter extends BaseAdapter {
  private readonly client: GoogleGenAI;

  constructor(cfg: AdapterConfig) {
    super(cfg);
    this.client = getSharedGeminiClient(cfg.apiKey);
  }

  private normalizeThinking(level: 'minimal' | 'low' | 'medium' | undefined): 'minimal' | 'low' | 'medium' | undefined {
    const low = this.model.toLowerCase();
    if (!/^gemini-(3|4|helium)/i.test(low)) return undefined;
    const requested = level ?? (low.includes('flash-lite') || low.includes('helium') ? 'minimal' : 'low');
    if (requested === 'minimal' && /neon|hydrogen|argon|carbon/.test(low)) return 'low';
    return requested;
  }

  private mapGeminiError(err: unknown): AiProviderError {
    if (err instanceof AiProviderError) return err;
    const raw = err instanceof Error ? err.message : String(err ?? 'Gemini request failed');
    const codeMatch = raw.match(/\b(400|401|402|403|404|408|413|429|500|502|503|504)\b/);
    let status = codeMatch ? Number(codeMatch[1]) : 500;
    if (/API_KEY_INVALID/i.test(raw)) status = 401;
    else if (/PERMISSION_DENIED/i.test(raw)) status = 403;
    else if (/NOT_FOUND/i.test(raw)) status = 404;
    else if (/RESOURCE_EXHAUSTED/i.test(raw)) status = 429;
    else if (/UNAVAILABLE/i.test(raw)) status = 503;
    else if (/timed?\s*out/i.test(raw)) status = 408;
    return classifyHttpError({ provider: 'gemini', model: this.model, httpStatus: status, rawMessage: raw });
  }

  private buildInput(req: GenerateRequest): unknown {
    if (req.rawGeminiSteps && req.rawGeminiSteps.length > 0) {
      return req.rawGeminiSteps;
    }
    const turns = req.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
    if (req.image) {
      const lastText = turns[turns.length - 1]?.content || '';
      return [
        { type: 'image', mime_type: req.image.mimeType, data: req.image.data },
        { type: 'text', text: lastText },
      ];
    }
    if (turns.length === 1 && turns[0].role === 'user') {
      return turns[0].content;
    }
    return turns.map((m) => ({
      type: m.role === 'user' ? 'user_input' : 'model_output',
      content: [{ type: 'text', text: m.content }],
    }));
  }

  async generateResponse(req: GenerateRequest): Promise<GenerateResponse> {
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;
    const timeoutMs = req.timeoutMs ?? 15_000;
    const thinking = this.normalizeThinking(req.thinkingLevel);

    try {
      const callPromise = this.client.interactions.create({
        model: this.model,
        input: this.buildInput(req) as Parameters<typeof this.client.interactions.create>[0]['input'],
        ...(req.system ? { system_instruction: req.system } : {}),
        ...(req.tools && req.tools.length > 0
          ? { tools: req.tools as Parameters<typeof this.client.interactions.create>[0]['tools'] }
          : {}),
        ...(thinking ? { generation_config: { thinking_level: thinking } } : {}),
        ...(req.jsonSchema
          ? { response_format: { type: 'text', mime_type: 'application/json', schema: req.jsonSchema } }
          : req.jsonMode
            ? { response_format: { type: 'text', mime_type: 'application/json' } }
            : {}),
        store: false,
      });

      const interaction = await Promise.race([
        callPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Gemini request timed out after ${timeoutMs}ms`)), timeoutMs)
        ),
      ]);

      const latencyMs = Date.now() - startedAt;
      const steps = Array.isArray(interaction.steps) ? (interaction.steps as Array<Record<string, unknown>>) : [];
      const toolCalls: NormalizedToolCall[] = steps
        .filter((s) => s.type === 'function_call' && typeof s.name === 'string')
        .map((s, idx) => ({
          id: typeof s.id === 'string' && s.id ? s.id : `call_${idx}`,
          name: String(s.name),
          arguments: safeParseToolArgs(s.arguments),
        }));
      const text = (interaction.output_text ?? '').trim();
      const rawUsage = (interaction as unknown as { usage?: Record<string, unknown> }).usage;
      const usage = buildUsageFromInput(rawUsage, promptEst, text);

      if (!text && toolCalls.length === 0) {
        throw new AiProviderError({
          provider: 'gemini',
          model: this.model,
          httpStatus: 502,
          kind: 'empty_response',
          retryable: true,
          message: `Gemini (${this.model}) returned empty content.`,
        });
      }

      this.connected = true;
      this.lastLatencyMs = latencyMs;
      this.lastUsage = usage;
      this.lastError = undefined;
      return {
        text,
        toolCalls,
        provider: 'gemini',
        requestedModel: this.model,
        returnedModel: this.model,
        latencyMs,
        usage,
        warnings: [],
        rawGeminiSteps: steps,
      };
    } catch (err) {
      const mapped = this.mapGeminiError(err);
      this.lastError = mapped.message;
      throw mapped;
    }
  }

  async *streamResponse(req: GenerateRequest): AsyncGenerator<StreamChunk, GenerateResponse, void> {
    const startedAt = Date.now();
    const promptEst = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;
    const thinking = this.normalizeThinking(req.thinkingLevel);

    try {
      const stream = await this.client.interactions.create(
        {
          model: this.model,
          input: this.buildInput(req) as Parameters<typeof this.client.interactions.create>[0]['input'],
          ...(req.system ? { system_instruction: req.system } : {}),
          ...(thinking ? { generation_config: { thinking_level: thinking } } : {}),
          stream: true,
          store: false,
        },
        req.signal ? { signal: req.signal } : undefined
      );

      let fullText = '';
      let ttftMs: number | undefined;
      let rawUsage: Record<string, unknown> | undefined;
      for await (const event of stream) {
        if (req.signal?.aborted) {
          return {
            text: '',
            toolCalls: [],
            finishReason: 'aborted',
            provider: 'gemini',
            requestedModel: this.model,
            returnedModel: this.model,
            latencyMs: Date.now() - startedAt,
            usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, usageSource: 'estimated' },
            warnings: [],
          };
        }
        if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
          if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
          fullText += event.delta.text;
          yield { type: 'delta', text: event.delta.text };
        } else if (event.event_type === 'interaction.completed') {
          const inter = (event as unknown as { interaction?: { usage?: Record<string, unknown> } }).interaction;
          if (inter?.usage) rawUsage = inter.usage;
        }
      }
      const cleanText = fullText.trim();
      if (!cleanText) {
        throw new AiProviderError({
          provider: 'gemini',
          model: this.model,
          httpStatus: 502,
          kind: 'empty_response',
          retryable: true,
          message: `Gemini (${this.model}) stream ended with empty content.`,
        });
      }
      const usage = buildUsageFromInput(rawUsage, promptEst, cleanText);
      const finalResp: GenerateResponse = {
        text: cleanText,
        toolCalls: [],
        provider: 'gemini',
        requestedModel: this.model,
        returnedModel: this.model,
        latencyMs: Date.now() - startedAt,
        ttftMs,
        usage,
        warnings: [],
      };
      this.connected = true;
      this.lastUsage = usage;
      yield { type: 'done', response: finalResp };
      return finalResp;
    } catch (err) {
      if (req.signal?.aborted) {
        return {
          text: '',
          toolCalls: [],
          finishReason: 'aborted',
          provider: 'gemini',
          requestedModel: this.model,
          returnedModel: this.model,
          latencyMs: Date.now() - startedAt,
          usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, usageSource: 'estimated' },
          warnings: [],
        };
      }
      throw this.mapGeminiError(err);
    }
  }

  async executeToolCall(
    req: GenerateRequest,
    _toolCalls: NormalizedToolCall[],
    results: Array<{ id: string; name: string; result: Record<string, unknown> }>,
    priorAssistant?: { rawGeminiSteps?: Array<Record<string, unknown>> }
  ): Promise<GenerateResponse> {
    const priorInput = req.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        type: m.role === 'user' ? 'user_input' : 'model_output',
        content: [{ type: 'text', text: m.content }],
      }));
    const resultSteps = results.map((r) => ({
      type: 'function_result',
      call_id: r.id,
      name: r.name,
      result: JSON.stringify(r.result),
    }));
    return this.generateResponse({
      ...req,
      rawGeminiSteps: [
        ...priorInput,
        ...(priorAssistant?.rawGeminiSteps ?? []),
        ...resultSteps,
      ],
    });
  }
}

/** Factory returning the dedicated adapter for any supported provider. */
export function createProviderAdapter(cfg: AdapterConfig): AiProviderAdapter {
  let adapter: AiProviderAdapter;
  if (cfg.provider === 'gemini') adapter = new GeminiAdapter(cfg);
  else if (cfg.provider === 'anthropic') adapter = new AnthropicAdapter(cfg);
  else adapter = new OpenAiCompatibleAdapter(cfg);
  adapter.connect();
  return adapter;
}
