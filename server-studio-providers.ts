import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { getEffectiveKey, isEnvFallbackAllowedForRequest } from './server-byok.ts';
import type {
  StudioAspectRatio,
  StudioCostEstimate,
  StudioScene,
  VideoProviderId,
  VideoProviderModelOption,
  VideoProviderStatus,
  VoiceProviderId,
  VoiceProviderStatus,
} from './src/types/studio.ts';

// Shared v1beta clients strictly using BYOK/policy-authorized Gemini API key
let cachedMediaBeta: { key: string; client: GoogleGenAI } | null = null;
function getMediaBetaClient(apiKey: string): GoogleGenAI {
  if (cachedMediaBeta && cachedMediaBeta.key === apiKey) {
    return cachedMediaBeta.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      timeout: 300_000,
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
  cachedMediaBeta = { key: apiKey, client };
  return client;
}

let cachedImageClient: { key: string; client: GoogleGenAI } | null = null;
function getImageAiClient(apiKey: string): GoogleGenAI {
  if (cachedImageClient && cachedImageClient.key === apiKey) {
    return cachedImageClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 120_000,
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
  cachedImageClient = { key: apiKey, client };
  return client;
}

// Strict SSRF allowlist for downloading provider-returned media URLs
const ALLOWED_DOWNLOAD_HOSTS: Record<VideoProviderId, RegExp[]> = {
  google_veo_31: [/^generativelanguage\.googleapis\.com$/i],
  google_omni_flash: [/^generativelanguage\.googleapis\.com$/i],
  runway: [
    /^dnznrvs05pmza\.cloudfront\.net$/i,
    /\.runwayml\.com$/i,
    /\.runway\.com$/i,
  ],
  luma: [
    /^storage\.cdn-luma\.com$/i,
    /\.cdn-luma\.com$/i,
    /\.lumalabs\.ai$/i,
  ],
};

function assertAllowedDownloadUrl(rawUrl: string, provider: VideoProviderId): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS media URL from ${provider}.`);
  }
  const patterns = ALLOWED_DOWNLOAD_HOSTS[provider] ?? [];
  const hostOk = patterns.some((re) => re.test(parsed.hostname));
  if (!hostOk) {
    throw new Error(`Blocked unexpected media host "${parsed.hostname}" for ${provider}.`);
  }
  return parsed;
}

export const VIDEO_PROVIDER_MODELS: Record<VideoProviderId, VideoProviderModelOption[]> = {
  google_veo_31: [
    {
      id: 'veo-3.1-generate-001',
      label: 'Veo 3.1 Standard',
      pricePerSecUsd: 0.4,
      pricingBasis: 'published_rate',
      pricingNote: 'Published rate: ~$0.40/s (720p/1080p), ~$0.60/s (4K) incl. audio. Billing-enabled key required.',
      supportedResolutions: ['720p', '1080p', '4k'],
      supportedDurationsSec: [4, 6, 8],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: true,
    },
    {
      id: 'veo-3.1-fast-generate-001',
      label: 'Veo 3.1 Fast',
      pricePerSecUsd: 0.1,
      pricingBasis: 'published_rate',
      pricingNote: 'Published rate: ~$0.10/s (720p), ~$0.12/s (1080p), ~$0.30/s (4K).',
      supportedResolutions: ['720p', '1080p', '4k'],
      supportedDurationsSec: [4, 6, 8],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: true,
      supportsPreviewTier: true,
    },
    {
      id: 'veo-3.1-lite-generate-001',
      label: 'Veo 3.1 Lite (Preview Tier)',
      pricePerSecUsd: 0.05,
      pricingBasis: 'published_rate',
      pricingNote: 'Published rate: ~$0.05/s (720p), ~$0.08/s (1080p). Best for low-cost draft previews.',
      supportedResolutions: ['720p', '1080p'],
      supportedDurationsSec: [4, 6, 8],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: false,
      supportsPreviewTier: true,
    },
  ],
  google_omni_flash: [
    {
      id: 'gemini-omni-1.2-flash',
      label: 'Gemini Omni 1.2 Flash (Interactions API)',
      pricePerSecUsd: null,
      pricingBasis: 'check_billing',
      pricingNote: 'Paid API key required. Exact per-second cost depends on your Google AI billing tier.',
      supportedResolutions: ['720p', '1080p', '4k'],
      supportedDurationsSec: [3, 5, 8, 10, 15],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: true,
    },
  ],
  runway: [
    {
      id: 'gen4_turbo',
      label: 'Runway Gen-4 Turbo',
      pricePerSecUsd: 0.05,
      pricingBasis: 'credit_estimate',
      pricingNote: 'Estimate: 5 credits/s (~$0.05/s at $0.01/credit). 5s = 25 credits, 10s = 50 credits.',
      supportedResolutions: ['720p', '1080p'],
      supportedDurationsSec: [5, 10],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: false,
      supportsPreviewTier: true,
    },
  ],
  luma: [
    {
      id: 'ray-2',
      label: 'Luma Ray 2',
      pricePerSecUsd: 0.22,
      pricingBasis: 'credit_estimate',
      pricingNote: 'Estimate: ~$0.20–$0.32/s depending on Luma API plan & resolution. Check Luma billing for exact rate.',
      supportedResolutions: ['540p', '720p', '1080p'],
      supportedDurationsSec: [5, 9],
      supportsTextToVideo: true,
      supportsImageToVideo: true,
      supportsNativeAudio: false,
      supportsPreviewTier: true,
    },
  ],
};

function getGeminiKey(req?: IncomingMessage): string | undefined {
  if (!req) return undefined;
  const resolved = getEffectiveKey(req, 'gemini');
  return resolved.key?.trim() || undefined;
}

function getSharedStudioEnvKey(envVarName: string, req?: IncomingMessage): string {
  if (!req || !isEnvFallbackAllowedForRequest(req)) {
    return '';
  }
  return process.env[envVarName]?.trim() || '';
}

export function getVideoProvidersStatus(req?: IncomingMessage): VideoProviderStatus[] {
  const geminiKey = getGeminiKey(req);
  const runwayKey = getSharedStudioEnvKey('RUNWAYML_API_SECRET', req);
  const lumaKey = getSharedStudioEnvKey('LUMAAI_API_KEY', req);

  return [
    {
      id: 'google_veo_31',
      label: 'Google Veo 3.1',
      vendor: 'Google',
      configured: Boolean(geminiKey),
      envKeyName: 'GEMINI_API_KEY',
      statusLabel: geminiKey
        ? 'API key detected (paid billing & Veo access required)'
        : 'Awaiting GEMINI_API_KEY',
      docsUrl: 'https://ai.google.dev/gemini-api/docs/video',
      notes:
        'Calls the official Gemini API predictLongRunning endpoint. Account eligibility & paid billing tier are enforced by Google.',
      models: VIDEO_PROVIDER_MODELS.google_veo_31,
    },
    {
      id: 'google_omni_flash',
      label: 'Gemini Omni Flash',
      vendor: 'Google',
      configured: Boolean(geminiKey),
      envKeyName: 'GEMINI_API_KEY',
      statusLabel: geminiKey
        ? 'API key detected (paid billing tier required)'
        : 'Awaiting GEMINI_API_KEY',
      docsUrl: 'https://ai.google.dev/gemini-api/docs/interactions',
      notes:
        'Uses @google/genai v1beta Interactions API (gemini-omni-1.2-flash) for 3s–15s video generation and image-to-video.',
      models: VIDEO_PROVIDER_MODELS.google_omni_flash,
    },
    {
      id: 'runway',
      label: 'Runway',
      vendor: 'Runway',
      configured: Boolean(runwayKey),
      envKeyName: 'RUNWAYML_API_SECRET',
      statusLabel: runwayKey ? 'Credentials configured' : 'Awaiting credentials',
      docsUrl: 'https://docs.dev.runwayml.com/',
      notes:
        'Calls official api.dev.runwayml.com v1 API with X-Runway-Version: 2024-11-06. Set RUNWAYML_API_SECRET in server environment.',
      models: VIDEO_PROVIDER_MODELS.runway,
    },
    {
      id: 'luma',
      label: 'Luma Dream Machine',
      vendor: 'Luma AI',
      configured: Boolean(lumaKey),
      envKeyName: 'LUMAAI_API_KEY',
      statusLabel: lumaKey ? 'Credentials configured' : 'Awaiting credentials',
      docsUrl: 'https://docs.lumalabs.ai/',
      notes:
        'Calls official api.lumalabs.ai/dream-machine/v1/generations/video endpoint. Set LUMAAI_API_KEY in server environment.',
      models: VIDEO_PROVIDER_MODELS.luma,
    },
  ];
}

export function getVoiceProvidersStatus(req?: IncomingMessage): VoiceProviderStatus[] {
  const geminiKey = getGeminiKey(req);
  const elevenKey = getSharedStudioEnvKey('ELEVENLABS_API_KEY', req);

  return [
    {
      id: 'gemini_tts',
      label: 'Gemini Studio TTS',
      configured: Boolean(geminiKey),
      envKeyName: 'GEMINI_API_KEY',
      statusLabel: geminiKey ? 'Ready via server key' : 'Awaiting GEMINI_API_KEY',
      models: [
        {
          id: 'gemini-3.8-flash-lite-tts',
          label: 'Gemini 3.8 Flash Lite TTS',
          pricingNote: 'Cost-optimized standard narration (24kHz mono WAV). Check Google AI billing.',
        },
        {
          id: 'gemini-3.8-flash-tts',
          label: 'Gemini 3.8 Flash TTS',
          pricingNote: 'Flagship expressive narration & style control (24kHz mono WAV). Check Google AI billing.',
        },
      ],
      voices: [
        { id: 'Charon', label: 'Charon', description: 'Deep, calm, authoritative' },
        { id: 'Kore', label: 'Kore', description: 'Clear, crisp, professional' },
        { id: 'Puck', label: 'Puck', description: 'Bright, energetic, social' },
        { id: 'Fenrir', label: 'Fenrir', description: 'Bold, commanding, dramatic' },
        { id: 'Zephyr', label: 'Zephyr', description: 'Warm, smooth, conversational' },
      ],
      ethicsNotice:
        'Uses built-in synthetic preset voices only. Never imitate or clone a real person’s voice without explicit permission.',
    },
    {
      id: 'elevenlabs',
      label: 'ElevenLabs',
      configured: Boolean(elevenKey),
      envKeyName: 'ELEVENLABS_API_KEY',
      statusLabel: elevenKey ? 'Credentials configured' : 'Awaiting credentials',
      models: [
        {
          id: 'eleven_multilingual_v2',
          label: 'Eleven Multilingual v2',
          pricingNote: 'Billed per character by ElevenLabs plan.',
        },
      ],
      voices: [
        { id: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel (preset)', description: 'Calm narration preset' },
        { id: 'pNInz6obpgDQGcFmaJgB', label: 'Adam (preset)', description: 'Deep narration preset' },
      ],
      ethicsNotice:
        'Only use authorized presets or voices you own explicit written permission to synthesize.',
    },
  ];
}

export function estimateVideoCost(params: {
  provider: VideoProviderId;
  model: string;
  resolution: string;
  durationSec: number;
  sceneCount?: number;
}): StudioCostEstimate {
  const sceneCount = Math.max(1, Math.min(20, params.sceneCount ?? 1));
  const durationSec = Math.max(1, Math.min(15, params.durationSec || 5));
  const models = VIDEO_PROVIDER_MODELS[params.provider] ?? [];
  const modelDef = models.find((m) => m.id === params.model) ?? models[0];

  let rate: number | null = modelDef?.pricePerSecUsd ?? null;
  if (params.provider === 'google_veo_31') {
    if (params.model === 'veo-3.1-generate-001') {
      rate = params.resolution === '4k' ? 0.6 : 0.4;
    } else if (params.model === 'veo-3.1-fast-generate-001') {
      rate = params.resolution === '4k' ? 0.3 : params.resolution === '1080p' ? 0.12 : 0.1;
    } else if (params.model === 'veo-3.1-lite-generate-001') {
      rate = params.resolution === '1080p' ? 0.08 : 0.05;
    }
  }

  const totalSec = durationSec * sceneCount;
  const totalUsd = rate !== null ? Number((rate * totalSec).toFixed(2)) : null;

  return {
    provider: params.provider,
    model: modelDef?.id ?? params.model,
    resolution: params.resolution,
    durationSec,
    sceneCount,
    unitRateUsdPerSec: rate,
    estimatedTotalUsd: totalUsd,
    pricingBasis: modelDef?.pricingBasis ?? 'check_billing',
    label:
      totalUsd !== null
        ? `~$${totalUsd.toFixed(2)} est. (${totalSec}s @ ~$${rate?.toFixed(2)}/s)`
        : `Paid generation — check provider billing (${totalSec}s total)`,
    warning:
      'Video generation is a paid API call. Final charges are determined solely by the provider’s billing dashboard.',
  };
}

function aspectRatioToRunwayRatio(aspect: StudioAspectRatio): string {
  if (aspect === '9:16') return '720:1280';
  if (aspect === '1:1') return '960:960';
  return '1280:720';
}

export interface StartedGenerationHandle {
  provider: VideoProviderId;
  model: string;
  generationId: string;
  operationName?: string;
  status: 'generating' | 'succeeded' | 'failed';
  videoBuffer?: Buffer;
  mimeType?: string;
  remoteVideoUrl?: string;
  actualCostUsd?: number | null;
  error?: string;
}

export async function startVideoGeneration(params: {
  provider: VideoProviderId;
  model: string;
  prompt: string;
  aspectRatio: StudioAspectRatio;
  durationSec: number;
  resolution: '540p' | '720p' | '1080p' | '4k';
  imageBase64?: string;
  imageMimeType?: string;
  req?: IncomingMessage;
}): Promise<StartedGenerationHandle> {
  const { provider, model, prompt, aspectRatio, durationSec, resolution, imageBase64, imageMimeType, req } = params;

  if (provider === 'google_veo_31') {
    const apiKey = getGeminiKey(req);
    if (!apiKey) {
      throw new Error('No Gemini API key is configured for this account. Open API Keys & Providers to add your key.');
    }
    const allowedVeo = new Set([
      'veo-3.1-generate-001',
      'veo-3.1-fast-generate-001',
      'veo-3.1-lite-generate-001',
    ]);
    const safeModel = allowedVeo.has(model) ? model : 'veo-3.1-fast-generate-001';
    const clampedDur = durationSec <= 4 ? 4 : durationSec <= 6 ? 6 : 8;
    const instance: Record<string, unknown> = { prompt };
    if (imageBase64 && imageMimeType) {
      instance.image = {
        bytesBase64Encoded: imageBase64,
        mimeType: imageMimeType,
      };
    }

    const parameters: Record<string, unknown> = {
      aspectRatio,
      durationSeconds: clampedDur,
      resolution: resolution === '540p' ? '720p' : resolution,
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:predictLongRunning`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({ instances: [instance], parameters }),
    });
    const text = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-json error
    }
    if (!resp.ok) {
      const errMsg =
        (json.error as { message?: string } | undefined)?.message ||
        text.slice(0, 300) ||
        `HTTP ${resp.status}`;
      throw new Error(`Google Veo 3.1 API error (${resp.status}): ${errMsg}`);
    }
    const opName = typeof json.name === 'string' ? json.name : '';
    if (!opName) {
      throw new Error('Google Veo 3.1 did not return an operation name.');
    }
    return {
      provider,
      model: safeModel,
      generationId: opName.split('/').pop() || crypto.randomUUID(),
      operationName: opName,
      status: 'generating',
    };
  }

  if (provider === 'google_omni_flash') {
    const apiKey = getGeminiKey(req);
    if (!apiKey) {
      throw new Error('No Gemini API key is configured for this account. Open API Keys & Providers to add your key.');
    }
    const client = getMediaBetaClient(apiKey);
    const safeAspect = aspectRatio === '9:16' ? '9:16' : '16:9';
    const clampedDur = Math.max(3, Math.min(15, Math.round(durationSec)));
    const safeRes = resolution === '540p' ? '720p' : resolution;

    const input: string | Array<Record<string, unknown>> =
      imageBase64 && imageMimeType
        ? [
            { type: 'image', mime_type: imageMimeType, data: imageBase64 },
            { type: 'text', text: prompt },
          ]
        : prompt;

    const interaction = await client.interactions.create(
      {
        model: 'gemini-omni-1.2-flash',
        input: input as never,
        background: false,
        store: false,
        stream: false,
        response_format: {
          type: 'video',
          aspect_ratio: safeAspect,
          duration: `${clampedDur}s`,
          resolution: safeRes,
        } as never,
      },
      { timeout: 300_000 }
    );

    const videoPart = interaction.output_video;
    let videoBuffer: Buffer | null = null;
    if (videoPart?.data) {
      videoBuffer = Buffer.from(videoPart.data, 'base64');
    } else if (videoPart?.uri) {
      const parsedUri = assertAllowedDownloadUrl(videoPart.uri, 'google_omni_flash');
      const upstream = await fetch(parsedUri, {
        headers: { 'x-goog-api-key': apiKey },
      });
      if (!upstream.ok) {
        throw new Error(`Gemini Omni Flash video download failed: HTTP ${upstream.status}`);
      }
      videoBuffer = Buffer.from(await upstream.arrayBuffer());
    }
    if (!videoBuffer || videoBuffer.length === 0) {
      throw new Error(
        `Gemini Omni Flash returned no video output (status: ${interaction.status ?? 'unknown'}).`
      );
    }
    return {
      provider,
      model: 'gemini-omni-1.2-flash',
      generationId: interaction.id || `omni-${Date.now()}`,
      status: 'succeeded',
      videoBuffer,
      mimeType: videoPart?.mime_type || 'video/mp4',
      actualCostUsd: null,
    };
  }

  if (provider === 'runway') {
    const apiKey = getSharedStudioEnvKey('RUNWAYML_API_SECRET', req);
    if (!apiKey) {
      throw new Error(
        isEnvFallbackAllowedForRequest(req)
          ? 'Runway is awaiting credentials. Set RUNWAYML_API_SECRET in your server environment.'
          : 'Runway shared server key is restricted to authorized platform owners. Add your own Gemini key in API Keys & Providers.'
      );
    }
    const clampedDur = durationSec >= 8 ? 10 : 5;
    const isI2V = Boolean(imageBase64 && imageMimeType);
    const endpoint = isI2V
      ? 'https://api.dev.runwayml.com/v1/image_to_video'
      : 'https://api.dev.runwayml.com/v1/text_to_video';

    const body: Record<string, unknown> = {
      model: model === 'gen4_turbo' ? 'gen4_turbo' : 'gen4_turbo',
      promptText: prompt.slice(0, 1000),
      ratio: aspectRatioToRunwayRatio(aspectRatio),
      duration: clampedDur,
    };
    if (isI2V) {
      body.promptImage = `data:${imageMimeType};base64,${imageBase64}`;
    }

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Runway-Version': '2024-11-06',
      },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // ignore
    }
    if (!resp.ok) {
      throw new Error(
        `Runway API error (${resp.status}): ${String(json.error || json.message || text.slice(0, 260))}`
      );
    }
    const id = typeof json.id === 'string' ? json.id : '';
    if (!id) throw new Error('Runway API did not return a task ID.');
    return {
      provider,
      model: String(body.model),
      generationId: id,
      status: 'generating',
    };
  }

  if (provider === 'luma') {
    const apiKey = getSharedStudioEnvKey('LUMAAI_API_KEY', req);
    if (!apiKey) {
      throw new Error(
        isEnvFallbackAllowedForRequest(req)
          ? 'Luma Dream Machine is awaiting credentials. Set LUMAAI_API_KEY in your server environment.'
          : 'Luma shared server key is restricted to authorized platform owners. Add your own Gemini key in API Keys & Providers.'
      );
    }
    // Luma official API requires HTTPS image URL for keyframes; report clearly if only raw base64 is passed
    const body: Record<string, unknown> = {
      prompt: prompt.slice(0, 1200),
      model: model || 'ray-2',
      aspect_ratio: aspectRatio,
      resolution: resolution === '4k' ? '1080p' : resolution,
      duration: durationSec >= 7 ? '9s' : '5s',
    };
    if (imageBase64) {
      throw new Error(
        'Luma API image-to-video requires a public HTTPS keyframe URL (keyframes.frame0.url). Upload the image to Firebase Storage first or use Google Veo 3.1 / Runway.'
      );
    }

    const resp = await fetch('https://api.lumalabs.ai/dream-machine/v1/generations/video', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // ignore
    }
    if (!resp.ok) {
      throw new Error(
        `Luma API error (${resp.status}): ${String(json.detail || json.message || text.slice(0, 260))}`
      );
    }
    const id = typeof json.id === 'string' ? json.id : '';
    if (!id) throw new Error('Luma API did not return a generation ID.');
    return {
      provider,
      model: String(body.model),
      generationId: id,
      status: 'generating',
    };
  }

  throw new Error(`Unsupported video provider: ${String(provider)}`);
}

