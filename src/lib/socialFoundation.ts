import type {
  MediaAsset,
  MediaAssetKind,
  MediaAssetRole,
  MediaAssetStorage,
  PlatformVariant,
  PublishingJob,
  PublishingJobStatus,
  SocialAccountStatus,
  SocialPlatform,
  VideoMetadata,
  VideoTechnicalValidation,
  WorkItem,
  WorkPlatform,
  WorkStatus,
} from '../types/jarvis';

export const WORK_PLATFORMS: readonly WorkPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
  'work',
] as const;

export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
] as const;

export const WORK_STATUSES: readonly WorkStatus[] = [
  'idea',
  'drafted',
  'ready',
  'published',
] as const;

export const WORK_PLATFORM_LABELS: Record<WorkPlatform, string> = {
  instagram: 'Instagram',
  youtube: 'YouTube',
  facebook: 'Facebook',
  linkedin: 'LinkedIn',
  x: 'X',
  pinterest: 'Pinterest',
  threads: 'Threads',
  work: 'Work',
};

export const WORK_PLATFORM_SHORT_LABELS: Record<WorkPlatform, string> = {
  instagram: 'IG',
  youtube: 'YT',
  facebook: 'FB',
  linkedin: 'LI',
  x: 'X',
  pinterest: 'PIN',
  threads: 'THR',
  work: 'Work',
};

// Synchronized with firebase-blueprint.json and firestore.rules volumetric limits.
export const SOCIAL_LIMITS = {
  idMax: 128,
  formatMax: 40,
  titleMax: 160,
  contentMax: 8000,
  tagsMax: 300,
  urlMax: 2048,
  isoMax: 64,
  shortTextMax: 120,
  mediumTextMax: 240,
  errorTextMax: 400,
  mediaAssetsMax: 10,
  platformVariantsMax: 10,
  publishingJobsMax: 10,
  derivativeAssetIdsMax: 20,
  validationMessagesMax: 12,
  hashtagsMax: 30,
  variantMediaAssetIdsMax: 10,
  maxAssetBytes: 500 * 1024 * 1024, // 500 MB metadata cap (actual file lives in Storage/IndexedDB)
} as const;

const PLATFORM_SET = new Set<WorkPlatform>(WORK_PLATFORMS);
const SOCIAL_PLATFORM_SET = new Set<SocialPlatform>(SOCIAL_PLATFORMS);
const STATUS_SET = new Set<WorkStatus>(WORK_STATUSES);
const ACCOUNT_STATUS_SET = new Set<SocialAccountStatus>([
  'connected',
  'disconnected',
  'expired',
  'pending_review',
]);
const MEDIA_KIND_SET = new Set<MediaAssetKind>([
  'video',
  'image',
  'audio',
  'subtitle',
  'thumbnail',
  'document',
]);
const MEDIA_STORAGE_SET = new Set<MediaAssetStorage>([
  'local_indexeddb',
  'firebase_storage',
  'external_url',
]);
const MEDIA_ROLE_SET = new Set<MediaAssetRole>([
  'original',
  'converted',
  'thumbnail',
  'cover',
  'subtitle',
  'generated',
]);
const JOB_STATUS_SET = new Set<PublishingJobStatus>([
  'draft',
  'queued',
  'scheduled',
  'publishing',
  'published',
  'failed',
  'cancelled',
  'needs_approval',
]);
const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function cleanNum(
  value: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

export function sanitizeWorkPlatform(raw: unknown): WorkPlatform {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'twitter') return 'x';
  return PLATFORM_SET.has(s as WorkPlatform) ? (s as WorkPlatform) : 'work';
}

export function sanitizeSocialPlatform(raw: unknown): SocialPlatform | undefined {
  const s = String(raw ?? '').trim().toLowerCase();
  const normalized = s === 'twitter' ? 'x' : s;
  return SOCIAL_PLATFORM_SET.has(normalized as SocialPlatform)
    ? (normalized as SocialPlatform)
    : undefined;
}

export function sanitizeWorkStatus(
  raw: unknown,
  fallback: WorkStatus = 'idea'
): WorkStatus {
  const s = String(raw ?? '').trim().toLowerCase() as WorkStatus;
  return STATUS_SET.has(s) ? s : fallback;
}

