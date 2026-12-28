import type { SocialPlatform } from '../types/jarvis';

export const CAPABILITY_PROFILE_VERSION = '2026.12-v1';
export const CAPABILITY_VERIFIED_DATE = '2026-12-22';

export type CompatibilityStatus =
  | 'compatible'
  | 'compatible_with_warnings'
  | 'conversion_required'
  | 'unsupported'
  | 'manual_publishing_required';

export type ConstraintValue<T> = T | 'unknown';

export interface PlatformCapabilityProfile {
  platform: SocialPlatform;
  profileId: string;
  label: string;
  targetFormat: string;
  version: string;
  verifiedDate: string;
  sourceLabel: string;
  apiAutomatedPublishing: boolean;
  allowedContainers: string[];
  preferredContainers: string[];
  allowedVideoCodecs: string[];
  preferredVideoCodecs: string[];
  allowedAudioCodecs: string[];
  requiresFaststart: ConstraintValue<boolean>;
  requiresProgressive: ConstraintValue<boolean>;
  requiresYuv420p: ConstraintValue<boolean>;
  minDurationSec: ConstraintValue<number>;
  maxDurationSec: ConstraintValue<number>;
  minWidth: ConstraintValue<number>;
  maxWidth: ConstraintValue<number>;
  minHeight: ConstraintValue<number>;
  maxHeight: ConstraintValue<number>;
  recommendedResolution: { width: number; height: number; aspectLabel: string };
  minAspectRatio: ConstraintValue<number>;
  maxAspectRatio: ConstraintValue<number>;
  recommendedAspectRatio: number;
  minFps: ConstraintValue<number>;
  maxFps: ConstraintValue<number>;
  minVideoBitrateKbps: ConstraintValue<number>;
  maxVideoBitrateKbps: ConstraintValue<number>;
  minAudioBitrateKbps: ConstraintValue<number>;
  maxAudioSampleRateHz: ConstraintValue<number>;
  maxAudioChannels: ConstraintValue<number>;
  maxFileSizeBytes: ConstraintValue<number>;
  supportsSoftSubtitlesInApi: ConstraintValue<boolean>;
  notes: string[];
  unverifiedConstraints: string[];
}

export interface FfprobeVideoReport {
  fileName: string;
  fileSizeBytes: number;
  container: string;
  containerLongName?: string;
  videoCodec: string | null;
  videoProfile?: string | null;
  pixFmt?: string | null;
  fieldOrder?: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  displayWidth: number | null;
  displayHeight: number | null;
  aspectRatioLabel: string | null;
  aspectRatioNumeric: number | null;
  frameRate: number | null;
  frameRateRaw?: string | null;
  durationSec: number | null;
  videoBitrateKbps: number | null;
  audioBitrateKbps: number | null;
  overallBitrateKbps: number | null;
  audioSampleRateHz: number | null;
  audioChannels: number | null;
  audioChannelLayout?: string | null;
  rotationDeg: number;
  hasVideoStream: boolean;
  hasAudioStream: boolean;
  hasSubtitleStream: boolean;
  subtitleCount: number;
  subtitleCodecs: string[];
  faststartHint?: 'likely' | 'unknown';
  integrity: {
    ok: boolean;
    checkedWith: 'ffprobe';
    errors: string[];
    warnings: string[];
  };
  inspectedAt: string;
}

export interface PlatformCompatibilityReport {
  platform: SocialPlatform;
  label: string;
  targetFormat: string;
  profileVersion: string;
  status: CompatibilityStatus;
  reasons: string[];
  warnings: string[];
  blockers: string[];
  unknownConstraints: string[];
  recommendedConversion: {
    needed: boolean;
    videoCodec?: 'h264' | 'copy';
    audioCodec?: 'aac' | 'copy';
    targetWidth?: number;
    targetHeight?: number;
    targetFps?: number;
    targetVideoBitrateKbps?: number;
    targetAspectRatio?: string;
    aspectMode?: 'keep' | 'pad';
    reasons: string[];
  };
}

