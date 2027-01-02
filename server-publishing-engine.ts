import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { verifyStudioFirebaseBearer } from './server-studio-engine.ts';
import type { SocialPlatform } from './src/types/jarvis.ts';
import type {
  CampaignPublishSummary,
  PublishAttemptLog,
  PublishingEngineJob,
  PublishingEngineStatus,
  PublishingErrorClass,
  PublishingQueueOverview,
  PublishingVariantRecord,
  VariantPlatformSettings,
} from './src/types/publishing.ts';
import {
  buildManualFallbackPackage,
  getAllPlatformCapabilities,
  PUBLISHER_ADAPTERS,
  type PublisherAdapter,
  type PublisherRuntimeAccount,
} from './server-publishing-adapters.ts';
import {
  getOAuthAppUrl,
  getRuntimeAccountForOwner,
  SOCIAL_PLATFORMS,
} from './server-social-oauth.ts';

// ---------------------------------------------------------------------------
// Persistent storage (node:sqlite DatabaseSync with atomic JSON fallback)
// ---------------------------------------------------------------------------
interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number };
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close?(): void;
}

interface StoredVariantRow {
  ownerId: string;
  record: PublishingVariantRecord;
}

interface JsonFallbackStore {
  version: 1;
  variants: Record<string, StoredVariantRow>;
  jobs: Record<string, PublishingEngineJob>;
}

const DATA_DIR = path.resolve('data');
const SQLITE_PATH = path.join(DATA_DIR, 'jarvis-publishing.sqlite');
const JSON_FALLBACK_PATH = path.join(DATA_DIR, 'jarvis-publishing.json');
const OWNER_COOKIE_NAME = 'jarvis_social_owner';
const WORKER_POLL_MS = 10_000;
const VERIFY_POLL_DELAY_MS = 15_000;
const BASE_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 5 * 60_000;

let sqliteDb: SqliteDbLike | null = null;
let storageInitialized = false;
let storageMode: 'sqlite' | 'json-fallback' = 'json-fallback';
let activeDbPath = SQLITE_PATH;
let activeJsonPath = JSON_FALLBACK_PATH;
let jsonCache: JsonFallbackStore = { version: 1, variants: {}, jobs: {} };

const inFlightJobIds = new Set<string>();
let workerTimer: NodeJS.Timeout | null = null;
let workerRunning = false;
let lastTickAt: string | undefined;