export async function pollVideoGeneration(params: {
  provider: VideoProviderId;
  generationId: string;
  operationName?: string;
  req?: IncomingMessage;
}): Promise<{
  status: 'generating' | 'succeeded' | 'failed';
  videoBuffer?: Buffer;
  mimeType?: string;
  error?: string;
}> {
  const { provider, generationId, operationName, req } = params;

  if (provider === 'google_veo_31') {
    const apiKey = getGeminiKey(req);
    if (!apiKey) return { status: 'failed', error: 'Gemini API key unavailable for this account.' };
    if (!operationName || !/^models\/[a-zA-Z0-9._-]+\/operations\/[a-zA-Z0-9._-]+$/.test(operationName)) {
      return { status: 'failed', error: 'Invalid Veo operation identifier.' };
    }
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/${operationName}`, {
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!resp.ok) {
      const txt = await resp.text();
      return { status: 'failed', error: `Veo poll error (${resp.status}): ${txt.slice(0, 240)}` };
    }
    const json = (await resp.json()) as Record<string, unknown>;
    if (!json.done) {
      return { status: 'generating' };
    }
    if (json.error) {
      const msg = (json.error as { message?: string }).message || 'Veo generation failed.';
      return { status: 'failed', error: msg };
    }
    const response = json.response as
      | {
          generateVideoResponse?: {
            generatedSamples?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string; mimeType?: string } }>;
          };
        }
      | undefined;
    const sample = response?.generateVideoResponse?.generatedSamples?.[0]?.video;
    if (sample?.bytesBase64Encoded) {
      return {
        status: 'succeeded',
        videoBuffer: Buffer.from(sample.bytesBase64Encoded, 'base64'),
        mimeType: sample.mimeType || 'video/mp4',
      };
    }
    if (sample?.uri) {
      const safeUri = assertAllowedDownloadUrl(sample.uri, 'google_veo_31');
      const dl = await fetch(safeUri, { headers: { 'x-goog-api-key': apiKey } });
      if (!dl.ok) {
        return { status: 'failed', error: `Failed to download Veo clip: HTTP ${dl.status}` };
      }
      return {
        status: 'succeeded',
        videoBuffer: Buffer.from(await dl.arrayBuffer()),
        mimeType: sample.mimeType || 'video/mp4',
      };
    }
    return { status: 'failed', error: 'Veo finished without returning a video sample.' };
  }

  if (provider === 'runway') {
    const apiKey = getSharedStudioEnvKey('RUNWAYML_API_SECRET', req);
    if (!apiKey) return { status: 'failed', error: 'Runway credentials unavailable for this account.' };
    if (!/^[a-zA-Z0-9_-]{4,128}$/.test(generationId)) {
      return { status: 'failed', error: 'Invalid Runway task ID.' };
    }
    const resp = await fetch(`https://api.dev.runwayml.com/v1/tasks/${encodeURIComponent(generationId)}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'X-Runway-Version': '2024-11-06',
      },
    });
    if (!resp.ok) {
      return { status: 'failed', error: `Runway poll failed: HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as Record<string, unknown>;
    const st = String(json.status || '').toUpperCase();
    if (st === 'FAILED' || st === 'CANCELLED') {
      return { status: 'failed', error: String(json.failure || json.failureCode || 'Runway task failed.') };
    }
    if (st !== 'SUCCEEDED') {
      return { status: 'generating' };
    }
    const outputs = Array.isArray(json.output) ? json.output : [];
    const videoUrl = typeof outputs[0] === 'string' ? outputs[0] : '';
    if (!videoUrl) return { status: 'failed', error: 'Runway succeeded with empty output.' };
    const safeUri = assertAllowedDownloadUrl(videoUrl, 'runway');
    const dl = await fetch(safeUri);
    if (!dl.ok) return { status: 'failed', error: `Runway clip download failed: HTTP ${dl.status}` };
    return {
      status: 'succeeded',
      videoBuffer: Buffer.from(await dl.arrayBuffer()),
      mimeType: 'video/mp4',
    };
  }

  if (provider === 'luma') {
    const apiKey = getSharedStudioEnvKey('LUMAAI_API_KEY', req);
    if (!apiKey) return { status: 'failed', error: 'Luma credentials unavailable for this account.' };
    if (!/^[a-zA-Z0-9_-]{4,128}$/.test(generationId)) {
      return { status: 'failed', error: 'Invalid Luma generation ID.' };
    }
    const resp = await fetch(
      `https://api.lumalabs.ai/dream-machine/v1/generations/${encodeURIComponent(generationId)}`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
      }
    );
    if (!resp.ok) return { status: 'failed', error: `Luma poll failed: HTTP ${resp.status}` };
    const json = (await resp.json()) as Record<string, unknown>;
    const state = String(json.state || '').toLowerCase();
    if (state === 'failed') {
      return { status: 'failed', error: String(json.failure_reason || 'Luma generation failed.') };
    }
    if (state !== 'completed') {
      return { status: 'generating' };
    }
    const assets = json.assets as { video?: string } | undefined;
    if (!assets?.video) return { status: 'failed', error: 'Luma completed without video URL.' };
    const safeUri = assertAllowedDownloadUrl(assets.video, 'luma');
    const dl = await fetch(safeUri);
    if (!dl.ok) return { status: 'failed', error: `Luma clip download failed: HTTP ${dl.status}` };
    return {
      status: 'succeeded',
      videoBuffer: Buffer.from(await dl.arrayBuffer()),
      mimeType: 'video/mp4',
    };
  }

  return { status: 'failed', error: `Polling unsupported for provider "${provider}".` };
}