export function sanitizeSocialAccountStatus(raw: unknown): SocialAccountStatus {
  const s = String(raw ?? '').trim().toLowerCase() as SocialAccountStatus;
  return ACCOUNT_STATUS_SET.has(s) ? s : 'disconnected';
}

export function sanitizeSafeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > SOCIAL_LIMITS.urlMax) return undefined;
  if (!HTTP_URL_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function sanitizeIsoString(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > SOCIAL_LIMITS.isoMax) return undefined;
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) return undefined;
    return trimmed;
  }
  if (isRecord(raw) && typeof raw.toDate === 'function') {
    try {
      const date = (raw.toDate as () => Date)();
      if (date instanceof Date && !Number.isNaN(date.getTime())) {
        return date.toISOString();
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function sanitizeStringArray(
  raw: unknown,
  maxItems: number,
  maxLen: number
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    const clean = cleanStr(entry, maxLen);
    if (clean) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeIdArray(raw: unknown, maxItems: number): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    const clean = sanitizeSafeId(entry);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function sanitizeVideoMetadata(raw: unknown): VideoMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const out: VideoMetadata = {};
  const durationSec = cleanNum(raw.durationSec, 0, 86400);
  const width = cleanNum(raw.width, 1, 16384);
  const height = cleanNum(raw.height, 1, 16384);
  const aspectRatio = cleanStr(raw.aspectRatio, 24);
  const fps = cleanNum(raw.fps, 1, 240);
  const codec = cleanStr(raw.codec, 40);
  const audioCodec = cleanStr(raw.audioCodec, 40);
  const bitrateKbps = cleanNum(raw.bitrateKbps, 1, 500000);
  const fileFormat = cleanStr(raw.fileFormat, 24);
  const orientation =
    raw.orientation === 'portrait' ||
    raw.orientation === 'landscape' ||
    raw.orientation === 'square'
      ? raw.orientation
      : undefined;

  if (durationSec !== undefined) out.durationSec = durationSec;
  if (width !== undefined) out.width = width;
  if (height !== undefined) out.height = height;
  if (aspectRatio) out.aspectRatio = aspectRatio;
  if (fps !== undefined) out.fps = fps;
  if (codec) out.codec = codec;
  if (audioCodec) out.audioCodec = audioCodec;
  if (bitrateKbps !== undefined) out.bitrateKbps = bitrateKbps;
  if (typeof raw.hasAudio === 'boolean') out.hasAudio = raw.hasAudio;
  if (fileFormat) out.fileFormat = fileFormat;
  if (orientation) out.orientation = orientation;

  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeVideoTechnicalValidation(
  raw: unknown
): VideoTechnicalValidation | undefined {
  if (!isRecord(raw) || typeof raw.passed !== 'boolean') return undefined;
  const checkedAt = sanitizeIsoString(raw.checkedAt);
  if (!checkedAt) return undefined;

  const out: VideoTechnicalValidation = {
    passed: raw.passed,
    checkedAt,
    errors: sanitizeStringArray(raw.errors, SOCIAL_LIMITS.validationMessagesMax, SOCIAL_LIMITS.mediumTextMax) ?? [],
    warnings: sanitizeStringArray(raw.warnings, SOCIAL_LIMITS.validationMessagesMax, SOCIAL_LIMITS.mediumTextMax) ?? [],
  };

  const platform = sanitizeSocialPlatform(raw.platform);
  if (platform) out.platform = platform;
  const targetFormat = cleanStr(raw.targetFormat, SOCIAL_LIMITS.formatMax);
  if (targetFormat) out.targetFormat = targetFormat;
  const detected = sanitizeVideoMetadata(raw.detected);
  if (detected) out.detected = detected;
  const recommendedPreset = cleanStr(raw.recommendedPreset, SOCIAL_LIMITS.shortTextMax);
  if (recommendedPreset) out.recommendedPreset = recommendedPreset;

  return out;
}

export function sanitizeMediaAsset(raw: unknown): MediaAsset | undefined {
  if (!isRecord(raw)) return undefined;
  const id = sanitizeSafeId(raw.id);
  const fileName = cleanStr(raw.fileName, SOCIAL_LIMITS.mediumTextMax);
  const mimeType = cleanStr(raw.mimeType, SOCIAL_LIMITS.shortTextMax);
  const sizeBytes = cleanNum(raw.sizeBytes, 0, SOCIAL_LIMITS.maxAssetBytes);
  const kind = MEDIA_KIND_SET.has(raw.kind as MediaAssetKind)
    ? (raw.kind as MediaAssetKind)
    : undefined;
  const storage = MEDIA_STORAGE_SET.has(raw.storage as MediaAssetStorage)
    ? (raw.storage as MediaAssetStorage)
    : undefined;

  if (!id || !fileName || !mimeType || sizeBytes === undefined || !kind || !storage) {
    return undefined;
  }

  const out: MediaAsset = {
    id,
    kind,
    storage,
    fileName,
    mimeType,
    sizeBytes,
  };

  const assetRole =
    typeof raw.assetRole === 'string' && MEDIA_ROLE_SET.has(raw.assetRole as MediaAssetRole)
      ? (raw.assetRole as MediaAssetRole)
      : undefined;
  if (assetRole) out.assetRole = assetRole;
  const originalFileName = cleanStr(raw.originalFileName, SOCIAL_LIMITS.mediumTextMax);
  if (originalFileName) out.originalFileName = originalFileName;
  const workItemId = sanitizeSafeId(raw.workItemId);
  if (workItemId) out.workItemId = workItemId;
  const storagePath = cleanStr(raw.storagePath, 512);
  if (storagePath) out.storagePath = storagePath;
  const downloadUrl = sanitizeHttpUrl(raw.downloadUrl);
  if (downloadUrl) out.downloadUrl = downloadUrl;
  const localKey = cleanStr(raw.localKey, SOCIAL_LIMITS.mediumTextMax);
  if (localKey) out.localKey = localKey;
  const checksum = cleanStr(raw.checksum, 128);
  if (checksum) out.checksum = checksum;
  const width = cleanNum(raw.width, 1, 16384);
  if (width !== undefined) out.width = width;
  const height = cleanNum(raw.height, 1, 16384);
  if (height !== undefined) out.height = height;
  const durationSec = cleanNum(raw.durationSec, 0, 86400);
  if (durationSec !== undefined) out.durationSec = durationSec;
  const videoMetadata = sanitizeVideoMetadata(raw.videoMetadata);
  if (videoMetadata) out.videoMetadata = videoMetadata;
  const technicalValidation = sanitizeVideoTechnicalValidation(raw.technicalValidation);
  if (technicalValidation) out.technicalValidation = technicalValidation;
  if (typeof raw.isDerivative === 'boolean') out.isDerivative = raw.isDerivative;
  const sourceAssetId = sanitizeSafeId(raw.sourceAssetId);
  if (sourceAssetId) out.sourceAssetId = sourceAssetId;
  const derivativeAssetIds = sanitizeIdArray(
    raw.derivativeAssetIds,
    SOCIAL_LIMITS.derivativeAssetIdsMax
  );
  if (derivativeAssetIds) out.derivativeAssetIds = derivativeAssetIds;
  const createdAt = sanitizeIsoString(raw.createdAt);
  if (createdAt) out.createdAt = createdAt;
  const updatedAt = sanitizeIsoString(raw.updatedAt);
  if (updatedAt) out.updatedAt = updatedAt;

  return out;
}

export function sanitizePlatformVariant(raw: unknown): PlatformVariant | undefined {
  if (!isRecord(raw)) return undefined;
  const id = sanitizeSafeId(raw.id);
  const format = cleanStr(raw.format, SOCIAL_LIMITS.formatMax);
  if (!id || !format) return undefined;

  const out: PlatformVariant = {
    id,
    platform: sanitizeWorkPlatform(raw.platform),
    format,
  };

  const title = cleanStr(raw.title, SOCIAL_LIMITS.titleMax);
  if (title) out.title = title;
  const caption = cleanStr(raw.caption, SOCIAL_LIMITS.contentMax);
  if (caption) out.caption = caption;
  const description = cleanStr(raw.description, SOCIAL_LIMITS.contentMax);
  if (description) out.description = description;
  const tags = cleanStr(raw.tags, SOCIAL_LIMITS.tagsMax);
  if (tags) out.tags = tags;
  const hashtags = sanitizeStringArray(raw.hashtags, SOCIAL_LIMITS.hashtagsMax, 64);
  if (hashtags) out.hashtags = hashtags;
  const firstComment = cleanStr(raw.firstComment, 2200);
  if (firstComment) out.firstComment = firstComment;
  const callToAction = cleanStr(raw.callToAction, SOCIAL_LIMITS.shortTextMax);
  if (callToAction) out.callToAction = callToAction;
  const linkUrl = sanitizeHttpUrl(raw.linkUrl);
  if (linkUrl) out.linkUrl = linkUrl;
  if (typeof raw.status === 'string' && STATUS_SET.has(raw.status as WorkStatus)) {
    out.status = raw.status as WorkStatus;
  }
  const scheduledAt = sanitizeIsoString(raw.scheduledAt);
  if (scheduledAt) out.scheduledAt = scheduledAt;
  const mediaAssetIds = sanitizeIdArray(raw.mediaAssetIds, SOCIAL_LIMITS.variantMediaAssetIdsMax);
  if (mediaAssetIds) out.mediaAssetIds = mediaAssetIds;
  const thumbnailAssetId = sanitizeSafeId(raw.thumbnailAssetId);
  if (thumbnailAssetId) out.thumbnailAssetId = thumbnailAssetId;
  const subtitleAssetId = sanitizeSafeId(raw.subtitleAssetId);
  if (subtitleAssetId) out.subtitleAssetId = subtitleAssetId;
  const validation = sanitizeVideoTechnicalValidation(raw.validation);
  if (validation) out.validation = validation;
  const externalPostId = cleanStr(raw.externalPostId, SOCIAL_LIMITS.idMax);
  if (externalPostId) out.externalPostId = externalPostId;
  const externalPostUrl = sanitizeHttpUrl(raw.externalPostUrl);
  if (externalPostUrl) out.externalPostUrl = externalPostUrl;
  const updatedAt = sanitizeIsoString(raw.updatedAt);
  if (updatedAt) out.updatedAt = updatedAt;

  return out;
}

export function sanitizePublishingJob(raw: unknown): PublishingJob | undefined {
  if (!isRecord(raw)) return undefined;
  const id = sanitizeSafeId(raw.id);
  const platform = sanitizeSocialPlatform(raw.platform);
  const status = JOB_STATUS_SET.has(raw.status as PublishingJobStatus)
    ? (raw.status as PublishingJobStatus)
    : undefined;
  const attempts = cleanNum(raw.attempts, 0, 100);
  if (!id || !platform || !status || attempts === undefined) return undefined;

  const out: PublishingJob = {
    id,
    platform,
    status,
    attempts,
  };

  const workItemId = sanitizeSafeId(raw.workItemId);
  if (workItemId) out.workItemId = workItemId;
  const variantId = sanitizeSafeId(raw.variantId);
  if (variantId) out.variantId = variantId;
  const connectedAccountId = sanitizeSafeId(raw.connectedAccountId);
  if (connectedAccountId) out.connectedAccountId = connectedAccountId;
  if (raw.mode === 'api' || raw.mode === 'assisted_bridge' || raw.mode === 'manual') {
    out.mode = raw.mode;
  }
  const scheduledAt = sanitizeIsoString(raw.scheduledAt);
  if (scheduledAt) out.scheduledAt = scheduledAt;
  const startedAt = sanitizeIsoString(raw.startedAt);
  if (startedAt) out.startedAt = startedAt;
  const completedAt = sanitizeIsoString(raw.completedAt);
  if (completedAt) out.completedAt = completedAt;
  const maxAttempts = cleanNum(raw.maxAttempts, 1, 20);
  if (maxAttempts !== undefined) out.maxAttempts = maxAttempts;
  const lastError = cleanStr(raw.lastError, SOCIAL_LIMITS.errorTextMax);
  if (lastError) out.lastError = lastError;
  const externalPostId = cleanStr(raw.externalPostId, SOCIAL_LIMITS.idMax);
  if (externalPostId) out.externalPostId = externalPostId;
  const externalPostUrl = sanitizeHttpUrl(raw.externalPostUrl);
  if (externalPostUrl) out.externalPostUrl = externalPostUrl;
  const approvedAt = sanitizeIsoString(raw.approvedAt);
  if (approvedAt) out.approvedAt = approvedAt;
  const idempotencyKey = cleanStr(raw.idempotencyKey, SOCIAL_LIMITS.idMax);
  if (idempotencyKey) out.idempotencyKey = idempotencyKey;
  const createdAt = sanitizeIsoString(raw.createdAt);
  if (createdAt) out.createdAt = createdAt;
  const updatedAt = sanitizeIsoString(raw.updatedAt);
  if (updatedAt) out.updatedAt = updatedAt;

  return out;
}

export type WorkItemExtendedPatch = Partial<
  Pick<
    WorkItem,
    | 'platform'
    | 'format'
    | 'title'
    | 'content'
    | 'tags'
    | 'status'
    | 'mediaAssets'
    | 'platformVariants'
    | 'publishingJobs'
    | 'connectedAccountId'
    | 'scheduledAt'
    | 'approvedAt'
    | 'publishedAt'
    | 'externalPostId'
    | 'externalPostUrl'
    | 'technicalValidation'
    | 'derivativeAssetIds'
    | 'thumbnailAssetId'
    | 'subtitleAssetId'
  >
>;

/**
 * Safely normalizes legacy and extended WorkItem records from Firestore or localStorage.
 * Missing optional fields are intentionally left undefined so legacy documents are never
 * overwritten with empty arrays or empty strings.
 */
export function normalizeLegacyWorkItem(
  id: string,
  data: Record<string, unknown>
): WorkItem {
  const item: WorkItem = {
    id,
    platform: sanitizeWorkPlatform(data.platform),
    format: String(data.format ?? 'Document').slice(0, SOCIAL_LIMITS.formatMax),
    title: String(data.title ?? '').slice(0, SOCIAL_LIMITS.titleMax),
    content: String(data.content ?? '').slice(0, SOCIAL_LIMITS.contentMax),
    tags: String(data.tags ?? '').slice(0, SOCIAL_LIMITS.tagsMax),
    status: sanitizeWorkStatus(data.status, 'idea'),
  };

  if (typeof data.updatedLabel === 'string' && data.updatedLabel.trim()) {
    item.updatedLabel = data.updatedLabel.trim().slice(0, 48);
  }

  if (Array.isArray(data.mediaAssets)) {
    const assets = data.mediaAssets
      .map(sanitizeMediaAsset)
      .filter((a): a is MediaAsset => Boolean(a))
      .slice(0, SOCIAL_LIMITS.mediaAssetsMax);
    if (assets.length > 0) item.mediaAssets = assets;
  }

  if (Array.isArray(data.platformVariants)) {
    const variants = data.platformVariants
      .map(sanitizePlatformVariant)
      .filter((v): v is PlatformVariant => Boolean(v))
      .slice(0, SOCIAL_LIMITS.platformVariantsMax);
    if (variants.length > 0) item.platformVariants = variants;
  }

  if (Array.isArray(data.publishingJobs)) {
    const jobs = data.publishingJobs
      .map(sanitizePublishingJob)
      .filter((j): j is PublishingJob => Boolean(j))
      .slice(0, SOCIAL_LIMITS.publishingJobsMax);
    if (jobs.length > 0) item.publishingJobs = jobs;
  }

  const connectedAccountId = sanitizeSafeId(data.connectedAccountId);
  if (connectedAccountId) item.connectedAccountId = connectedAccountId;

  const scheduledAt = sanitizeIsoString(data.scheduledAt);
  if (scheduledAt) item.scheduledAt = scheduledAt;

  const approvedAt = sanitizeIsoString(data.approvedAt);
  if (approvedAt) item.approvedAt = approvedAt;

  const publishedAt = sanitizeIsoString(data.publishedAt);
  if (publishedAt) item.publishedAt = publishedAt;

  const externalPostId = cleanStr(data.externalPostId, SOCIAL_LIMITS.idMax);
  if (externalPostId) item.externalPostId = externalPostId;

  const externalPostUrl = sanitizeHttpUrl(data.externalPostUrl);
  if (externalPostUrl) item.externalPostUrl = externalPostUrl;

  const technicalValidation = sanitizeVideoTechnicalValidation(data.technicalValidation);
  if (technicalValidation) item.technicalValidation = technicalValidation;

  if (Array.isArray(data.derivativeAssetIds)) {
    const ids = sanitizeIdArray(data.derivativeAssetIds, SOCIAL_LIMITS.derivativeAssetIdsMax);
    if (ids && ids.length > 0) item.derivativeAssetIds = ids;
  }

  const thumbnailAssetId = sanitizeSafeId(data.thumbnailAssetId);
  if (thumbnailAssetId) item.thumbnailAssetId = thumbnailAssetId;

  const subtitleAssetId = sanitizeSafeId(data.subtitleAssetId);
  if (subtitleAssetId) item.subtitleAssetId = subtitleAssetId;

  return item;
}

/**
 * Sanitizes only the optional extended fields explicitly provided in a create/update patch.
 * Unspecified fields are omitted so Firestore updates never clobber or backfill legacy docs.
 */
export function sanitizeOptionalWorkItemFields(
  patch: WorkItemExtendedPatch
): Partial<WorkItem> {
  const out: Partial<WorkItem> = {};

  if (patch.mediaAssets !== undefined && Array.isArray(patch.mediaAssets)) {
    out.mediaAssets = patch.mediaAssets
      .map(sanitizeMediaAsset)
      .filter((a): a is MediaAsset => Boolean(a))
      .slice(0, SOCIAL_LIMITS.mediaAssetsMax);
  }
  if (patch.platformVariants !== undefined && Array.isArray(patch.platformVariants)) {
    out.platformVariants = patch.platformVariants
      .map(sanitizePlatformVariant)
      .filter((v): v is PlatformVariant => Boolean(v))
      .slice(0, SOCIAL_LIMITS.platformVariantsMax);
  }
  if (patch.publishingJobs !== undefined && Array.isArray(patch.publishingJobs)) {
    out.publishingJobs = patch.publishingJobs
      .map(sanitizePublishingJob)
      .filter((j): j is PublishingJob => Boolean(j))
      .slice(0, SOCIAL_LIMITS.publishingJobsMax);
  }
  if (patch.connectedAccountId !== undefined) {
    const id = sanitizeSafeId(patch.connectedAccountId);
    if (id) out.connectedAccountId = id;
  }
  if (patch.scheduledAt !== undefined) {
    const iso = sanitizeIsoString(patch.scheduledAt);
    if (iso) out.scheduledAt = iso;
  }
  if (patch.approvedAt !== undefined) {
    const iso = sanitizeIsoString(patch.approvedAt);
    if (iso) out.approvedAt = iso;
  }
  if (patch.publishedAt !== undefined) {
    const iso = sanitizeIsoString(patch.publishedAt);
    if (iso) out.publishedAt = iso;
  }
  if (patch.externalPostId !== undefined) {
    const extId = cleanStr(patch.externalPostId, SOCIAL_LIMITS.idMax);
    if (extId) out.externalPostId = extId;
  }
  if (patch.externalPostUrl !== undefined) {
    const url = sanitizeHttpUrl(patch.externalPostUrl);
    if (url) out.externalPostUrl = url;
  }
  if (patch.technicalValidation !== undefined) {
    const val = sanitizeVideoTechnicalValidation(patch.technicalValidation);
    if (val) out.technicalValidation = val;
  }
  if (patch.derivativeAssetIds !== undefined && Array.isArray(patch.derivativeAssetIds)) {
    const ids = sanitizeIdArray(patch.derivativeAssetIds, SOCIAL_LIMITS.derivativeAssetIdsMax);
    if (ids) out.derivativeAssetIds = ids;
  }
  if (patch.thumbnailAssetId !== undefined) {
    const id = sanitizeSafeId(patch.thumbnailAssetId);
    if (id) out.thumbnailAssetId = id;
  }
  if (patch.subtitleAssetId !== undefined) {
    const id = sanitizeSafeId(patch.subtitleAssetId);
    if (id) out.subtitleAssetId = id;
  }

  return out;
}