/**
 * Versioned official platform video capability profiles.
 * Constraints that vary by account tier or cannot be strictly verified are marked 'unknown'
 * and listed explicitly in unverifiedConstraints.
 */
export const PLATFORM_CAPABILITY_PROFILES: Record<SocialPlatform, PlatformCapabilityProfile> = {
  instagram: {
    platform: 'instagram',
    profileId: 'instagram-reels-v1',
    label: 'Instagram',
    targetFormat: 'Reels',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'Meta Instagram Graph API Reels documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264', 'hevc'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: true,
    minDurationSec: 3,
    maxDurationSec: 900,
    minWidth: 'unknown',
    maxWidth: 1920,
    minHeight: 'unknown',
    maxHeight: 'unknown',
    recommendedResolution: { width: 1080, height: 1920, aspectLabel: '9:16' },
    minAspectRatio: 0.01,
    maxAspectRatio: 10,
    recommendedAspectRatio: 9 / 16,
    minFps: 23,
    maxFps: 60,
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 25000,
    minAudioBitrateKbps: 128,
    maxAudioSampleRateHz: 48000,
    maxAudioChannels: 2,
    maxFileSizeBytes: 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      '9:16 (1080×1920) is strongly recommended to prevent feed cropping or letterboxing.',
      'Requires progressive scan, closed GOP, 4:2:0 chroma subsampling, and moov atom at front (+faststart).',
    ],
    unverifiedConstraints: [
      'Minimum width/height pixel floor not strictly specified in current Reels API summary.',
      'Soft-embedded subtitle track preservation during Instagram ingest is unverified.',
      'Recommended native Reels engagement length (<=90s–3m) differs from API max (15m).',
    ],
  },
  youtube: {
    platform: 'youtube',
    profileId: 'youtube-video-v1',
    label: 'YouTube',
    targetFormat: 'Video / Shorts',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'YouTube Data API v3 (videos.insert) documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov', 'webm', 'mkv', 'avi'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264', 'hevc', 'vp8', 'vp9', 'av1'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac', 'mp3', 'opus'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: 'unknown',
    minDurationSec: 1,
    maxDurationSec: 43200,
    minWidth: 'unknown',
    maxWidth: 'unknown',
    minHeight: 'unknown',
    maxHeight: 'unknown',
    recommendedResolution: { width: 1920, height: 1080, aspectLabel: '16:9' },
    minAspectRatio: 'unknown',
    maxAspectRatio: 'unknown',
    recommendedAspectRatio: 16 / 9,
    minFps: 'unknown',
    maxFps: 60,
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 'unknown',
    minAudioBitrateKbps: 'unknown',
    maxAudioSampleRateHz: 'unknown',
    maxAudioChannels: 'unknown',
    maxFileSizeBytes: 256 * 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: false,
    notes: [
      'Shorts are automatically classified by YouTube when aspect is vertical (9:16) or square (1:1) and duration <= 180 seconds.',
      'Captions should be uploaded separately via the captions API rather than relying on embedded soft subtitles.',
    ],
    unverifiedConstraints: [
      'Exact minimum resolution, bitrate ceiling, and audio sample-rate caps are not enforced as hard API rejections.',
      'Videos >15 min require account phone verification; Shorts >60s with copyright claims may be blocked.',
    ],
  },
  facebook: {
    platform: 'facebook',
    profileId: 'facebook-reels-v1',
    label: 'Facebook',
    targetFormat: 'Reels',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'Meta Facebook Graph API video_reels documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov', 'm4v'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264', 'hevc', 'vp9', 'av1'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: 'unknown',
    minDurationSec: 3,
    maxDurationSec: 90,
    minWidth: 540,
    maxWidth: 'unknown',
    minHeight: 960,
    maxHeight: 'unknown',
    recommendedResolution: { width: 1080, height: 1920, aspectLabel: '9:16' },
    minAspectRatio: 'unknown',
    maxAspectRatio: 'unknown',
    recommendedAspectRatio: 9 / 16,
    minFps: 24,
    maxFps: 60,
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 25000,
    minAudioBitrateKbps: 128,
    maxAudioSampleRateHz: 48000,
    maxAudioChannels: 2,
    maxFileSizeBytes: 10 * 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      'API-published Facebook Reels enforce 3–90 seconds and minimum 540×960 resolution.',
      '9:16 vertical (1080×1920) MP4 with H.264 video and stereo AAC 48kHz audio is recommended.',
    ],
    unverifiedConstraints: [
      'Maximum width/height pixel ceiling and strict aspect-ratio rejection window are not published as fixed API bounds.',
      'Native app Reels limits may differ from Graph API video_reels limits.',
    ],
  },
  linkedin: {
    platform: 'linkedin',
    profileId: 'linkedin-video-v1',
    label: 'LinkedIn',
    targetFormat: 'Organic Video',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'Microsoft Learn LinkedIn Videos API documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov', 'webm', 'mkv', 'flv'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: 'unknown',
    minDurationSec: 3,
    maxDurationSec: 900,
    minWidth: 256,
    maxWidth: 4096,
    minHeight: 144,
    maxHeight: 2304,
    recommendedResolution: { width: 1080, height: 1080, aspectLabel: '1:1' },
    minAspectRatio: 1 / 2.4,
    maxAspectRatio: 2.4,
    recommendedAspectRatio: 1,
    minFps: 10,
    maxFps: 60,
    minVideoBitrateKbps: 192,
    maxVideoBitrateKbps: 30000,
    minAudioBitrateKbps: 128,
    maxAudioSampleRateHz: 'unknown',
    maxAudioChannels: 2,
    maxFileSizeBytes: 5 * 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      'Organic profile posts allow 3s–15m (Company Page videos: max 10m; Video Ads: max 500 MB / 30m).',
      'ProRes files may fail server processing; H.264 High Profile + AAC-LC is recommended.',
    ],
    unverifiedConstraints: [
      'Maximum audio sample rate is not strictly published as a hard Videos API rejection.',
      'Exact soft-subtitle handling depends on LinkedIn caption upload endpoints.',
    ],
  },
  x: {
    platform: 'x',
    profileId: 'x-video-v1',
    label: 'X',
    targetFormat: 'Video Post',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'X API v2 media upload documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: true,
    minDurationSec: 0.5,
    maxDurationSec: 1200,
    minWidth: 32,
    maxWidth: 1920,
    minHeight: 32,
    maxHeight: 1920,
    recommendedResolution: { width: 1280, height: 720, aspectLabel: '16:9' },
    minAspectRatio: 1 / 3,
    maxAspectRatio: 3,
    recommendedAspectRatio: 16 / 9,
    minFps: 'unknown',
    maxFps: 60,
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 25000,
    minAudioBitrateKbps: 128,
    maxAudioSampleRateHz: 48000,
    maxAudioChannels: 2,
    maxFileSizeBytes: 512 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      'Standard accounts: up to 512 MB; Premium/verified accounts have expanded duration & file size limits.',
      'Requires progressive H.264 High Profile, closed GOP, yuv420p chroma, and AAC-LC audio <= 48 kHz.',
    ],
    unverifiedConstraints: [
      'Exact maximum duration and file size vary by account subscription tier (standard vs Premium) and API access level.',
      'Exact minimum frame rate is not strictly published.',
    ],
  },
  pinterest: {
    platform: 'pinterest',
    profileId: 'pinterest-video-pin-v1',
    label: 'Pinterest',
    targetFormat: 'Video Pin',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'Pinterest API v5 media & pins documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov', 'm4v'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264', 'hevc'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: 'unknown',
    requiresYuv420p: 'unknown',
    minDurationSec: 4,
    maxDurationSec: 900,
    minWidth: 240,
    maxWidth: 'unknown',
    minHeight: 'unknown',
    maxHeight: 'unknown',
    recommendedResolution: { width: 1080, height: 1920, aspectLabel: '9:16' },
    minAspectRatio: 'unknown',
    maxAspectRatio: 'unknown',
    recommendedAspectRatio: 9 / 16,
    minFps: 'unknown',
    maxFps: 'unknown',
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 10000,
    minAudioBitrateKbps: 'unknown',
    maxAudioSampleRateHz: 'unknown',
    maxAudioChannels: 'unknown',
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      'Supports 9:16 (recommended), 1:1, and 16:9 Video Pins between 4 seconds and 15 minutes.',
    ],
    unverifiedConstraints: [
      'Exact maximum width/height, FPS range, audio bitrate/sample-rate, and strict aspect-ratio bounds are not fully verified in public API v5 summaries.',
      '10 Mbps video bitrate is recommended for smooth delivery rather than confirmed as a hard rejection limit.',
    ],
  },
  threads: {
    platform: 'threads',
    profileId: 'threads-video-v1',
    label: 'Threads',
    targetFormat: 'Video Post',
    version: CAPABILITY_PROFILE_VERSION,
    verifiedDate: CAPABILITY_VERIFIED_DATE,
    sourceLabel: 'Meta Threads Content Publishing API documentation',
    apiAutomatedPublishing: true,
    allowedContainers: ['mp4', 'mov'],
    preferredContainers: ['mp4'],
    allowedVideoCodecs: ['h264', 'hevc'],
    preferredVideoCodecs: ['h264'],
    allowedAudioCodecs: ['aac'],
    requiresFaststart: true,
    requiresProgressive: true,
    requiresYuv420p: true,
    minDurationSec: 1,
    maxDurationSec: 300,
    minWidth: 'unknown',
    maxWidth: 1920,
    minHeight: 'unknown',
    maxHeight: 'unknown',
    recommendedResolution: { width: 1080, height: 1920, aspectLabel: '9:16' },
    minAspectRatio: 0.01,
    maxAspectRatio: 10,
    recommendedAspectRatio: 9 / 16,
    minFps: 23,
    maxFps: 60,
    minVideoBitrateKbps: 'unknown',
    maxVideoBitrateKbps: 100000,
    minAudioBitrateKbps: 128,
    maxAudioSampleRateHz: 48000,
    maxAudioChannels: 2,
    maxFileSizeBytes: 1024 * 1024 * 1024,
    supportsSoftSubtitlesInApi: 'unknown',
    notes: [
      'Max duration 5 minutes (300s), max file size 1 GB, max width 1920 px.',
      'Feed previews may crop media taller than 4:5 to a 4:5 frame; keep key subjects centered.',
    ],
    unverifiedConstraints: [
      'Minimum pixel resolution floor and soft-subtitle stream support are unverified.',
    ],
  },
};