export async function generateStoryboardImage(params: {
  prompt: string;
  aspectRatio: StudioAspectRatio;
  req?: IncomingMessage;
}): Promise<{ data: string; mimeType: string; model: string }> {
  const apiKey = getGeminiKey(params.req);
  if (!apiKey) {
    throw new Error('No Gemini API key is configured for this account. Open API Keys & Providers to add your key.');
  }
  const client = getImageAiClient(apiKey);
  const model = 'gemini-3.1-flash-lite-image';
  const interaction = await client.interactions.create({
    model,
    input: params.prompt.slice(0, 1200),
    response_format: {
      type: 'image',
      aspect_ratio: params.aspectRatio,
    } as never,
    store: false,
  });
  const img = interaction.output_image;
  if (!img?.data) {
    throw new Error(`Image generation returned no image (status: ${interaction.status ?? 'unknown'}).`);
  }
  return {
    data: img.data,
    mimeType: img.mime_type || 'image/png',
    model,
  };
}

export async function generateVoiceoverAudio(params: {
  provider: VoiceProviderId;
  model: string;
  voiceName: string;
  script: string;
  style?: string;
  req?: IncomingMessage;
}): Promise<{ buffer: Buffer; mimeType: string; ext: string; model: string; provider: VoiceProviderId }> {
  const script = params.script.trim().slice(0, 4000);
  if (!script) throw new Error('Voiceover script is empty.');

  if (params.provider === 'gemini_tts') {
    const apiKey = getGeminiKey(params.req);
    if (!apiKey) {
      throw new Error('No Gemini API key is configured for this account. Open API Keys & Providers to add your key.');
    }
    const safeModel =
      params.model === 'gemini-3.8-flash-tts'
        ? 'gemini-3.8-flash-tts'
        : 'gemini-3.8-flash-lite-tts';
    const allowedVoices = new Set(['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);
    const safeVoice = allowedVoices.has(params.voiceName) ? params.voiceName : 'Charon';
    const client = getMediaBetaClient(apiKey);
    const interaction = await client.interactions.create({
      model: safeModel,
      input: [
        {
          type: 'text',
          text: script,
          annotations: [
            {
              type: 'speech_metadata',
              style: (params.style || 'Clear, engaging, natural studio narrator').slice(0, 180),
            },
          ],
        },
      ] as never,
      response_format: { type: 'audio' } as never,
      generation_config: {
        speech_config: [{ language: 'en-US', voice: safeVoice }],
      } as never,
      store: false,
    });
    const audio = interaction.output_audio;
    if (!audio?.data) {
      throw new Error(`Gemini TTS returned no audio (status: ${interaction.status ?? 'unknown'}).`);
    }
    return {
      buffer: Buffer.from(audio.data, 'base64'),
      mimeType: 'audio/wav',
      ext: '.wav',
      model: safeModel,
      provider: 'gemini_tts',
    };
  }

  if (params.provider === 'elevenlabs') {
    const apiKey = getSharedStudioEnvKey('ELEVENLABS_API_KEY', params.req);
    if (!apiKey) {
      throw new Error(
        isEnvFallbackAllowedForRequest(params.req)
          ? 'ElevenLabs is awaiting credentials. Set ELEVENLABS_API_KEY in your server environment.'
          : 'ElevenLabs shared server key is restricted to authorized platform owners. Use Gemini Studio TTS with your own Gemini key.'
      );
    }
    const safeVoiceId = /^[a-zA-Z0-9]{10,40}$/.test(params.voiceName)
      ? params.voiceName
      : '21m00Tcm4TlvDq8ikWAM';
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(safeVoiceId)}`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: script,
          model_id: params.model || 'eleven_multilingual_v2',
        }),
      }
    );
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`ElevenLabs API error (${resp.status}): ${txt.slice(0, 240)}`);
    }
    return {
      buffer: Buffer.from(await resp.arrayBuffer()),
      mimeType: 'audio/mpeg',
      ext: '.mp3',
      model: params.model || 'eleven_multilingual_v2',
      provider: 'elevenlabs',
    };
  }

  throw new Error(`Unsupported voice provider: ${String(params.provider)}`);
}

function formatSrtTime(totalSec: number): string {
  const safe = Math.max(0, totalSec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

function formatVttTime(totalSec: number): string {
  return formatSrtTime(totalSec).replace(',', '.');
}

export function buildDeterministicSubtitles(
  scenes: Array<Pick<StudioScene, 'title' | 'voiceoverLine' | 'onScreenText' | 'durationSec' | 'outputDurationSec'>>
): { srt: string; vtt: string; cueCount: number } {
  const srtLines: string[] = [];
  const vttLines: string[] = ['WEBVTT', ''];
  let cursor = 0;
  let cue = 1;

  for (const scene of scenes) {
    const dur = Math.max(1, scene.outputDurationSec || scene.durationSec || 5);
    const text = (scene.voiceoverLine || scene.onScreenText || '').trim();
    if (text) {
      const start = cursor;
      const end = cursor + dur - 0.12;
      srtLines.push(String(cue));
      srtLines.push(`${formatSrtTime(start)} --> ${formatSrtTime(end)}`);
      srtLines.push(text);
      srtLines.push('');

      vttLines.push(String(cue));
      vttLines.push(`${formatVttTime(start)} --> ${formatVttTime(end)}`);
      vttLines.push(text);
      vttLines.push('');
      cue += 1;
    }
    cursor += dur;
  }

  return {
    srt: srtLines.join('\n').trim() + (srtLines.length ? '\n' : ''),
    vtt: vttLines.join('\n').trim() + '\n',
    cueCount: cue - 1,
  };
}

export function saveBufferSafely(dirPath: string, fileName: string, buffer: Buffer): string {
  const resolvedBase = path.resolve(dirPath);
  const resolvedTarget = path.resolve(resolvedBase, fileName);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Unsafe file path rejected.');
  }
  fs.writeFileSync(resolvedTarget, buffer, { mode: 0o600 });
  return resolvedTarget;
}