export async function initPublishingStorage(customPaths?: {
  sqlitePath?: string;
  jsonPath?: string;
}): Promise<'sqlite' | 'json-fallback'> {
  if (customPaths?.sqlitePath || customPaths?.jsonPath) {
    // Allow isolated test database without touching production data/
    storageInitialized = false;
    try {
      sqliteDb?.close?.();
    } catch {
      // ignore
    }
    sqliteDb = null;
    activeDbPath = customPaths.sqlitePath || SQLITE_PATH;
    activeJsonPath = customPaths.jsonPath || JSON_FALLBACK_PATH;
  }
  if (storageInitialized) return storageMode;
  storageInitialized = true;

  const dir = path.dirname(activeDbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  try {
    const sqliteMod = (await import('node:sqlite' as string)) as {
      DatabaseSync: new (filePath: string) => SqliteDbLike;
    };
    const db = new sqliteMod.DatabaseSync(activeDbPath);
    try {
      if (fs.existsSync(activeDbPath)) fs.chmodSync(activeDbPath, 0o600);
    } catch {
      // ignore if unsupported by filesystem
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS publishing_variants (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        content_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        status TEXT NOT NULL,
        approval_status TEXT NOT NULL,
        scheduled_at TEXT,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pub_variants_owner ON publishing_variants (owner_id);
      CREATE INDEX IF NOT EXISTS idx_pub_variants_content ON publishing_variants (content_id);

      CREATE TABLE IF NOT EXISTS publishing_jobs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        content_id TEXT NOT NULL,
        variant_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        next_run_at TEXT,
        scheduled_at TEXT,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pub_jobs_owner ON publishing_jobs (owner_id);
      CREATE INDEX IF NOT EXISTS idx_pub_jobs_status_next ON publishing_jobs (status, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_pub_jobs_variant ON publishing_jobs (variant_id);
    `);
    sqliteDb = db;
    storageMode = 'sqlite';
    return storageMode;
  } catch {
    sqliteDb = null;
    storageMode = 'json-fallback';
    if (fs.existsSync(activeJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(activeJsonPath, 'utf8')) as JsonFallbackStore;
        if (parsed && parsed.variants && parsed.jobs) jsonCache = parsed;
      } catch {
        jsonCache = { version: 1, variants: {}, jobs: {} };
      }
    }
    return storageMode;
  }
}

function flushJsonFallback(): void {
  const dir = path.dirname(activeJsonPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${activeJsonPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(jsonCache, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, activeJsonPath);
    try {
      fs.chmodSync(activeJsonPath, 0o600);
    } catch {
      // ignore if unsupported by filesystem
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function purgePublishingDataForOwner(
  ownerId: string
): { deletedVariants: number; deletedJobs: number } {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!cleanOwner.startsWith('fb:') || cleanOwner.length <= 3) {
    return { deletedVariants: 0, deletedJobs: 0 };
  }
  if (sqliteDb) {
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      const vRes = sqliteDb.prepare('DELETE FROM publishing_variants WHERE owner_id = ?').run(cleanOwner);
      const jRes = sqliteDb.prepare('DELETE FROM publishing_jobs WHERE owner_id = ?').run(cleanOwner);
      sqliteDb.exec('COMMIT');
      return {
        deletedVariants: Number((vRes as { changes?: number })?.changes || 0),
        deletedJobs: Number((jRes as { changes?: number })?.changes || 0),
      };
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
  let deletedVariants = 0;
  let deletedJobs = 0;
  for (const [id, v] of Object.entries(jsonCache.variants)) {
    if (v.ownerId === cleanOwner) {
      delete jsonCache.variants[id];
      deletedVariants += 1;
    }
  }
  for (const [id, j] of Object.entries(jsonCache.jobs)) {
    if (j.ownerId === cleanOwner) {
      delete jsonCache.jobs[id];
      deletedJobs += 1;
    }
  }
  if (deletedVariants > 0 || deletedJobs > 0) {
    flushJsonFallback();
  }
  return { deletedVariants, deletedJobs };
}

// ---------------------------------------------------------------------------
// Low-level repository operations
// ---------------------------------------------------------------------------
export function saveVariantRecord(ownerId: string, record: PublishingVariantRecord): void {
  if (sqliteDb) {
    sqliteDb
      .prepare(`
        INSERT INTO publishing_variants (id, owner_id, content_id, platform, status, approval_status, scheduled_at, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          platform = excluded.platform,
          status = excluded.status,
          approval_status = excluded.approval_status,
          scheduled_at = excluded.scheduled_at,
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `)
      .run(
        record.id,
        ownerId,
        record.contentId,
        record.platform,
        record.status,
        record.approvalStatus,
        record.scheduledAt ?? null,
        JSON.stringify(record),
        record.createdAt,
        record.updatedAt
      );
    return;
  }
  jsonCache.variants[record.id] = { ownerId, record };
  flushJsonFallback();
}

export function getVariantRow(id: string): StoredVariantRow | undefined {
  if (sqliteDb) {
    const row = sqliteDb
      .prepare('SELECT owner_id, data_json FROM publishing_variants WHERE id = ?')
      .get(id);
    if (!row) return undefined;
    return {
      ownerId: String(row.owner_id),
      record: JSON.parse(String(row.data_json)) as PublishingVariantRecord,
    };
  }
  return jsonCache.variants[id];
}

export function listVariantsForOwner(ownerId: string): PublishingVariantRecord[] {
  if (sqliteDb) {
    const rows = sqliteDb
      .prepare('SELECT data_json FROM publishing_variants WHERE owner_id = ? ORDER BY updated_at DESC')
      .all(ownerId);
    return rows.map((r) => JSON.parse(String(r.data_json)) as PublishingVariantRecord);
  }
  return Object.values(jsonCache.variants)
    .filter((v) => v.ownerId === ownerId)
    .map((v) => v.record)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function deleteVariantRow(id: string, ownerId: string): boolean {
  if (sqliteDb) {
    const res = sqliteDb
      .prepare('DELETE FROM publishing_variants WHERE id = ? AND owner_id = ?')
      .run(id, ownerId);
    return Number(res.changes ?? 0) > 0;
  }
  const existing = jsonCache.variants[id];
  if (!existing || existing.ownerId !== ownerId) return false;
  delete jsonCache.variants[id];
  flushJsonFallback();
  return true;
}

function normalizeJobRecord(raw: PublishingEngineJob): PublishingEngineJob {
  const rec = raw as PublishingEngineJob & { attempts?: number; maxAttempts?: number };
  return {
    ...raw,
    retryCount:
      typeof rec.retryCount === 'number' && Number.isFinite(rec.retryCount)
        ? rec.retryCount
        : typeof rec.attempts === 'number' && Number.isFinite(rec.attempts)
          ? rec.attempts
          : 0,
    maxRetries:
      typeof rec.maxRetries === 'number' && Number.isFinite(rec.maxRetries)
        ? rec.maxRetries
        : typeof rec.maxAttempts === 'number' && Number.isFinite(rec.maxAttempts)
          ? rec.maxAttempts
          : 3,
    attemptLogs: Array.isArray(rec.attemptLogs) ? rec.attemptLogs : [],
  };
}

export function saveJobRecord(job: PublishingEngineJob): void {
  const normalized = normalizeJobRecord(job);
  if (sqliteDb) {
    sqliteDb
      .prepare(`
        INSERT INTO publishing_jobs (id, owner_id, content_id, variant_id, platform, status, idempotency_key, next_run_at, scheduled_at, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          next_run_at = excluded.next_run_at,
          scheduled_at = excluded.scheduled_at,
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `)
      .run(
        normalized.id,
        normalized.ownerId,
        normalized.contentId,
        normalized.variantId,
        normalized.platform,
        normalized.status,
        normalized.idempotencyKey,
        normalized.nextRunAt ?? null,
        normalized.scheduledAt ?? null,
        JSON.stringify(normalized),
        normalized.createdAt,
        normalized.updatedAt
      );
    return;
  }
  jsonCache.jobs[normalized.id] = normalized;
  flushJsonFallback();
}

export function getJobById(id: string): PublishingEngineJob | undefined {
  if (sqliteDb) {
    const row = sqliteDb
      .prepare('SELECT data_json FROM publishing_jobs WHERE id = ?')
      .get(id);
    return row ? normalizeJobRecord(JSON.parse(String(row.data_json)) as PublishingEngineJob) : undefined;
  }
  return jsonCache.jobs[id] ? normalizeJobRecord(jsonCache.jobs[id]) : undefined;
}

export function getJobByIdempotencyKey(key: string): PublishingEngineJob | undefined {
  if (sqliteDb) {
    const row = sqliteDb
      .prepare('SELECT data_json FROM publishing_jobs WHERE idempotency_key = ?')
      .get(key);
    return row ? normalizeJobRecord(JSON.parse(String(row.data_json)) as PublishingEngineJob) : undefined;
  }
  const found = Object.values(jsonCache.jobs).find((j) => j.idempotencyKey === key);
  return found ? normalizeJobRecord(found) : undefined;
}

export function listJobsForOwner(ownerId: string): PublishingEngineJob[] {
  if (sqliteDb) {
    const rows = sqliteDb
      .prepare('SELECT data_json FROM publishing_jobs WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 300')
      .all(ownerId);
    return rows.map((r) => normalizeJobRecord(JSON.parse(String(r.data_json)) as PublishingEngineJob));
  }
  return Object.values(jsonCache.jobs)
    .filter((j) => j.ownerId === ownerId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 300)
    .map(normalizeJobRecord);
}

function listActiveJobsForVariant(variantId: string): PublishingEngineJob[] {
  const activeStatuses: PublishingEngineStatus[] = ['scheduled', 'queued', 'publishing', 'verifying', 'retry_wait'];
  if (sqliteDb) {
    const rows = sqliteDb
      .prepare(`SELECT data_json FROM publishing_jobs WHERE variant_id = ? AND status IN ('scheduled','queued','publishing','verifying','retry_wait')`)
      .all(variantId);
    return rows.map((r) => normalizeJobRecord(JSON.parse(String(r.data_json)) as PublishingEngineJob));
  }
  return Object.values(jsonCache.jobs)
    .filter((j) => j.variantId === variantId && activeStatuses.includes(j.status))
    .map(normalizeJobRecord);
}

function listDueJobs(nowIso: string): PublishingEngineJob[] {
  if (sqliteDb) {
    const rows = sqliteDb
      .prepare(`
        SELECT data_json FROM publishing_jobs
        WHERE status IN ('queued','scheduled','retry_wait','verifying')
          AND (next_run_at IS NULL OR next_run_at <= ?)
        ORDER BY next_run_at ASC
        LIMIT 25
      `)
      .all(nowIso);
    return rows.map((r) => normalizeJobRecord(JSON.parse(String(r.data_json)) as PublishingEngineJob));
  }
  const runnable: PublishingEngineStatus[] = ['queued', 'scheduled', 'retry_wait', 'verifying'];
  return Object.values(jsonCache.jobs)
    .filter((j) => runnable.includes(j.status) && (!j.nextRunAt || j.nextRunAt <= nowIso))
    .sort((a, b) => (a.nextRunAt || '').localeCompare(b.nextRunAt || ''))
    .slice(0, 25)
    .map(normalizeJobRecord);
}

// ---------------------------------------------------------------------------
// Core Domain Functions (exported for tests & routes)
// ---------------------------------------------------------------------------
function isSocialPlatform(raw: string): raw is SocialPlatform {
  return (SOCIAL_PLATFORMS as string[]).includes(raw);
}

function sanitizeTimezone(raw: unknown): string {
  const tz = typeof raw === 'string' && raw.trim() ? raw.trim() : 'UTC';
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function sanitizeStringArray(raw: unknown, maxLen = 40): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean).slice(0, maxLen);
  }
  if (typeof raw === 'string') {
    return raw.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean).slice(0, maxLen);
  }
  return [];
}

function sanitizeSettings(raw: unknown): VariantPlatformSettings {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const vis = obj.visibility;
  return {
    visibility: vis === 'public' || vis === 'unlisted' || vis === 'private' ? vis : undefined,
    category: typeof obj.category === 'string' ? obj.category.slice(0, 80) : undefined,
    boardId: typeof obj.boardId === 'string' ? obj.boardId.slice(0, 120) : undefined,
    firstComment: typeof obj.firstComment === 'string' ? obj.firstComment.slice(0, 1000) : undefined,
    callToAction: typeof obj.callToAction === 'string' ? obj.callToAction.slice(0, 200) : undefined,
    linkUrl: typeof obj.linkUrl === 'string' ? obj.linkUrl.slice(0, 500) : undefined,
    altText: typeof obj.altText === 'string' ? obj.altText.slice(0, 500) : undefined,
    disableComments: typeof obj.disableComments === 'boolean' ? obj.disableComments : undefined,
    madeForKids: typeof obj.madeForKids === 'boolean' ? obj.madeForKids : undefined,
    shareToFeed: typeof obj.shareToFeed === 'boolean' ? obj.shareToFeed : undefined,
    allowRemix: typeof obj.allowRemix === 'boolean' ? obj.allowRemix : undefined,
  };
}

export function createIndependentVariant(params: {
  ownerId: string;
  contentId: string;
  campaignId?: string;
  platform: SocialPlatform;
  format?: string;
  accountId?: string;
  mediaAssetIds?: string[];
  mediaUrls?: string[];
  title?: string;
  caption?: string;
  description?: string;
  tags?: string[];
  hashtags?: string[];
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  subtitleAssetId?: string;
  subtitleUrl?: string;
  settings?: VariantPlatformSettings;
  scheduledAt?: string;
  timezone?: string;
}): PublishingVariantRecord {
  const nowIso = new Date().toISOString();
  const record: PublishingVariantRecord = {
    id: `var-${params.platform}-${crypto.randomBytes(6).toString('hex')}`,
    contentId: params.contentId,
    campaignId: typeof params.campaignId === 'string' && params.campaignId.trim()
      ? params.campaignId.trim().slice(0, 128)
      : undefined,
    platform: params.platform,
    format: params.format?.trim() || (params.platform === 'youtube' ? 'Video' : params.platform === 'instagram' ? 'Reel' : 'Post'),
    accountId: params.accountId,
    mediaAssetIds: [...(params.mediaAssetIds ?? [])],
    mediaUrls: [...(params.mediaUrls ?? [])],
    title: (params.title ?? '').trim().slice(0, 200),
    caption: (params.caption ?? '').trim().slice(0, 5000),
    description: (params.description ?? '').trim().slice(0, 5000),
    tags: [...(params.tags ?? [])],
    hashtags: [...(params.hashtags ?? [])],
    thumbnailAssetId: params.thumbnailAssetId,
    thumbnailUrl: params.thumbnailUrl,
    subtitleAssetId: params.subtitleAssetId,
    subtitleUrl: params.subtitleUrl,
    settings: { ...(params.settings ?? {}) },
    scheduledAt: params.scheduledAt,
    timezone: sanitizeTimezone(params.timezone),
    approvalStatus: 'pending',
    status: 'needs_approval',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  saveVariantRecord(params.ownerId, record);
  return record;
}

export function updateVariantIndependently(
  ownerId: string,
  variantId: string,
  patch: Partial<PublishingVariantRecord>
): PublishingVariantRecord | null {
  const row = getVariantRow(variantId);
  if (!row || row.ownerId !== ownerId) return null;
  const cur = row.record;
  const nowIso = new Date().toISOString();

  // Editing content resets approval ONLY if it changes publishable metadata/media
  const contentEdited =
    (patch.title !== undefined && patch.title !== cur.title) ||
    (patch.caption !== undefined && patch.caption !== cur.caption) ||
    (patch.description !== undefined && patch.description !== cur.description) ||
    (patch.mediaUrls !== undefined && JSON.stringify(patch.mediaUrls) !== JSON.stringify(cur.mediaUrls)) ||
    (patch.mediaAssetIds !== undefined && JSON.stringify(patch.mediaAssetIds) !== JSON.stringify(cur.mediaAssetIds)) ||
    (patch.settings !== undefined && JSON.stringify(patch.settings) !== JSON.stringify(cur.settings));

  const next: PublishingVariantRecord = {
    ...cur,
    accountId: patch.accountId !== undefined ? patch.accountId : cur.accountId,
    format: patch.format !== undefined ? String(patch.format).slice(0, 60) : cur.format,
    mediaAssetIds: patch.mediaAssetIds !== undefined ? sanitizeStringArray(patch.mediaAssetIds, 20) : cur.mediaAssetIds,
    mediaUrls: patch.mediaUrls !== undefined ? sanitizeStringArray(patch.mediaUrls, 20) : cur.mediaUrls,
    title: patch.title !== undefined ? String(patch.title).slice(0, 200) : cur.title,
    caption: patch.caption !== undefined ? String(patch.caption).slice(0, 5000) : cur.caption,
    description: patch.description !== undefined ? String(patch.description).slice(0, 5000) : cur.description,
    tags: patch.tags !== undefined ? sanitizeStringArray(patch.tags, 40) : cur.tags,
    hashtags: patch.hashtags !== undefined ? sanitizeStringArray(patch.hashtags, 40) : cur.hashtags,
    thumbnailAssetId: patch.thumbnailAssetId !== undefined ? patch.thumbnailAssetId : cur.thumbnailAssetId,
    thumbnailUrl: patch.thumbnailUrl !== undefined ? patch.thumbnailUrl : cur.thumbnailUrl,
    subtitleAssetId: patch.subtitleAssetId !== undefined ? patch.subtitleAssetId : cur.subtitleAssetId,
    subtitleUrl: patch.subtitleUrl !== undefined ? patch.subtitleUrl : cur.subtitleUrl,
    settings: patch.settings !== undefined ? sanitizeSettings(patch.settings) : cur.settings,
    timezone: patch.timezone !== undefined ? sanitizeTimezone(patch.timezone) : cur.timezone,
    scheduledAt: patch.scheduledAt !== undefined ? patch.scheduledAt : cur.scheduledAt,
    approvalStatus: contentEdited && cur.status !== 'published' ? 'pending' : cur.approvalStatus,
    status: contentEdited && cur.status !== 'published' ? 'needs_approval' : cur.status,
    updatedAt: nowIso,
  };
  saveVariantRecord(ownerId, next);
  return next;
}

export function approveVariant(ownerId: string, variantId: string, approvedBy: string): PublishingVariantRecord | null {
  const row = getVariantRow(variantId);
  if (!row || row.ownerId !== ownerId) return null;
  const nowIso = new Date().toISOString();
  const next: PublishingVariantRecord = {
    ...row.record,
    approvalStatus: 'approved',
    approvedAt: nowIso,
    approvedBy,
    rejectedAt: undefined,
    rejectedReason: undefined,
    status: row.record.status === 'published' ? 'published' : 'draft',
    updatedAt: nowIso,
  };
  saveVariantRecord(ownerId, next);
  return next;
}

export function rejectVariant(ownerId: string, variantId: string, reason?: string): PublishingVariantRecord | null {
  const row = getVariantRow(variantId);
  if (!row || row.ownerId !== ownerId) return null;
  const nowIso = new Date().toISOString();
  // Cancel any active queued/scheduled jobs for this variant so rejected content can never publish
  for (const job of listActiveJobsForVariant(variantId)) {
    cancelPublishingJob(ownerId, job.id, 'Cancelled because destination variant was rejected.');
  }
  const next: PublishingVariantRecord = {
    ...row.record,
    approvalStatus: 'rejected',
    rejectedAt: nowIso,
    rejectedReason: reason?.trim().slice(0, 500) || 'Rejected by user review',
    status: 'needs_approval',
    updatedAt: nowIso,
  };
  saveVariantRecord(ownerId, next);
  return next;
}

export function makeIdempotencyKey(ownerId: string, variantId: string, scheduledIso?: string): string {
  // Minute-granularity bucket prevents accidental double-clicks/duplicate requests
  const bucket = scheduledIso
    ? new Date(scheduledIso).toISOString().slice(0, 16)
    : 'immediate';
  return crypto.createHash('sha256').update(`${ownerId}:${variantId}:${bucket}`).digest('hex');
}

export function enqueuePublishingJob(params: {
  ownerId: string;
  variantId: string;
  contentTitle?: string;
  scheduledAt?: string;
  timezone?: string;
  mode?: 'api' | 'manual';
  maxRetries?: number;
  forceNewKey?: boolean;
}): { ok: boolean; job?: PublishingEngineJob; duplicatePrevented?: boolean; error?: string; code?: number } {
  const row = getVariantRow(params.variantId);
  if (!row || row.ownerId !== params.ownerId) {
    return { ok: false, error: 'Variant not found for this user.', code: 404 };
  }
  const variant = row.record;

  // HARD INVARIANT: never enqueue or publish unapproved content
  if (variant.approvalStatus !== 'approved') {
    return {
      ok: false,
      error: `Cannot queue ${variant.platform} destination before explicit user approval.`,
      code: 400,
    };
  }

  // Prevent duplicate active jobs for the same variant
  const active = listActiveJobsForVariant(variant.id);
  if (active.length > 0 && !params.forceNewKey) {
    return { ok: true, job: active[0], duplicatePrevented: true };
  }

  const nowIso = new Date().toISOString();
  const isScheduled = Boolean(params.scheduledAt && Date.parse(params.scheduledAt) > Date.now() + 2000);
  const scheduledIso = params.scheduledAt && !Number.isNaN(Date.parse(params.scheduledAt))
    ? new Date(params.scheduledAt).toISOString()
    : undefined;
  const tz = sanitizeTimezone(params.timezone || variant.timezone);

  const idempotencyKey = params.forceNewKey
    ? crypto.createHash('sha256').update(`${params.ownerId}:${variant.id}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`).digest('hex')
    : makeIdempotencyKey(params.ownerId, variant.id, scheduledIso);

  const existingByKey = getJobByIdempotencyKey(idempotencyKey);
  if (existingByKey && existingByKey.status !== 'cancelled' && existingByKey.status !== 'failed') {
    return { ok: true, job: existingByKey, duplicatePrevented: true };
  }

  const finalKey = existingByKey
    ? crypto.createHash('sha256').update(`${idempotencyKey}:retry:${Date.now()}`).digest('hex')
    : idempotencyKey;

  const job: PublishingEngineJob = {
    id: `job-${variant.platform}-${crypto.randomBytes(6).toString('hex')}`,
    ownerId: params.ownerId,
    contentId: variant.contentId,
    contentTitle: params.contentTitle || variant.title,
    variantId: variant.id,
    platform: variant.platform,
    accountId: variant.accountId,
    mode: params.mode ?? 'api',
    scheduledAt: scheduledIso,
    timezone: tz,
    nextRunAt: isScheduled ? scheduledIso : nowIso,
    status: isScheduled ? 'scheduled' : 'queued',
    approvalStatus: 'approved',
    approvedAt: variant.approvedAt,
    retryCount: 0,
    maxRetries: Math.max(0, Math.min(5, params.maxRetries ?? 3)),
    errorClass: 'none',
    idempotencyKey: finalKey,
    attemptLogs: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  saveJobRecord(job);
  saveVariantRecord(params.ownerId, {
    ...variant,
    scheduledAt: scheduledIso ?? variant.scheduledAt,
    timezone: tz,
    status: job.status,
    updatedAt: nowIso,
  });

  return { ok: true, job, duplicatePrevented: false };
}

export function cancelPublishingJob(ownerId: string, jobId: string, reason?: string): PublishingEngineJob | null {
  const job = getJobById(jobId);
  if (!job || job.ownerId !== ownerId) return null;
  if (job.status === 'published' || job.status === 'cancelled') return job;

  const nowIso = new Date().toISOString();
  const next: PublishingEngineJob = {
    ...job,
    status: 'cancelled',
    nextRunAt: undefined,
    cancelledAt: nowIso,
    completedAt: nowIso,
    error: reason || 'Cancelled by user.',
    attemptLogs: appendLog(job, {
      attempt: job.retryCount,
      at: nowIso,
      stage: 'cancel',
      outcome: 'failed',
      message: reason || 'Job cancelled before publication.',
    }),
    updatedAt: nowIso,
  };
  saveJobRecord(next);

  const row = getVariantRow(job.variantId);
  if (row && row.ownerId === ownerId && row.record.status !== 'published') {
    saveVariantRecord(ownerId, { ...row.record, status: 'cancelled', updatedAt: nowIso });
  }
  return next;
}

export function reschedulePublishingJob(
  ownerId: string,
  jobId: string,
  scheduledAtIso: string,
  timezone?: string
): PublishingEngineJob | null {
  const job = getJobById(jobId);
  if (!job || job.ownerId !== ownerId) return null;
  if (job.status === 'published') return null;
  const parsed = Date.parse(scheduledAtIso);
  if (Number.isNaN(parsed)) return null;

  const nowIso = new Date().toISOString();
  const iso = new Date(parsed).toISOString();
  const tz = sanitizeTimezone(timezone || job.timezone);
  const next: PublishingEngineJob = {
    ...job,
    scheduledAt: iso,
    nextRunAt: iso,
    timezone: tz,
    status: parsed > Date.now() + 2000 ? 'scheduled' : 'queued',
    cancelledAt: undefined,
    error: undefined,
    errorClass: 'none',
    updatedAt: nowIso,
  };
  saveJobRecord(next);

  const row = getVariantRow(job.variantId);
  if (row && row.ownerId === ownerId) {
    saveVariantRecord(ownerId, {
      ...row.record,
      scheduledAt: iso,
      timezone: tz,
      status: next.status,
      updatedAt: nowIso,
    });
  }
  return next;
}

export function retryPublishingJobManually(ownerId: string, jobId: string): PublishingEngineJob | null {
  const job = getJobById(jobId);
  if (!job || job.ownerId !== ownerId) return null;
  if (job.status === 'published') return null;
  const row = getVariantRow(job.variantId);
  if (!row || row.ownerId !== ownerId || row.record.approvalStatus !== 'approved') return null;

  const nowIso = new Date().toISOString();
  const next: PublishingEngineJob = {
    ...job,
    status: 'queued',
    nextRunAt: nowIso,
    error: undefined,
    errorClass: 'none',
    completedAt: undefined,
    cancelledAt: undefined,
    updatedAt: nowIso,
  };
  saveJobRecord(next);
  saveVariantRecord(ownerId, { ...row.record, status: 'queued', updatedAt: nowIso });
  return next;
}

function appendLog(job: PublishingEngineJob, log: PublishAttemptLog): PublishAttemptLog[] {
  const existing = Array.isArray(job.attemptLogs) ? job.attemptLogs : [];
  return [...existing.slice(-24), log];
}

function computeBackoffMs(retryCount: number): number {
  const raw = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, retryCount - 1)));
  return raw;
}

export async function processJobById(
  jobId: string,
  options?: {
    adapterOverride?: PublisherAdapter;
    accountOverride?: PublisherRuntimeAccount;
  }
): Promise<PublishingEngineJob | null> {
  if (inFlightJobIds.has(jobId)) return getJobById(jobId) ?? null;
  const job = getJobById(jobId);
  if (!job) return null;
  if (job.status === 'published' || job.status === 'cancelled' || job.status === 'failed' || job.status === 'manual_required') {
    return job;
  }

  const row = getVariantRow(job.variantId);
  if (!row || row.ownerId !== job.ownerId || row.record.approvalStatus !== 'approved') {
    const nowIso = new Date().toISOString();
    const blocked: PublishingEngineJob = {
      ...job,
      status: 'failed',
      errorClass: 'permanent',
      error: 'Blocked: variant is missing or no longer approved.',
      completedAt: nowIso,
      nextRunAt: undefined,
      attemptLogs: appendLog(job, {
        attempt: job.retryCount,
        at: nowIso,
        stage: 'dispatch',
        outcome: 'failed',
        errorClass: 'permanent',
        message: 'Refused to publish unapproved content.',
      }),
      updatedAt: nowIso,
    };
    saveJobRecord(blocked);
    return blocked;
  }

  inFlightJobIds.add(jobId);
  try {
    const variant = row.record;
    const adapter = options?.adapterOverride ?? PUBLISHER_ADAPTERS[job.platform];
    const runtimeAccount = options?.accountOverride ?? getRuntimeAccountForOwner(job.ownerId, job.platform);
    const nowIso = new Date().toISOString();

    // Stage B: Verification polling when job already accepted upstream
    if (job.status === 'verifying') {
      const ver = await adapter.verify({
        variant,
        account: runtimeAccount,
        creationContainerId: job.creationContainerId,
        externalPostId: job.externalPostId,
      });
      const verAt = new Date().toISOString();
      if (ver.status === 'verified' && ver.externalPostId) {
        const done: PublishingEngineJob = {
          ...job,
          status: 'published',
          errorClass: 'none',
          error: undefined,
          externalPostId: ver.externalPostId,
          externalPostUrl: ver.externalPostUrl,
          verifiedAt: verAt,
          verificationMethod: ver.verificationMethod,
          completedAt: verAt,
          nextRunAt: undefined,
          attemptLogs: appendLog(job, {
            attempt: job.retryCount,
            at: verAt,
            stage: 'verify',
            outcome: 'ok',
            message: ver.message,
          }),
          updatedAt: verAt,
        };
        saveJobRecord(done);
        saveVariantRecord(job.ownerId, {
          ...variant,
          status: 'published',
          externalPostId: ver.externalPostId,
          externalPostUrl: ver.externalPostUrl,
          updatedAt: verAt,
        });
        return done;
      }
      if (ver.status === 'pending') {
        const waitMs = VERIFY_POLL_DELAY_MS;
        const waiting: PublishingEngineJob = {
          ...job,
          status: 'verifying',
          errorClass: 'verification_pending',
          externalPostId: ver.externalPostId ?? job.externalPostId,
          nextRunAt: new Date(Date.now() + waitMs).toISOString(),
          attemptLogs: appendLog(job, {
            attempt: job.retryCount,
            at: verAt,
            stage: 'verify',
            outcome: 'verification_pending',
            errorClass: 'verification_pending',
            message: ver.message,
            retryDelayMs: waitMs,
          }),
          updatedAt: verAt,
        };
        saveJobRecord(waiting);
        return waiting;
      }
      if (ver.status === 'retry' && job.retryCount < job.maxRetries) {
        const nextRetry = job.retryCount + 1;
        const delayMs = ver.retryAfterMs ?? computeBackoffMs(nextRetry);
        const retryJob: PublishingEngineJob = {
          ...job,
          status: 'verifying',
          retryCount: nextRetry,
          errorClass: ver.errorClass ?? 'transient',
          error: ver.message,
          nextRunAt: new Date(Date.now() + delayMs).toISOString(),
          attemptLogs: appendLog(job, {
            attempt: nextRetry,
            at: verAt,
            stage: 'verify',
            outcome: 'retry',
            errorClass: ver.errorClass ?? 'transient',
            httpStatus: ver.httpStatus,
            message: ver.message,
            retryDelayMs: delayMs,
          }),
          updatedAt: verAt,
        };
        saveJobRecord(retryJob);
        return retryJob;
      }
      const failedVer: PublishingEngineJob = {
        ...job,
        status: 'failed',
        errorClass: ver.errorClass ?? 'verification_failed',
        error: ver.message,
        completedAt: verAt,
        nextRunAt: undefined,
        attemptLogs: appendLog(job, {
          attempt: job.retryCount,
          at: verAt,
          stage: 'verify',
          outcome: 'failed',
          errorClass: ver.errorClass ?? 'verification_failed',
          httpStatus: ver.httpStatus,
          message: ver.message,
        }),
        updatedAt: verAt,
      };
      saveJobRecord(failedVer);
      saveVariantRecord(job.ownerId, { ...variant, status: 'failed', updatedAt: verAt });
      return failedVer;
    }

    // Stage A: Manual mode fallback requested explicitly
    if (job.mode === 'manual') {
      const pkg = buildManualFallbackPackage(variant, 'Manual publishing mode selected by user.');
      const manualJob: PublishingEngineJob = {
        ...job,
        status: 'manual_required',
        errorClass: 'unsupported_action',
        manualPackage: pkg,
        nextRunAt: undefined,
        completedAt: nowIso,
        attemptLogs: appendLog(job, {
          attempt: job.retryCount,
          at: nowIso,
          stage: 'manual_fallback',
          outcome: 'manual_required',
          message: pkg.reason,
        }),
        updatedAt: nowIso,
      };
      saveJobRecord(manualJob);
      saveVariantRecord(job.ownerId, { ...variant, status: 'manual_required', updatedAt: nowIso });
      return manualJob;
    }

    // Mark publishing
    const publishingJob: PublishingEngineJob = {
      ...job,
      status: 'publishing',
      startedAt: job.startedAt ?? nowIso,
      updatedAt: nowIso,
    };
    saveJobRecord(publishingJob);

    let dispatchRes;
    try {
      dispatchRes = await adapter.dispatch({
        variant,
        account: runtimeAccount,
        idempotencyKey: job.idempotencyKey,
      });
    } catch (err) {
      dispatchRes = {
        status: 'retry' as const,
        errorClass: 'transient' as PublishingErrorClass,
        message: err instanceof Error ? err.message : 'Network error during publish dispatch.',
      };
    }

    const doneIso = new Date().toISOString();

    if (dispatchRes.status === 'manual_required') {
      const pkg = buildManualFallbackPackage(variant, dispatchRes.message);
      const manualJob: PublishingEngineJob = {
        ...publishingJob,
        status: 'manual_required',
        errorClass: dispatchRes.errorClass ?? 'unsupported_action',
        error: dispatchRes.message,
        manualPackage: pkg,
        nextRunAt: undefined,
        completedAt: doneIso,
        attemptLogs: appendLog(publishingJob, {
          attempt: publishingJob.retryCount,
          at: doneIso,
          stage: 'manual_fallback',
          outcome: 'manual_required',
          errorClass: dispatchRes.errorClass,
          message: dispatchRes.message,
        }),
        updatedAt: doneIso,
      };
      saveJobRecord(manualJob);
      saveVariantRecord(job.ownerId, { ...variant, status: 'manual_required', updatedAt: doneIso });
      return manualJob;
    }

    if (dispatchRes.status === 'accepted_pending_verify') {
      // NEVER mark published just because upload was accepted — transition to verifying!
      const verifyingJob: PublishingEngineJob = {
        ...publishingJob,
        status: 'verifying',
        errorClass: 'verification_pending',
        creationContainerId: dispatchRes.creationContainerId,
        externalPostId: dispatchRes.externalPostId,
        verificationMethod: dispatchRes.verificationMethod,
        nextRunAt: new Date(Date.now() + 3000).toISOString(),
        attemptLogs: appendLog(publishingJob, {
          attempt: publishingJob.retryCount,
          at: doneIso,
          stage: 'dispatch',
          outcome: 'verification_pending',
          errorClass: 'verification_pending',
          message: dispatchRes.message,
        }),
        updatedAt: doneIso,
      };
      saveJobRecord(verifyingJob);
      saveVariantRecord(job.ownerId, { ...variant, status: 'verifying', updatedAt: doneIso });
      return verifyingJob;
    }

    if (dispatchRes.status === 'published_verified' && dispatchRes.externalPostId) {
      const pubJob: PublishingEngineJob = {
        ...publishingJob,
        status: 'published',
        errorClass: 'none',
        error: undefined,
        externalPostId: dispatchRes.externalPostId,
        externalPostUrl: dispatchRes.externalPostUrl,
        verifiedAt: doneIso,
        verificationMethod: dispatchRes.verificationMethod || 'api_verified_response',
        completedAt: doneIso,
        nextRunAt: undefined,
        attemptLogs: appendLog(publishingJob, {
          attempt: publishingJob.retryCount,
          at: doneIso,
          stage: 'dispatch',
          outcome: 'ok',
          message: dispatchRes.message,
        }),
        updatedAt: doneIso,
      };
      saveJobRecord(pubJob);
      saveVariantRecord(job.ownerId, {
        ...variant,
        status: 'published',
        externalPostId: dispatchRes.externalPostId,
        externalPostUrl: dispatchRes.externalPostUrl,
        updatedAt: doneIso,
      });
      return pubJob;
    }

    if (dispatchRes.status === 'retry' && publishingJob.retryCount < publishingJob.maxRetries) {
      const nextRetry = publishingJob.retryCount + 1;
      const delayMs = dispatchRes.retryAfterMs ?? computeBackoffMs(nextRetry);
      const retryJob: PublishingEngineJob = {
        ...publishingJob,
        status: 'retry_wait',
        retryCount: nextRetry,
        errorClass: dispatchRes.errorClass ?? 'transient',
        error: dispatchRes.message,
        nextRunAt: new Date(Date.now() + delayMs).toISOString(),
        attemptLogs: appendLog(publishingJob, {
          attempt: nextRetry,
          at: doneIso,
          stage: 'dispatch',
          outcome: 'retry',
          errorClass: dispatchRes.errorClass ?? 'transient',
          httpStatus: dispatchRes.httpStatus,
          message: dispatchRes.message,
          retryDelayMs: delayMs,
        }),
        updatedAt: doneIso,
      };
      saveJobRecord(retryJob);
      saveVariantRecord(job.ownerId, { ...variant, status: 'retry_wait', updatedAt: doneIso });
      return retryJob;
    }

    const failedJob: PublishingEngineJob = {
      ...publishingJob,
      status: 'failed',
      errorClass: dispatchRes.errorClass ?? 'permanent',
      error: dispatchRes.message,
      completedAt: doneIso,
      nextRunAt: undefined,
      attemptLogs: appendLog(publishingJob, {
        attempt: publishingJob.retryCount,
        at: doneIso,
        stage: 'dispatch',
        outcome: 'failed',
        errorClass: dispatchRes.errorClass ?? 'permanent',
        httpStatus: dispatchRes.httpStatus,
        message: dispatchRes.message,
      }),
      updatedAt: doneIso,
    };
    saveJobRecord(failedJob);
    saveVariantRecord(job.ownerId, { ...variant, status: 'failed', updatedAt: doneIso });
    return failedJob;
  } finally {
    inFlightJobIds.delete(jobId);
  }
}

export function buildCampaignSummaries(jobs: PublishingEngineJob[]): CampaignPublishSummary[] {
  const byContent = new Map<string, PublishingEngineJob[]>();
  for (const j of jobs) {
    const arr = byContent.get(j.contentId) ?? [];
    arr.push(j);
    byContent.set(j.contentId, arr);
  }
  const out: CampaignPublishSummary[] = [];
  for (const [contentId, group] of byContent.entries()) {
    const published = group.filter((j) => j.status === 'published').length;
    const failed = group.filter((j) => j.status === 'failed').length;
    const manualRequired = group.filter((j) => j.status === 'manual_required').length;
    const cancelled = group.filter((j) => j.status === 'cancelled').length;
    const needsApproval = group.filter((j) => j.status === 'needs_approval').length;
    const inProgress = group.filter((j) =>
      ['scheduled', 'queued', 'publishing', 'verifying', 'retry_wait'].includes(j.status)
    ).length;
    out.push({
      contentId,
      contentTitle: group[0]?.contentTitle || contentId,
      total: group.length,
      published,
      failed,
      manualRequired,
      inProgress,
      cancelled,
      needsApproval,
      partialSuccess: published > 0 && (failed > 0 || manualRequired > 0),
      jobs: group,
    });
  }
  return out;
}

export async function runWorkerTick(): Promise<number> {
  lastTickAt = new Date().toISOString();
  const due = listDueJobs(lastTickAt);
  let processed = 0;
  for (const job of due) {
    try {
      await processJobById(job.id);
      processed += 1;
    } catch (err) {
      console.error('[PublishingWorker] job error:', job.id, err instanceof Error ? err.message : err);
    }
  }
  return processed;
}

export function startPublishingWorker(): void {
  if (workerTimer) return;
  workerRunning = true;
  workerTimer = setInterval(() => {
    void runWorkerTick().catch((err) => {
      console.error('[PublishingWorker] tick error:', err instanceof Error ? err.message : err);
    });
  }, WORKER_POLL_MS);
  workerTimer.unref?.();
}

export function stopPublishingWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  workerRunning = false;
}

// ---------------------------------------------------------------------------
// Auth / Owner Helpers (reuses same HttpOnly cookie & Firebase verify pattern)
// ---------------------------------------------------------------------------
function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function getSigningKey(): Buffer {
  const secret = process.env['JARVIS_SOCIAL_TOKEN_SECRET']?.trim() || process.env['JARVIS_VAULT_SECRET']?.trim();
  if (secret) return crypto.scryptSync(secret, 'jarvis-social-tokens-v1', 32);
  const g = globalThis as typeof globalThis & { __jarvisSocialEphemeralKey?: Buffer };
  if (!g.__jarvisSocialEphemeralKey) g.__jarvisSocialEphemeralKey = crypto.randomBytes(32);
  return g.__jarvisSocialEphemeralKey;
}

function signOwnerCookie(ownerId: string): string {
  const payload = Buffer.from(ownerId, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOwnerCookie(raw: string | undefined): string | null {
  if (!raw || !raw.includes('.')) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const decoded = Buffer.from(payload, 'base64url').toString('utf8') || '';
    // Stage M3: only verified Firebase fb:<uid> identities are accepted (anonymous sess:*/st:* removed).
    if (!decoded.startsWith('fb:') || decoded.length <= 3) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function verifyFirebaseBearer(idToken: string): Promise<string | null> {
  return verifyStudioFirebaseBearer(idToken);
}

function isAllowedOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const expected = new URL(getOAuthAppUrl()).origin;
    if (origin === expected) return true;
    const expU = new URL(expected);
    const incU = new URL(origin);
    const isLocal = (h: string) => h === 'localhost' || h === '127.0.0.1';
    if (isLocal(expU.hostname) && isLocal(incU.hostname) && expU.port === incU.port) return true;
  } catch {
    return false;
  }
  return false;
}

async function resolveOwnerForRead(req: Request): Promise<string | null> {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const uid = await verifyFirebaseBearer(authHeader.slice(7).trim());
    if (uid) return `fb:${uid}`;
    return null;
  }
  const cookies = parseCookies(req.headers.cookie);
  return verifyOwnerCookie(cookies[OWNER_COOKIE_NAME]);
}

const SAFE_PUB_ID_RE = /^[a-zA-Z0-9_:-]{4,128}$/;
const pubRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkPublishingRateLimit(req: Request, bucketName: string, maxPerMin: number): boolean {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const key = `${bucketName}:${ip}`;
  const now = Date.now();
  if (pubRateBuckets.size > 5000) pubRateBuckets.clear();
  const entry = pubRateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    pubRateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= maxPerMin) return false;
  entry.count += 1;
  return true;
}

async function resolveOrCreateOwnerForMutation(
  req: Request,
  res: Response,
  rateBucket = 'pub_mutation',
  maxPerMin = 30
): Promise<{ ownerId: string; approvedBy: string } | null> {
  if (!checkPublishingRateLimit(req, rateBucket, maxPerMin)) {
    res.status(429).json({ ok: false, error: 'Too many publishing requests. Wait a moment and retry.' });
    return null;
  }
  const authHeader = req.headers.authorization;
  const usingBearer = Boolean(authHeader && authHeader.startsWith('Bearer '));
  if (!usingBearer && !isAllowedOrigin(req)) {
    res.status(403).json({ ok: false, error: 'Forbidden origin for mutation request.' });
    return null;
  }
  if (usingBearer) {
    const uid = await verifyFirebaseBearer(authHeader!.slice(7).trim());
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Invalid or expired authorization token.' });
      return null;
    }
    return { ownerId: `fb:${uid}`, approvedBy: uid };
  }
  const cookies = parseCookies(req.headers.cookie);
  const existing = verifyOwnerCookie(cookies[OWNER_COOKIE_NAME]);
  if (existing) {
    return { ownerId: existing, approvedBy: existing.slice(3) };
  }
  res.status(401).json({
    ok: false,
    error: 'Verified Firebase authentication is required for publishing actions.',
  });
  return null;
}

// ---------------------------------------------------------------------------
// Express Routes
// ---------------------------------------------------------------------------
function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>
): (req: Request, res: Response) => void {
  return (req, res) => {
    void Promise.resolve(handler(req, res)).catch((err: unknown) => {
      console.error('[PublishingEngineRouteError]', req.method, req.path, err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({
          ok: false,
          error: 'Publishing engine encountered an internal error.',
        });
      }
    });
  };
}

export function registerPublishingEngineRoutes(app: Express): void {
  void initPublishingStorage()
    .then((mode) => {
      console.log(`[PublishingEngine] Persistent queue initialized (${mode}).`);
      startPublishingWorker();
    })
    .catch((err) => {
      console.error('[PublishingEngine] Failed to initialize storage:', err);
    });

  app.get('/api/publishing/overview', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const ownerId = await resolveOwnerForRead(req);
    const variants = ownerId ? listVariantsForOwner(ownerId) : [];
    const jobs = ownerId ? listJobsForOwner(ownerId) : [];

    const counts: PublishingQueueOverview['counts'] = {
      total: jobs.length,
      needs_approval: variants.filter((v) => v.approvalStatus === 'pending').length,
      scheduled: jobs.filter((j) => j.status === 'scheduled').length,
      queued: jobs.filter((j) => j.status === 'queued').length,
      publishing: jobs.filter((j) => j.status === 'publishing').length,
      verifying: jobs.filter((j) => j.status === 'verifying').length,
      retry_wait: jobs.filter((j) => j.status === 'retry_wait').length,
      published: jobs.filter((j) => j.status === 'published').length,
      failed: jobs.filter((j) => j.status === 'failed').length,
      cancelled: jobs.filter((j) => j.status === 'cancelled').length,
      manual_required: jobs.filter((j) => j.status === 'manual_required').length,
    };

    res.json({
      ok: true,
      storageMode,
      workerRunning,
      workerPollMs: WORKER_POLL_MS,
      lastTickAt,
      serverTime: new Date().toISOString(),
      counts,
      providers: getAllPlatformCapabilities(),
    } satisfies PublishingQueueOverview & { ok: boolean });
  }));

  app.get('/api/publishing/variants', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const ownerId = await resolveOwnerForRead(req);
    const variants = ownerId ? listVariantsForOwner(ownerId) : [];
    res.json({ ok: true, variants });
  }));

  app.post('/api/publishing/variants', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const platform = String(body.platform || '').toLowerCase();
    if (!isSocialPlatform(platform)) {
      res.status(400).json({ ok: false, error: `Unsupported platform: ${platform}` });
      return;
    }
    const contentId = String(body.contentId || `cnt-${Date.now()}`).trim().slice(0, 128);
    const variant = createIndependentVariant({
      ownerId: auth.ownerId,
      contentId,
      campaignId: typeof body.campaignId === 'string' ? body.campaignId : undefined,
      platform,
      format: typeof body.format === 'string' ? body.format : undefined,
      accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
      mediaAssetIds: sanitizeStringArray(body.mediaAssetIds, 20),
      mediaUrls: sanitizeStringArray(body.mediaUrls, 20),
      title: typeof body.title === 'string' ? body.title : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      tags: sanitizeStringArray(body.tags, 40),
      hashtags: sanitizeStringArray(body.hashtags, 40),
      thumbnailAssetId: typeof body.thumbnailAssetId === 'string' ? body.thumbnailAssetId : undefined,
      thumbnailUrl: typeof body.thumbnailUrl === 'string' ? body.thumbnailUrl : undefined,
      subtitleAssetId: typeof body.subtitleAssetId === 'string' ? body.subtitleAssetId : undefined,
      subtitleUrl: typeof body.subtitleUrl === 'string' ? body.subtitleUrl : undefined,
      settings: sanitizeSettings(body.settings),
      scheduledAt: typeof body.scheduledAt === 'string' ? body.scheduledAt : undefined,
      timezone: typeof body.timezone === 'string' ? body.timezone : 'UTC',
    });
    res.status(201).json({ ok: true, variant });
  }));

  app.post('/api/publishing/variants/bulk', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res, 'pub_bulk', 10);
    if (!auth) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const rawPlatforms = Array.isArray(body.platforms) ? body.platforms : [];
    const platforms = Array.from(
      new Set(rawPlatforms.map((p) => String(p).toLowerCase()).filter(isSocialPlatform))
    );
    if (platforms.length === 0) {
      res.status(400).json({ ok: false, error: 'Select at least one valid social platform.' });
      return;
    }
    const contentId = String(body.contentId || `cnt-${Date.now()}`).trim().slice(0, 128);
    const created: PublishingVariantRecord[] = [];
    for (const platform of platforms) {
      created.push(
        createIndependentVariant({
          ownerId: auth.ownerId,
          contentId,
          campaignId: typeof body.campaignId === 'string' ? body.campaignId : undefined,
          platform,
          format: typeof body.format === 'string' ? body.format : undefined,
          mediaAssetIds: sanitizeStringArray(body.mediaAssetIds, 20),
          mediaUrls: sanitizeStringArray(body.mediaUrls, 20),
          title: typeof body.title === 'string' ? body.title : undefined,
          caption: typeof body.caption === 'string' ? body.caption : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          tags: sanitizeStringArray(body.tags, 40),
          hashtags: sanitizeStringArray(body.hashtags, 40),
          thumbnailUrl: typeof body.thumbnailUrl === 'string' ? body.thumbnailUrl : undefined,
          subtitleUrl: typeof body.subtitleUrl === 'string' ? body.subtitleUrl : undefined,
          settings: sanitizeSettings(body.settings),
          scheduledAt: typeof body.scheduledAt === 'string' ? body.scheduledAt : undefined,
          timezone: typeof body.timezone === 'string' ? body.timezone : 'UTC',
        })
      );
    }
    res.status(201).json({ ok: true, variants: created });
  }));

  app.patch('/api/publishing/variants/:id', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const id = String(req.params.id || '');
    if (!SAFE_PUB_ID_RE.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid variant ID.' });
      return;
    }
    const updated = updateVariantIndependently(
      auth.ownerId,
      id,
      (req.body || {}) as Partial<PublishingVariantRecord>
    );
    if (!updated) {
      res.status(404).json({ ok: false, error: 'Variant not found.' });
      return;
    }
    res.json({ ok: true, variant: updated });
  }));

  app.delete('/api/publishing/variants/:id', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const id = String(req.params.id || '');
    if (!SAFE_PUB_ID_RE.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid variant ID.' });
      return;
    }
    for (const job of listActiveJobsForVariant(id)) {
      cancelPublishingJob(auth.ownerId, job.id, 'Variant deleted by user.');
    }
    const ok = deleteVariantRow(id, auth.ownerId);
    res.status(ok ? 200 : 404).json({ ok, ...(ok ? {} : { error: 'Variant not found.' }) });
  }));

  app.post('/api/publishing/variants/:id/approve', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const updated = approveVariant(auth.ownerId, String(req.params.id), auth.approvedBy);
    if (!updated) {
      res.status(404).json({ ok: false, error: 'Variant not found.' });
      return;
    }
    res.json({ ok: true, variant: updated });
  }));

  app.post('/api/publishing/variants/:id/reject', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const reason = typeof (req.body as Record<string, unknown>)?.reason === 'string'
      ? String((req.body as Record<string, unknown>).reason)
      : undefined;
    const updated = rejectVariant(auth.ownerId, String(req.params.id), reason);
    if (!updated) {
      res.status(404).json({ ok: false, error: 'Variant not found.' });
      return;
    }
    res.json({ ok: true, variant: updated });
  }));

  app.post('/api/publishing/variants/:id/schedule', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res, 'pub_schedule', 15);
    if (!auth) return;
    const id = String(req.params.id || '');
    if (!SAFE_PUB_ID_RE.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid variant ID.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const scheduledAt = typeof body.scheduledAt === 'string' ? body.scheduledAt : '';
    if (!scheduledAt || Number.isNaN(Date.parse(scheduledAt))) {
      res.status(400).json({ ok: false, error: 'A valid scheduledAt date/time is required.' });
      return;
    }
    const result = enqueuePublishingJob({
      ownerId: auth.ownerId,
      variantId: id,
      scheduledAt,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
      mode: body.mode === 'manual' ? 'manual' : 'api',
    });
    res.status(result.ok ? 200 : result.code ?? 400).json(result);
  }));

  app.post('/api/publishing/variants/:id/publish-now', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res, 'pub_dispatch', 10);
    if (!auth) return;
    const id = String(req.params.id || '');
    if (!SAFE_PUB_ID_RE.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid variant ID.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const enq = enqueuePublishingJob({
      ownerId: auth.ownerId,
      variantId: id,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
      mode: body.mode === 'manual' ? 'manual' : 'api',
    });
    if (!enq.ok || !enq.job) {
      res.status(enq.code ?? 400).json(enq);
      return;
    }
    // Dispatch immediately on the server if newly created (not a duplicate)
    const finalJob = enq.duplicatePrevented ? enq.job : await processJobById(enq.job.id);
    res.json({ ok: true, job: finalJob, duplicatePrevented: enq.duplicatePrevented });
  }));

  app.get('/api/publishing/jobs', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const ownerId = await resolveOwnerForRead(req);
    const jobs = ownerId ? listJobsForOwner(ownerId) : [];
    const campaigns = buildCampaignSummaries(jobs);
    res.json({ ok: true, jobs, campaigns });
  }));

  app.post('/api/publishing/jobs/:id/cancel', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const reason = typeof (req.body as Record<string, unknown>)?.reason === 'string'
      ? String((req.body as Record<string, unknown>).reason)
      : undefined;
    const job = cancelPublishingJob(auth.ownerId, String(req.params.id), reason);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Job not found.' });
      return;
    }
    res.json({ ok: true, job });
  }));

  app.post('/api/publishing/jobs/:id/reschedule', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const scheduledAt = typeof body.scheduledAt === 'string' ? body.scheduledAt : '';
    const job = reschedulePublishingJob(
      auth.ownerId,
      String(req.params.id),
      scheduledAt,
      typeof body.timezone === 'string' ? body.timezone : undefined
    );
    if (!job) {
      res.status(400).json({ ok: false, error: 'Could not reschedule job. Ensure it exists, is not published, and date is valid.' });
      return;
    }
    res.json({ ok: true, job });
  }));

  app.post('/api/publishing/jobs/:id/retry', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const requeued = retryPublishingJobManually(auth.ownerId, String(req.params.id));
    if (!requeued) {
      res.status(400).json({ ok: false, error: 'Could not retry job. Ensure it exists, is not published, and its variant is approved.' });
      return;
    }
    const processed = await processJobById(requeued.id);
    res.json({ ok: true, job: processed });
  }));

  app.post('/api/publishing/jobs/:id/verify', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const existing = getJobById(String(req.params.id));
    if (!existing || existing.ownerId !== auth.ownerId) {
      res.status(404).json({ ok: false, error: 'Job not found.' });
      return;
    }
    if (existing.status !== 'verifying' && !existing.externalPostId && !existing.creationContainerId) {
      res.status(400).json({ ok: false, error: 'Job has no upstream post/container ID to verify.' });
      return;
    }
    const updated = await processJobById(existing.id);
    res.json({ ok: true, job: updated });
  }));

  app.post('/api/publishing/jobs/:id/mark-manual-done', asyncRoute(async (req, res) => {
    await initPublishingStorage();
    const auth = await resolveOrCreateOwnerForMutation(req, res);
    if (!auth) return;
    const job = getJobById(String(req.params.id));
    if (!job || job.ownerId !== auth.ownerId) {
      res.status(404).json({ ok: false, error: 'Job not found.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const rawUrl = typeof body.externalPostUrl === 'string' ? body.externalPostUrl.trim() : '';
    let safeUrl: string | undefined;
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'https:') safeUrl = parsed.toString();
      } catch {
        safeUrl = undefined;
      }
    }
    const nowIso = new Date().toISOString();
    const done: PublishingEngineJob = {
      ...job,
      status: 'published',
      externalPostUrl: safeUrl,
      verifiedAt: nowIso,
      verificationMethod: 'manual_user_confirmed',
      completedAt: nowIso,
      nextRunAt: undefined,
      attemptLogs: appendLog(job, {
        attempt: job.retryCount,
        at: nowIso,
        stage: 'manual_fallback',
        outcome: 'ok',
        message: 'User confirmed manual publication.',
      }),
      updatedAt: nowIso,
    };
    saveJobRecord(done);
    const row = getVariantRow(job.variantId);
    if (row && row.ownerId === auth.ownerId) {
      saveVariantRecord(auth.ownerId, {
        ...row.record,
        status: 'published',
        externalPostUrl: safeUrl,
        updatedAt: nowIso,
      });
    }
    res.json({ ok: true, job: done });
  }));
}