function normalizeContainerToken(rawContainer: string): string[] {
  return rawContainer
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeCodec(rawCodec: string | null): string | null {
  if (!rawCodec) return null;
  const c = rawCodec.toLowerCase().trim();
  if (c === 'h265') return 'hevc';
  if (c === 'avc' || c === 'avc1') return 'h264';
  if (c === 'mp4a') return 'aac';
  return c;
}

export function evaluateMediaCompatibility(
  report: FfprobeVideoReport,
  platforms: SocialPlatform[]
): PlatformCompatibilityReport[] {
  const containerTokens = normalizeContainerToken(report.container);
  const vCodec = normalizeCodec(report.videoCodec);
  const aCodec = normalizeCodec(report.audioCodec);
  const w = report.displayWidth ?? report.width;
  const h = report.displayHeight ?? report.height;

  return platforms.map((platform) => {
    const profile = PLATFORM_CAPABILITY_PROFILES[platform];
    const reasons: string[] = [];
    const warnings: string[] = [];
    const blockers: string[] = [];
    const conversionReasons: string[] = [];
    const unknownConstraints = [...profile.unverifiedConstraints];

    let needsConversion = false;
    let isUnsupported = false;
    let manualRequired = !profile.apiAutomatedPublishing;

    if (!report.integrity.ok || !report.hasVideoStream) {
      isUnsupported = true;
      blockers.push(
        !report.hasVideoStream
          ? 'No readable video stream detected by FFprobe.'
          : `File integrity check failed: ${report.integrity.errors.join('; ') || 'corrupted stream'}.`
      );
    }

    // Container check
    const containerOk =
      containerTokens.some((t) => profile.allowedContainers.includes(t)) ||
      (containerTokens.includes('matroska') && profile.allowedContainers.includes('mkv'));
    if (!containerOk && report.hasVideoStream) {
      needsConversion = true;
      conversionReasons.push(
        `Container "${report.container}" is not allowed (requires ${profile.allowedContainers.join(', ').toUpperCase()}).`
      );
      reasons.push(`Container "${report.container}" must be converted to ${profile.preferredContainers[0].toUpperCase()}.`);
    }

    // Video codec check
    if (vCodec && !profile.allowedVideoCodecs.includes(vCodec)) {
      needsConversion = true;
      conversionReasons.push(
        `Video codec "${vCodec}" is not accepted (requires ${profile.allowedVideoCodecs.join(', ').toUpperCase()}).`
      );
      reasons.push(`Video codec "${vCodec}" must be transcoded to ${profile.preferredVideoCodecs[0].toUpperCase()}.`);
    }

    // Pixel format / chroma subsampling
    if (
      profile.requiresYuv420p === true &&
      report.pixFmt &&
      !report.pixFmt.toLowerCase().includes('yuv420p')
    ) {
      needsConversion = true;
      conversionReasons.push(
        `Pixel format "${report.pixFmt}" is not 4:2:0 (yuv420p required).`
      );
      reasons.push(`Chroma format "${report.pixFmt}" should be converted to yuv420p.`);
    }

    // Audio checks
    if (report.hasAudioStream) {
      if (aCodec && !profile.allowedAudioCodecs.includes(aCodec)) {
        needsConversion = true;
        conversionReasons.push(
          `Audio codec "${aCodec}" is not allowed (requires ${profile.allowedAudioCodecs.join(', ').toUpperCase()}).`
        );
        reasons.push(`Audio codec "${aCodec}" must be converted to ${profile.allowedAudioCodecs[0].toUpperCase()}.`);
      }
      if (
        typeof profile.maxAudioSampleRateHz === 'number' &&
        report.audioSampleRateHz !== null &&
        report.audioSampleRateHz > profile.maxAudioSampleRateHz
      ) {
        needsConversion = true;
        conversionReasons.push(
          `Audio sample rate ${report.audioSampleRateHz} Hz exceeds max ${profile.maxAudioSampleRateHz} Hz.`
        );
        reasons.push(`Audio sample rate exceeds ${profile.maxAudioSampleRateHz} Hz.`);
      }
      if (
        typeof profile.maxAudioChannels === 'number' &&
        report.audioChannels !== null &&
        report.audioChannels > profile.maxAudioChannels
      ) {
        needsConversion = true;
        conversionReasons.push(
          `Audio has ${report.audioChannels} channels (max ${profile.maxAudioChannels} mono/stereo).`
        );
        reasons.push(`Audio channels must be downmixed to stereo.`);
      }
      if (
        typeof profile.minAudioBitrateKbps === 'number' &&
        report.audioBitrateKbps !== null &&
        report.audioBitrateKbps < profile.minAudioBitrateKbps - 16
      ) {
        warnings.push(
          `Audio bitrate (${report.audioBitrateKbps} kbps) is below recommended ${profile.minAudioBitrateKbps} kbps.`
        );
      }
    } else {
      warnings.push('Video has no audio stream (silent video).');
    }

    // Duration checks
    if (report.durationSec !== null) {
      if (
        typeof profile.minDurationSec === 'number' &&
        report.durationSec < profile.minDurationSec
      ) {
        isUnsupported = true;
        blockers.push(
          `Duration (${report.durationSec.toFixed(1)}s) is shorter than ${profile.label}'s minimum (${profile.minDurationSec}s).`
        );
      }
      if (
        typeof profile.maxDurationSec === 'number' &&
        report.durationSec > profile.maxDurationSec
      ) {
        if (platform === 'facebook') {
          manualRequired = true;
          warnings.push(
            `Duration (${report.durationSec.toFixed(1)}s) exceeds Facebook Graph API Reels max (${profile.maxDurationSec}s). Trim or publish manually in Facebook.`
          );
        } else {
          isUnsupported = true;
          blockers.push(
            `Duration (${report.durationSec.toFixed(1)}s) exceeds ${profile.label}'s max (${profile.maxDurationSec}s).`
          );
        }
      }
      if (platform === 'youtube' && report.aspectRatioNumeric && report.aspectRatioNumeric <= 1.05 && report.durationSec > 180) {
        warnings.push(
          `Vertical/square video is ${report.durationSec.toFixed(0)}s (>180s), so YouTube will publish it as a regular video instead of a Short.`
        );
      }
    }

    // Resolution & aspect ratio checks
    let targetWidth: number | undefined;
    let targetHeight: number | undefined;
    if (w && h) {
      if (typeof profile.maxWidth === 'number' && w > profile.maxWidth) {
        needsConversion = true;
        const scale = profile.maxWidth / w;
        targetWidth = profile.maxWidth;
        targetHeight = Math.max(2, Math.round((h * scale) / 2) * 2);
        conversionReasons.push(
          `Width ${w}px exceeds ${profile.label}'s max ${profile.maxWidth}px.`
        );
        reasons.push(`Scale width down from ${w}px to ${profile.maxWidth}px (preserving aspect ratio).`);
      }
      if (typeof profile.maxHeight === 'number' && h > profile.maxHeight) {
        needsConversion = true;
        const scale = profile.maxHeight / h;
        targetHeight = profile.maxHeight;
        targetWidth = Math.max(2, Math.round((w * scale) / 2) * 2);
        conversionReasons.push(
          `Height ${h}px exceeds ${profile.label}'s max ${profile.maxHeight}px.`
        );
        reasons.push(`Scale height down from ${h}px to ${profile.maxHeight}px (preserving aspect ratio).`);
      }
      if (typeof profile.minWidth === 'number' && w < profile.minWidth) {
        warnings.push(
          `Width ${w}px is below ${profile.label}'s minimum (${profile.minWidth}px). Upscaling or re-exporting at higher resolution is recommended.`
        );
      }
      if (typeof profile.minHeight === 'number' && h < profile.minHeight) {
        warnings.push(
          `Height ${h}px is below ${profile.label}'s minimum (${profile.minHeight}px).`
        );
      }

      const ar = report.aspectRatioNumeric ?? w / h;
      if (
        (typeof profile.minAspectRatio === 'number' && ar < profile.minAspectRatio) ||
        (typeof profile.maxAspectRatio === 'number' && ar > profile.maxAspectRatio)
      ) {
        needsConversion = true;
        targetWidth = profile.recommendedResolution.width;
        targetHeight = profile.recommendedResolution.height;
        conversionReasons.push(
          `Aspect ratio (${ar.toFixed(2)}:1) is outside ${profile.label}'s allowed range.`
        );
        reasons.push(
          `Adapt aspect ratio safely to ${profile.recommendedResolution.aspectLabel} (pad recommended to avoid cropping/stretching).`
        );
      } else {
        const diff = Math.abs(ar - profile.recommendedAspectRatio) / profile.recommendedAspectRatio;
        if (diff > 0.2) {
          warnings.push(
            `Aspect ratio (${report.aspectRatioLabel ?? `${ar.toFixed(2)}:1`}) differs from recommended ${profile.recommendedResolution.aspectLabel}. Platforms may crop or letterbox previews.`
          );
        }
      }
    }

    // Frame rate checks
    let targetFps: number | undefined;
    if (report.frameRate !== null) {
      if (typeof profile.maxFps === 'number' && report.frameRate > profile.maxFps + 0.5) {
        needsConversion = true;
        targetFps = profile.maxFps;
        conversionReasons.push(
          `Frame rate (${report.frameRate.toFixed(2)} fps) exceeds max ${profile.maxFps} fps.`
        );
        reasons.push(`Convert frame rate to ${profile.maxFps} fps.`);
      } else if (typeof profile.minFps === 'number' && report.frameRate < profile.minFps - 0.5) {
        needsConversion = true;
        targetFps = profile.minFps;
        conversionReasons.push(
          `Frame rate (${report.frameRate.toFixed(2)} fps) is below min ${profile.minFps} fps.`
        );
        reasons.push(`Convert frame rate up to ${profile.minFps} fps.`);
      }
    }

    // Bitrate checks
    let targetVideoBitrateKbps: number | undefined;
    if (
      typeof profile.maxVideoBitrateKbps === 'number' &&
      report.videoBitrateKbps !== null &&
      report.videoBitrateKbps > profile.maxVideoBitrateKbps
    ) {
      needsConversion = true;
      targetVideoBitrateKbps = Math.min(profile.maxVideoBitrateKbps, 12000);
      conversionReasons.push(
        `Video bitrate (${report.videoBitrateKbps} kbps) exceeds ${profile.label}'s ceiling (${profile.maxVideoBitrateKbps} kbps).`
      );
      reasons.push(`Reduce video bitrate to <= ${profile.maxVideoBitrateKbps} kbps.`);
    } else if (
      typeof profile.minVideoBitrateKbps === 'number' &&
      report.videoBitrateKbps !== null &&
      report.videoBitrateKbps < profile.minVideoBitrateKbps
    ) {
      warnings.push(
        `Video bitrate (${report.videoBitrateKbps} kbps) is below ${profile.label}'s minimum guideline (${profile.minVideoBitrateKbps} kbps).`
      );
    }

    // File size check
    if (
      typeof profile.maxFileSizeBytes === 'number' &&
      report.fileSizeBytes > profile.maxFileSizeBytes
    ) {
      needsConversion = true;
      conversionReasons.push(
        `File size exceeds ${profile.label}'s limit (${Math.round(profile.maxFileSizeBytes / (1024 * 1024))} MB).`
      );
      reasons.push('Re-encode at a lower bitrate to meet platform file-size limit.');
    }

    // Rotation warning
    if (report.rotationDeg !== 0) {
      warnings.push(
        `Video contains rotation metadata (${report.rotationDeg}°). Re-encoding bakes orientation upright for consistent playback.`
      );
    }

    // Subtitle note
    if (report.hasSubtitleStream && profile.supportsSoftSubtitlesInApi === false) {
      warnings.push(
        `Embedded subtitle stream detected, but ${profile.label} API expects separate caption uploads.`
      );
    }

    // Progressive / interlacing check
    if (
      profile.requiresProgressive === true &&
      report.fieldOrder &&
      report.fieldOrder !== 'progressive' &&
      report.fieldOrder !== 'unknown'
    ) {
      needsConversion = true;
      conversionReasons.push(`Video appears interlaced (${report.fieldOrder}); progressive scan required.`);
      reasons.push('Deinterlace to progressive scan.');
    }

    let status: CompatibilityStatus;
    if (isUnsupported) {
      status = 'unsupported';
    } else if (manualRequired) {
      status = 'manual_publishing_required';
    } else if (needsConversion) {
      status = 'conversion_required';
    } else if (warnings.length > 0) {
      status = 'compatible_with_warnings';
    } else {
      status = 'compatible';
      reasons.push('Meets verified technical requirements for this platform.');
    }

    return {
      platform,
      label: profile.label,
      targetFormat: profile.targetFormat,
      profileVersion: profile.version,
      status,
      reasons,
      warnings,
      blockers,
      unknownConstraints,
      recommendedConversion: {
        needed: needsConversion,
        videoCodec:
          needsConversion || (vCodec && !profile.preferredVideoCodecs.includes(vCodec))
            ? 'h264'
            : 'copy',
        audioCodec: report.hasAudioStream
          ? needsConversion || (aCodec && !profile.allowedAudioCodecs.includes(aCodec))
            ? 'aac'
            : 'copy'
          : undefined,
        targetWidth,
        targetHeight,
        targetFps,
        targetVideoBitrateKbps,
        targetAspectRatio: profile.recommendedResolution.aspectLabel,
        aspectMode: targetWidth && targetHeight ? 'pad' : 'keep',
        reasons: conversionReasons,
      },
    };
  });
}
