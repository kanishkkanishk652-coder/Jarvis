import { execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Express, Request, Response } from 'express';
import { isAccountScopedOwner, setRequestByokOwner } from './server-byok.ts';
import { isExplicitLocalDevMode, resolveStudioOwner } from './server-studio-engine.ts';
import {
  CAPABILITY_PROFILE_VERSION,
  evaluateMediaCompatibility,
  PLATFORM_CAPABILITY_PROFILES,
  type FfprobeVideoReport,
  type PlatformCompatibilityReport,
} from './src/lib/platformCapabilities.ts';
import type { SocialPlatform } from './src/types/jarvis';

const execFileAsync = promisify(execFile);

const JOBS_ROOT = path.resolve(os.tmpdir(), 'jarvis-media-jobs');
const MAX_UPLOAD_BYTES = 260 * 1024 * 1024; // 260 MB streaming hard cap
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024; // 2 MB
const JOB_TTL_MS = 60 * 60 * 1000; // 60 minutes
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

const ALLOWED_PLATFORMS: readonly SocialPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
];

const ALLOWED_SOURCE_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']);

export interface MediaBinariesStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  error?: string;
}

export interface MediaProcessingOptions {
  videoCodec?: 'h264' | 'hevc' | 'copy';
  audioMode?: 'aac_128' | 'aac_192' | 'mp3_192' | 'opus_128' | 'copy' | 'remove';
  targetResolution?:
    | 'original'
    | '1080p_fit'
    | '720p_fit'
    | '1920x1080'
    | '1080x1920'
    | '1080x1080'
    | '1080x1350'
    | '1280x720'
    | '720x1280';
  aspectMode?: 'keep' | 'pad' | 'crop';
  fps?: 'original' | 24 | 25 | 30 | 50 | 60;
  videoBitrateKbps?: number | null;
  extractThumbnail?: boolean;
  thumbnailTimestampSec?: number;
  subtitleFormat?: 'srt' | 'vtt';
  subtitleText?: string;
  targetPlatforms?: SocialPlatform[];
}

export interface MediaJobRecord {
  jobId: string;
  ownerId: string;
  dirPath: string;
  sourcePath: string;
  sourceFileName: string;
  sourceSizeBytes: number;
  sourceSha256: string;
  createdAtMs: number;
  outputs: Map<
    string,
    {
      outputId: string;
      filePath: string;
      fileName: string;
      mimeType: string;
      kind: 'video' | 'thumbnail';
      sizeBytes: number;
    }
  >;
}

const activeJobs = new Map<string, MediaJobRecord>();
const activeFfmpegProcesses = new Map<
  string,
  { ownerId: string; sourceFileName: string; child: ChildProcess; cancelled: boolean; startedAtMs: number }
>();

export function listActiveMediaJobs(ownerId: string): Array<{ jobId: string; sourceFileName: string }> {
  const out: Array<{ jobId: string; sourceFileName: string }> = [];
  for (const [jobId, entry] of activeFfmpegProcesses.entries()) {
    if (entry.ownerId === ownerId && !entry.cancelled) {
      out.push({ jobId, sourceFileName: entry.sourceFileName });
    }
  }
  return out;
}

export function cancelActiveMediaJob(
  ownerId: string,
  jobId: string,
  reason = 'Cancelled by user.'
): { ok: boolean; message: string } {
  const entry = activeFfmpegProcesses.get(jobId);
  if (!entry || entry.ownerId !== ownerId) {
    return { ok: false, message: 'No active media processing job found for this account.' };
  }
  if (entry.cancelled) {
    return { ok: true, message: `Media job "${jobId}" is already cancelling.` };
  }
  entry.cancelled = true;
  try {
    entry.child.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      try {
        if (entry.child.exitCode === null) entry.child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, 3000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    return { ok: true, message: `Terminated FFmpeg processing for "${entry.sourceFileName}" (${reason}).` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Failed to terminate FFmpeg process.',
    };
  }
}

function ensureJobsRoot() {
  if (!fs.existsSync(JOBS_ROOT)) {
    fs.mkdirSync(JOBS_ROOT, { recursive: true, mode: 0o700 });
  }
}

function assertSafePath(candidate: string, baseDir: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidate);
  if (!resolvedCandidate.startsWith(resolvedBase + path.sep)) {
    throw new Error('Unsafe file path rejected.');
  }
  return resolvedCandidate;
}

function sanitizeBaseName(raw: string): string {
  const base = String(raw || 'video')
    .replace(/^.*[/\\]/, '')
    .replace(/\.\./g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (base || 'video.mp4').slice(0, 120);
}

function makeJobId(prefix = 'job'): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function cleanupExpiredJobs() {
  const now = Date.now();
  for (const [id, job] of activeJobs.entries()) {
    if (now - job.createdAtMs > JOB_TTL_MS) {
      activeJobs.delete(id);
      try {
        fs.rmSync(job.dirPath, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

let cachedBinaries: { value: MediaBinariesStatus; expiresAt: number } | null = null;
let inFlightBinaries: Promise<MediaBinariesStatus> | null = null;
let binaryCacheHits = 0;
let binaryCacheMisses = 0;

interface ProbeCacheEntry {
  report: FfprobeVideoReport;
  expiresAt: number;
}
const probeReportCache = new Map<string, ProbeCacheEntry>();
const MAX_PROBE_CACHE_ENTRIES = 100;
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
let probeCacheHits = 0;
let probeCacheMisses = 0;

export function getMediaCacheStats(): {
  binaryCacheHits: number;
  binaryCacheMisses: number;
  probeCacheHits: number;
  probeCacheMisses: number;
  probeCacheEntries: number;
} {
  return {
    binaryCacheHits,
    binaryCacheMisses,
    probeCacheHits,
    probeCacheMisses,
    probeCacheEntries: probeReportCache.size,
  };
}

export async function checkMediaBinaries(forceRefresh = false): Promise<MediaBinariesStatus> {
  const now = Date.now();
  if (!forceRefresh && cachedBinaries && now < cachedBinaries.expiresAt) {
    binaryCacheHits += 1;
    return cachedBinaries.value;
  }
  if (!forceRefresh && inFlightBinaries) {
    binaryCacheHits += 1;
    return inFlightBinaries;
  }
  binaryCacheMisses += 1;
  inFlightBinaries = (async () => {
    let ffmpegAvailable = false;
    let ffprobeAvailable = false;
    let ffmpegVersion: string | null = null;
    let ffprobeVersion: string | null = null;
    const errors: string[] = [];

    const [ffmpegRes, ffprobeRes] = await Promise.allSettled([
      execFileAsync('ffmpeg', ['-version'], { timeout: 5000, shell: false }),
      execFileAsync('ffprobe', ['-version'], { timeout: 5000, shell: false }),
    ]);

    if (ffmpegRes.status === 'fulfilled') {
      ffmpegAvailable = true;
      ffmpegVersion = (ffmpegRes.value.stdout.split('\n')[0] || '').trim().slice(0, 120) || 'installed';
    } else {
      const err = ffmpegRes.reason;
      errors.push(`FFmpeg unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (ffprobeRes.status === 'fulfilled') {
      ffprobeAvailable = true;
      ffprobeVersion = (ffprobeRes.value.stdout.split('\n')[0] || '').trim().slice(0, 120) || 'installed';
    } else {
      const err = ffprobeRes.reason;
      errors.push(`FFprobe unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }

    const result: MediaBinariesStatus = {
      ffmpegAvailable,
      ffprobeAvailable,
      ffmpegVersion,
      ffprobeVersion,
      error: errors.length > 0 ? errors.join(' | ') : undefined,
    };
    const ttlMs = ffmpegAvailable && ffprobeAvailable ? 5 * 60 * 1000 : 15 * 1000;
    cachedBinaries = { value: result, expiresAt: Date.now() + ttlMs };
    return result;
  })();

  try {
    return await inFlightBinaries;
  } finally {
    inFlightBinaries = null;
  }
}

function parseFraction(raw?: string | null): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(3));
    }
    return null;
  }
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Number(val.toFixed(3)) : null;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function computeAspectLabel(w: number, h: number): string {
  const ratio = w / h;
  if (Math.abs(ratio - 16 / 9) < 0.04) return '16:9';
  if (Math.abs(ratio - 9 / 16) < 0.04) return '9:16';
  if (Math.abs(ratio - 1) < 0.04) return '1:1';
  if (Math.abs(ratio - 4 / 5) < 0.04) return '4:5';
  if (Math.abs(ratio - 4 / 3) < 0.04) return '4:3';
  const d = gcd(w, h);
  const rw = Math.round(w / d);
  const rh = Math.round(h / d);
  if (rw <= 32 && rh <= 32) return `${rw}:${rh}`;
  return `${ratio.toFixed(2)}:1`;
}

function extractRotation(stream: Record<string, unknown>): number {
  const tags = stream.tags as Record<string, unknown> | undefined;
  if (tags && tags.rotate !== undefined) {
    const r = Number(tags.rotate);
    if (Number.isFinite(r)) return ((Math.round(r) % 360) + 360) % 360;
  }
  const sideData = stream.side_data_list;
  if (Array.isArray(sideData)) {
    for (const item of sideData) {
      if (item && typeof item === 'object' && 'rotation' in item) {
        const r = Number((item as { rotation?: unknown }).rotation);
        if (Number.isFinite(r)) return ((Math.round(r) % 360) + 360) % 360;
      }
    }
  }
  return 0;
}

export async function inspectMediaFile(
  filePath: string,
  displayFileName?: string
): Promise<FfprobeVideoReport> {
  const stat = fs.statSync(filePath);
  const resolvedPath = path.resolve(filePath);
  const cacheKey = `${resolvedPath}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
  const cached = probeReportCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    probeCacheHits += 1;
    // Refresh LRU position
    probeReportCache.delete(cacheKey);
    probeReportCache.set(cacheKey, cached);
    return displayFileName && cached.report.fileName !== displayFileName
      ? { ...cached.report, fileName: displayFileName }
      : cached.report;
  }
  probeCacheMisses += 1;
  const errors: string[] = [];
  const warnings: string[] = [];

  let probeStdout = '';
  let probeStderr = '';
  try {
    const result = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      {
        timeout: 20000,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
      }
    );
    probeStdout = result.stdout;
    probeStderr = result.stderr || '';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      fileName: displayFileName || path.basename(filePath),
      fileSizeBytes: stat.size,
      container: 'unknown',
      videoCodec: null,
      audioCodec: null,
      width: null,
      height: null,
      displayWidth: null,
      displayHeight: null,
      aspectRatioLabel: null,
      aspectRatioNumeric: null,
      frameRate: null,
      durationSec: null,
      videoBitrateKbps: null,
      audioBitrateKbps: null,
      overallBitrateKbps: null,
      audioSampleRateHz: null,
      audioChannels: null,
      rotationDeg: 0,
      hasVideoStream: false,
      hasAudioStream: false,
      hasSubtitleStream: false,
      subtitleCount: 0,
      subtitleCodecs: [],
      faststartHint: 'unknown',
      integrity: {
        ok: false,
        checkedWith: 'ffprobe',
        errors: [`FFprobe failed to inspect file: ${msg.slice(0, 300)}`],
        warnings: [],
      },
      inspectedAt: new Date().toISOString(),
    };
  }

  let parsed: {
    format?: Record<string, unknown>;
    streams?: Array<Record<string, unknown>>;
  };
  try {
    parsed = JSON.parse(probeStdout);
  } catch {
    throw new Error('FFprobe returned unreadable JSON metadata.');
  }

  const format = parsed.format ?? {};
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

  const width = videoStream && Number.isFinite(Number(videoStream.width)) ? Number(videoStream.width) : null;
  const height = videoStream && Number.isFinite(Number(videoStream.height)) ? Number(videoStream.height) : null;
  const rotationDeg = videoStream ? extractRotation(videoStream) : 0;
  const rotated90 = rotationDeg === 90 || rotationDeg === 270;
  const displayWidth = width !== null && height !== null ? (rotated90 ? height : width) : width;
  const displayHeight = width !== null && height !== null ? (rotated90 ? width : height) : height;

  const durationRaw = format.duration ?? videoStream?.duration ?? audioStream?.duration;
  const durationSec =
    durationRaw !== undefined && Number.isFinite(Number(durationRaw)) && Number(durationRaw) >= 0
      ? Number(Number(durationRaw).toFixed(3))
      : null;

  const overallBitrateKbps =
    format.bit_rate !== undefined && Number.isFinite(Number(format.bit_rate))
      ? Math.round(Number(format.bit_rate) / 1000)
      : null;
  const videoBitrateKbps =
    videoStream?.bit_rate !== undefined && Number.isFinite(Number(videoStream.bit_rate))
      ? Math.round(Number(videoStream.bit_rate) / 1000)
      : null;
  const audioBitrateKbps =
    audioStream?.bit_rate !== undefined && Number.isFinite(Number(audioStream.bit_rate))
      ? Math.round(Number(audioStream.bit_rate) / 1000)
      : null;

  const frameRateRaw =
    typeof videoStream?.avg_frame_rate === 'string' && videoStream.avg_frame_rate !== '0/0'
      ? videoStream.avg_frame_rate
      : typeof videoStream?.r_frame_rate === 'string'
        ? videoStream.r_frame_rate
        : null;
  const frameRate = parseFraction(frameRateRaw);

  const audioSampleRateHz =
    audioStream?.sample_rate !== undefined && Number.isFinite(Number(audioStream.sample_rate))
      ? Number(audioStream.sample_rate)
      : null;
  const audioChannels =
    audioStream?.channels !== undefined && Number.isFinite(Number(audioStream.channels))
      ? Number(audioStream.channels)
      : null;

  if (probeStderr.trim()) {
    warnings.push(probeStderr.trim().slice(0, 220));
  }
  if (!videoStream) {
    errors.push('No video stream found in file.');
  }
  if (durationSec === null || durationSec === 0) {
    warnings.push('Container did not report a positive duration.');
  }

  // Quick real packet-level integrity check on first few video packets
  if (videoStream) {
    try {
      const { stderr: pktErr } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-read_intervals',
          '%+#15',
          '-show_entries',
          'packet=pts_time,size',
          '-of',
          'csv=p=0',
          filePath,
        ],
        {
          timeout: 12000,
          maxBuffer: 2 * 1024 * 1024,
          shell: false,
        }
      );
      if (pktErr && pktErr.trim()) {
        errors.push(pktErr.trim().slice(0, 240));
      }
    } catch (err) {
      errors.push(
        `Stream packet check failed: ${err instanceof Error ? err.message.slice(0, 180) : String(err)}`
      );
    }
  }

  // Best-effort MP4 moov-at-front inspection (reads first 256 KB only)
  let faststartHint: 'likely' | 'unknown' = 'unknown';
  const formatName = String(format.format_name || 'unknown');
  if (formatName.includes('mp4') || formatName.includes('mov')) {
    try {
      const fd = fs.openSync(filePath, 'r');
      const headLen = Math.min(stat.size, 262144);
      const buf = Buffer.alloc(headLen);
      fs.readSync(fd, buf, 0, headLen, 0);
      fs.closeSync(fd);
      const moovIdx = buf.indexOf(Buffer.from('moov'));
      const mdatIdx = buf.indexOf(Buffer.from('mdat'));
      if (moovIdx !== -1 && (mdatIdx === -1 || moovIdx < mdatIdx)) {
        faststartHint = 'likely';
      }
    } catch {
      faststartHint = 'unknown';
    }
  }

  const report: FfprobeVideoReport = {
    fileName: displayFileName || path.basename(filePath),
    fileSizeBytes: stat.size,
    container: formatName,
    containerLongName: typeof format.format_long_name === 'string' ? format.format_long_name : undefined,
    videoCodec: typeof videoStream?.codec_name === 'string' ? videoStream.codec_name : null,
    videoProfile: typeof videoStream?.profile === 'string' ? videoStream.profile : null,
    pixFmt: typeof videoStream?.pix_fmt === 'string' ? videoStream.pix_fmt : null,
    fieldOrder: typeof videoStream?.field_order === 'string' ? videoStream.field_order : null,
    audioCodec: typeof audioStream?.codec_name === 'string' ? audioStream.codec_name : null,
    width,
    height,
    displayWidth,
    displayHeight,
    aspectRatioLabel:
      displayWidth && displayHeight ? computeAspectLabel(displayWidth, displayHeight) : null,
    aspectRatioNumeric:
      displayWidth && displayHeight ? Number((displayWidth / displayHeight).toFixed(4)) : null,
    frameRate,
    frameRateRaw,
    durationSec,
    videoBitrateKbps: videoBitrateKbps ?? overallBitrateKbps,
    audioBitrateKbps,
    overallBitrateKbps,
    audioSampleRateHz,
    audioChannels,
    audioChannelLayout:
      typeof audioStream?.channel_layout === 'string' ? audioStream.channel_layout : null,
    rotationDeg,
    hasVideoStream: Boolean(videoStream),
    hasAudioStream: Boolean(audioStream),
    hasSubtitleStream: subtitleStreams.length > 0,
    subtitleCount: subtitleStreams.length,
    subtitleCodecs: subtitleStreams
      .map((s) => (typeof s.codec_name === 'string' ? s.codec_name : 'unknown'))
      .slice(0, 10),
    faststartHint,
    integrity: {
      ok: errors.length === 0,
      checkedWith: 'ffprobe',
      errors,
      warnings,
    },
    inspectedAt: new Date().toISOString(),
  };

  if (report.integrity.ok) {
    probeReportCache.set(cacheKey, { report, expiresAt: Date.now() + PROBE_CACHE_TTL_MS });
    if (probeReportCache.size > MAX_PROBE_CACHE_ENTRIES) {
      const oldestKey = probeReportCache.keys().next().value;
      if (oldestKey) probeReportCache.delete(oldestKey);
    }
  }
  return report;
}

function resolveTargetDims(
  resolution: MediaProcessingOptions['targetResolution'],
  sourceW: number,
  sourceH: number
): { width: number; height: number } | null {
  switch (resolution) {
    case '1920x1080':
      return { width: 1920, height: 1080 };
    case '1080x1920':
      return { width: 1080, height: 1920 };
    case '1080x1080':
      return { width: 1080, height: 1080 };
    case '1080x1350':
      return { width: 1080, height: 1350 };
    case '1280x720':
      return { width: 1280, height: 720 };
    case '720x1280':
      return { width: 720, height: 1280 };
    case '1080p_fit': {
      const maxEdge = 1920;
      const scale = Math.min(1, maxEdge / Math.max(sourceW, sourceH));
      return {
        width: Math.max(2, Math.round((sourceW * scale) / 2) * 2),
        height: Math.max(2, Math.round((sourceH * scale) / 2) * 2),
      };
    }
    case '720p_fit': {
      const maxEdge = 1280;
      const scale = Math.min(1, maxEdge / Math.max(sourceW, sourceH));
      return {
        width: Math.max(2, Math.round((sourceW * scale) / 2) * 2),
        height: Math.max(2, Math.round((sourceH * scale) / 2) * 2),
      };
    }
    case 'original':
    default:
      return null;
  }
}

export function computeCropBox(
  sourceW: number,
  sourceH: number,
  targetW: number,
  targetH: number
): { xPct: number; yPct: number; widthPct: number; heightPct: number; croppedPercent: number } {
  const srcRatio = sourceW / sourceH;
  const dstRatio = targetW / targetH;
  if (Math.abs(srcRatio - dstRatio) < 0.01) {
    return { xPct: 0, yPct: 0, widthPct: 100, heightPct: 100, croppedPercent: 0 };
  }
  if (srcRatio > dstRatio) {
    // Source is wider -> crop left/right
    const keepW = (dstRatio / srcRatio) * 100;
    const xPct = (100 - keepW) / 2;
    return {
      xPct: Number(xPct.toFixed(1)),
      yPct: 0,
      widthPct: Number(keepW.toFixed(1)),
      heightPct: 100,
      croppedPercent: Number((100 - keepW).toFixed(1)),
    };
  }
  // Source is taller -> crop top/bottom
  const keepH = (srcRatio / dstRatio) * 100;
  const yPct = (100 - keepH) / 2;
  return {
    xPct: 0,
    yPct: Number(yPct.toFixed(1)),
    widthPct: 100,
    heightPct: Number(keepH.toFixed(1)),
    croppedPercent: Number((100 - keepH).toFixed(1)),
  };
}

export async function generatePreviewFrame(
  filePath: string,
  outJpgPath: string,
  timestampSec = 0.5
): Promise<{ ok: boolean; mimeType: string; sizeBytes: number; base64?: string }> {
  const safeTs = Math.max(0, Math.min(86400, Number.isFinite(timestampSec) ? timestampSec : 0.5));
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss',
      safeTs.toFixed(2),
      '-i',
      filePath,
      '-vframes',
      '1',
      '-vf',
      'scale=min(640\\,iw):-2',
      '-q:v',
      '3',
      outJpgPath,
    ],
    { timeout: 15000, shell: false }
  );

  // If timestamp was beyond end of short video, retry at 0s
  if (!fs.existsSync(outJpgPath) || fs.statSync(outJpgPath).size === 0) {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        filePath,
        '-vframes',
        '1',
        '-vf',
        'scale=min(640\\,iw):-2',
        '-q:v',
        '3',
        outJpgPath,
      ],
      { timeout: 15000, shell: false }
    );
  }

  const stat = fs.statSync(outJpgPath);
  if (stat.size <= 0) {
    throw new Error('FFmpeg failed to extract a valid preview frame.');
  }
  const buf = fs.readFileSync(outJpgPath);
  return {
    ok: true,
    mimeType: 'image/jpeg',
    sizeBytes: stat.size,
    base64: buf.toString('base64'),
  };
}

export async function processVideoWithFfmpeg(params: {
  job: MediaJobRecord;
  sourceInspection: FfprobeVideoReport;
  options: MediaProcessingOptions;
  confirmCrop: boolean;
}): Promise<{
  outputId: string;
  outputFileName: string;
  outputPath: string;
  mimeType: string;
  verifiedInspection: FfprobeVideoReport;
  sourceChecksumBefore: string;
  sourceChecksumAfter: string;
  sourcePreserved: boolean;
  thumbnailOutput?: {
    outputId: string;
    fileName: string;
    filePath: string;
    sizeBytes: number;
  };
  compatibilityAfter: PlatformCompatibilityReport[];
  commandSummary: string;
}> {
  const { job, sourceInspection, options, confirmCrop } = params;

  const bins = await checkMediaBinaries();
  if (!bins.ffmpegAvailable || !bins.ffprobeAvailable) {
    throw new Error(
      bins.error || 'FFmpeg and FFprobe are required on the server to process video files.'
    );
  }

  const sourceChecksumBefore = await computeFileSha256(job.sourcePath);
  const srcW = sourceInspection.displayWidth ?? sourceInspection.width ?? 1280;
  const srcH = sourceInspection.displayHeight ?? sourceInspection.height ?? 720;

  const targetDims = resolveTargetDims(options.targetResolution ?? 'original', srcW, srcH);
  const aspectMode = options.aspectMode ?? 'keep';

  if (aspectMode === 'crop' && targetDims) {
    const box = computeCropBox(srcW, srcH, targetDims.width, targetDims.height);
    if (box.croppedPercent > 0 && !confirmCrop) {
      throw new Error(
        `Cropping would remove ${box.croppedPercent}% of the frame. Preview the crop region and confirm cropping before processing.`
      );
    }
  }

  // Build strictly allowlisted FFmpeg argv array (NEVER shell: true)
  const outputId = makeJobId('out');
  const stem = path
    .basename(job.sourceFileName, path.extname(job.sourceFileName))
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 60) || 'video';
  const outputFileName = `${stem}-converted-${outputId.slice(-6)}.mp4`;
  const outputPath = assertSafePath(path.join(job.dirPath, outputFileName), job.dirPath);

  const args: string[] = ['-y', '-i', job.sourcePath];

  // Optional subtitle file input (strictly confined to job dir)
  let subtitleTempPath: string | null = null;
  if (options.subtitleText && options.subtitleText.trim()) {
    if (Buffer.byteLength(options.subtitleText, 'utf8') > MAX_SUBTITLE_BYTES) {
      throw new Error('Subtitle text exceeds the 2 MB limit.');
    }
    const subExt = options.subtitleFormat === 'vtt' ? '.vtt' : '.srt';
    subtitleTempPath = assertSafePath(
      path.join(job.dirPath, `sub-${outputId}${subExt}`),
      job.dirPath
    );
    fs.writeFileSync(subtitleTempPath, options.subtitleText, 'utf8');
    args.push('-i', subtitleTempPath);
  }

  // Map primary video + optional audio + optional embedded subtitle
  args.push('-map', '0:v:0');
  if (sourceInspection.hasAudioStream && options.audioMode !== 'remove') {
    args.push('-map', '0:a:0?');
  }
  if (subtitleTempPath) {
    args.push('-map', '1:0');
  }

  // Video filter pipeline (NEVER stretches!)
  const vfParts: string[] = [];
  if (targetDims) {
    const { width: tw, height: th } = targetDims;
    if (aspectMode === 'crop') {
      vfParts.push(
        `scale=${tw}:${th}:force_original_aspect_ratio=increase`,
        `crop=${tw}:${th}`
      );
    } else if (aspectMode === 'pad') {
      vfParts.push(
        `scale=${tw}:${th}:force_original_aspect_ratio=decrease`,
        `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:black`
      );
    } else {
      // 'keep' fits cleanly inside bounds preserving exact aspect ratio (even dims)
      vfParts.push(`scale='min(${tw},iw)':'min(${th},ih)':force_original_aspect_ratio=decrease`);
      vfParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }
  } else if ((options.videoCodec ?? 'h264') !== 'copy') {
    vfParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }

  const requestedCodec = options.videoCodec ?? 'h264';
  const mustReencodeVideo =
    vfParts.length > 0 ||
    options.fps !== undefined && options.fps !== 'original' ||
    Boolean(options.videoBitrateKbps) ||
    requestedCodec !== 'copy';

  if (!mustReencodeVideo && requestedCodec === 'copy') {
    args.push('-c:v', 'copy');
  } else {
    const encoder = requestedCodec === 'hevc' ? 'libx265' : 'libx264';
    args.push('-c:v', encoder, '-pix_fmt', 'yuv420p', '-preset', 'veryfast');
    if (encoder === 'libx264') {
      args.push('-profile:v', 'main', '-level:v', '4.0');
    }
    if (vfParts.length > 0) {
      args.push('-vf', vfParts.join(','));
    }
    const allowedFps = new Set([24, 25, 30, 50, 60]);
    if (typeof options.fps === 'number' && allowedFps.has(options.fps)) {
      args.push('-r', String(options.fps));
    }
    if (
      typeof options.videoBitrateKbps === 'number' &&
      Number.isFinite(options.videoBitrateKbps)
    ) {
      const safeBr = Math.max(500, Math.min(50000, Math.round(options.videoBitrateKbps)));
      args.push(
        '-b:v',
        `${safeBr}k`,
        '-maxrate',
        `${Math.round(safeBr * 1.5)}k`,
        '-bufsize',
        `${safeBr * 2}k`
      );
    } else {
      args.push('-crf', encoder === 'libx265' ? '26' : '22');
    }
  }

  // Audio conversion
  const audioMode = options.audioMode ?? 'aac_128';
  if (!sourceInspection.hasAudioStream || audioMode === 'remove') {
    args.push('-an');
  } else if (audioMode === 'copy') {
    args.push('-c:a', 'copy');
  } else if (audioMode === 'mp3_192') {
    args.push('-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else if (audioMode === 'opus_128') {
    args.push('-c:a', 'libopus', '-b:a', '128k', '-ar', '48000', '-ac', '2');
  } else {
    const aBr = audioMode === 'aac_192' ? '192k' : '128k';
    args.push('-c:a', 'aac', '-b:a', aBr, '-ar', '48000', '-ac', '2');
  }

  if (subtitleTempPath) {
    args.push('-c:s', 'mov_text');
  }

  args.push('-movflags', '+faststart', outputPath);

  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      'ffmpeg',
      args,
      {
        timeout: 180000,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
      },
      (err) => {
        const entry = activeFfmpegProcesses.get(job.jobId);
        activeFfmpegProcesses.delete(job.jobId);
        if (entry?.cancelled) {
          reject(new Error('Media processing cancelled by user.'));
          return;
        }
        if (err) {
          reject(err);
          return;
        }
        resolve();
      }
    );
    activeFfmpegProcesses.set(job.jobId, {
      ownerId: job.ownerId,
      sourceFileName: job.sourceFileName,
      child,
      cancelled: false,
      startedAtMs: Date.now(),
    });
  });

  // Verify output actually exists, is non-empty, AND passes FFprobe inspection!
  if (!fs.existsSync(outputPath)) {
    throw new Error('FFmpeg exited without creating an output file.');
  }
  const outStat = fs.statSync(outputPath);
  if (outStat.size <= 0) {
    throw new Error('FFmpeg produced an empty output file.');
  }

  const verifiedInspection = await inspectMediaFile(outputPath, outputFileName);
  if (!verifiedInspection.integrity.ok || !verifiedInspection.hasVideoStream) {
    throw new Error(
      `Generated output failed FFprobe verification: ${
        verifiedInspection.integrity.errors.join('; ') || 'missing video stream'
      }`
    );
  }

  // Optional thumbnail extraction
  let thumbnailOutput:
    | { outputId: string; fileName: string; filePath: string; sizeBytes: number }
    | undefined;
  if (options.extractThumbnail) {
    const thumbId = makeJobId('thumb');
    const thumbName = `${stem}-thumb-${thumbId.slice(-6)}.jpg`;
    const thumbPath = assertSafePath(path.join(job.dirPath, thumbName), job.dirPath);
    const ts =
      typeof options.thumbnailTimestampSec === 'number' &&
      Number.isFinite(options.thumbnailTimestampSec)
        ? Math.max(0, Math.min(verifiedInspection.durationSec ?? 60, options.thumbnailTimestampSec))
        : Math.min(1, (verifiedInspection.durationSec ?? 2) / 2);

    await execFileAsync(
      'ffmpeg',
      ['-y', '-ss', ts.toFixed(2), '-i', job.sourcePath, '-vframes', '1', '-q:v', '2', thumbPath],
      { timeout: 15000, shell: false }
    );
    if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
      const tStat = fs.statSync(thumbPath);
      job.outputs.set(thumbId, {
        outputId: thumbId,
        filePath: thumbPath,
        fileName: thumbName,
        mimeType: 'image/jpeg',
        kind: 'thumbnail',
        sizeBytes: tStat.size,
      });
      thumbnailOutput = {
        outputId: thumbId,
        fileName: thumbName,
        filePath: thumbPath,
        sizeBytes: tStat.size,
      };
    }
  }

  // Register verified video output
  job.outputs.set(outputId, {
    outputId,
    filePath: outputPath,
    fileName: outputFileName,
    mimeType: 'video/mp4',
    kind: 'video',
    sizeBytes: outStat.size,
  });

  // Verify original source file checksum is 100% unchanged!
  const sourceChecksumAfter = await computeFileSha256(job.sourcePath);
  if (sourceChecksumBefore !== sourceChecksumAfter) {
    throw new Error('Original source file integrity mismatch detected!');
  }

  // Remove temporary subtitle file after muxing
  if (subtitleTempPath) {
    try {
      fs.unlinkSync(subtitleTempPath);
    } catch {
      // ignore
    }
  }

  const targetPlatforms =
    Array.isArray(options.targetPlatforms) && options.targetPlatforms.length > 0
      ? options.targetPlatforms.filter((p): p is SocialPlatform =>
          ALLOWED_PLATFORMS.includes(p)
        )
      : [...ALLOWED_PLATFORMS];

  const compatibilityAfter = evaluateMediaCompatibility(verifiedInspection, targetPlatforms);

  return {
    outputId,
    outputFileName,
    outputPath,
    mimeType: 'video/mp4',
    verifiedInspection,
    sourceChecksumBefore,
    sourceChecksumAfter,
    sourcePreserved: true,
    thumbnailOutput,
    compatibilityAfter,
    commandSummary: `ffmpeg ${args.slice(0, -1).map((a) => (a === job.sourcePath ? '<source>' : a === subtitleTempPath ? '<subtitle>' : a)).join(' ')} <output>`,
  };
}

const MEDIA_OWNER_COOKIE = 'jarvis_media_sid';
const mediaRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkMediaRateLimit(key: string, maxPerMin = 60): boolean {
  const now = Date.now();
  if (mediaRateBuckets.size > 5000) mediaRateBuckets.clear();
  const bucket = mediaRateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    mediaRateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= maxPerMin) return false;
  bucket.count += 1;
  return true;
}

function isAllowedMediaOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') return true;
  try {
    const incoming = new URL(origin);
    const appUrlRaw = process.env.APP_URL?.trim();
    if (appUrlRaw) {
      const expected = new URL(appUrlRaw);
      if (incoming.origin === expected.origin) return true;
      const isLocal = (h: string) => h === 'localhost' || h === '127.0.0.1';
      if (isLocal(expected.hostname) && isLocal(incoming.hostname) && expected.port === incoming.port) {
        return true;
      }
      return false;
    }
    const host = String(req.headers.host || '').trim().toLowerCase();
    return Boolean(host) && incoming.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function parseMediaCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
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

async function requireMediaOwner(req: Request, res: Response): Promise<string | null> {
  const owner = await resolveStudioOwner(req, res, false);
  if (owner.authRejected) {
    res.status(401).json({ ok: false, error: 'Invalid or expired authorization token.' });
    return null;
  }
  if (!isAccountScopedOwner(owner.ownerId) && !isExplicitLocalDevMode()) {
    res.status(401).json({ ok: false, error: 'Verified account authentication required.' });
    return null;
  }
  const resolvedOwnerId = isAccountScopedOwner(owner.ownerId) ? owner.ownerId : 'local-dev-user';
  if (isAccountScopedOwner(resolvedOwnerId)) {
    setRequestByokOwner(req, resolvedOwnerId);
  }
  return resolvedOwnerId;
}

export function purgeMediaJobsForOwner(ownerId: string): {
  removedJobs: number;
  killedProcesses: number;
  failed: number;
} {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!cleanOwner) return { removedJobs: 0, killedProcesses: 0, failed: 0 };
  let killedProcesses = 0;
  let removedJobs = 0;
  let failed = 0;

  for (const [procId, entry] of Array.from(activeFfmpegProcesses.entries())) {
    if (entry.ownerId !== cleanOwner) continue;
    try {
      entry.cancelled = true;
      entry.child.kill('SIGKILL');
      activeFfmpegProcesses.delete(procId);
      killedProcesses += 1;
    } catch {
      failed += 1;
    }
  }

  for (const [jobId, job] of Array.from(activeJobs.entries())) {
    if (job.ownerId !== cleanOwner) continue;
    try {
      activeJobs.delete(jobId);
      if (job.dirPath && fs.existsSync(job.dirPath)) {
        const safeDir = assertSafePath(job.dirPath, JOBS_ROOT);
        fs.rmSync(safeDir, { recursive: true, force: true });
      }
      removedJobs += 1;
    } catch {
      failed += 1;
    }
  }

  return { removedJobs, killedProcesses, failed };
}

export function __createMediaJobForTest(job: MediaJobRecord): void {
  activeJobs.set(job.jobId, job);
}

export function __getMediaJobForTest(jobId: string): MediaJobRecord | undefined {
  return activeJobs.get(jobId);
}

function decodeHeaderFileName(raw: unknown, fallback = 'upload.mp4'): string | null {
  const text = String(raw || fallback);
  try {
    return sanitizeBaseName(decodeURIComponent(text));
  } catch {
    return null;
  }
}

function guardMediaRequest(req: Request, res: Response, requireOrigin = true): boolean {
  if (requireOrigin && !isAllowedMediaOrigin(req)) {
    res.status(403).json({ ok: false, error: 'Cross-origin media request forbidden.' });
    return false;
  }
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  if (!checkMediaRateLimit(ip)) {
    res.status(429).json({ ok: false, error: 'Too many media requests. Wait a moment and retry.' });
    return false;
  }
  return true;
}

export function registerMediaEngineRoutes(app: Express): void {
  ensureJobsRoot();
  const cleanupTimer = setInterval(cleanupExpiredJobs, 10 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  app.get('/api/media/capabilities', async (req: Request, res: Response) => {
    if (!guardMediaRequest(req, res, true)) return;
    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;
    try {
      const binaries = await checkMediaBinaries();
      res.json({
        ok: true,
        profileVersion: CAPABILITY_PROFILE_VERSION,
        binaries,
        profiles: PLATFORM_CAPABILITY_PROFILES,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to read media capabilities.',
      });
    }
  });

  app.post('/api/media/inspect', async (req: Request, res: Response) => {
    if (!guardMediaRequest(req, res, true)) return;
    cleanupExpiredJobs();

    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;

    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      res.status(413).json({
        ok: false,
        error: `File exceeds the ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB inspection limit.`,
      });
      return;
    }

    const safeName = decodeHeaderFileName(req.headers['x-file-name'], 'upload.mp4');
    if (!safeName) {
      res.status(400).json({ ok: false, error: 'Invalid URL encoding in X-File-Name header.' });
      return;
    }

    const ext = path.extname(safeName).toLowerCase() || '.mp4';
    if (!ALLOWED_SOURCE_EXTS.has(ext)) {
      res.status(400).json({
        ok: false,
        error: `Unsupported video container extension "${ext}".`,
      });
      return;
    }

    const binaries = await checkMediaBinaries().catch(() => ({
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      ffmpegVersion: null,
      ffprobeVersion: null,
      error: 'Unable to check FFprobe availability.',
    }));
    if (!binaries.ffprobeAvailable) {
      res.status(503).json({
        ok: false,
        error: binaries.error || 'FFprobe is not installed on the server.',
        binaries,
      });
      return;
    }

    const platformsHeader = String(req.headers['x-target-platforms'] || '').trim();
    const requestedPlatforms = platformsHeader
      ? platformsHeader
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((p): p is SocialPlatform => ALLOWED_PLATFORMS.includes(p as SocialPlatform))
      : [...ALLOWED_PLATFORMS];
    const targetPlatforms =
      requestedPlatforms.length > 0 ? requestedPlatforms : [...ALLOWED_PLATFORMS];

    ensureJobsRoot();
    const jobId = makeJobId('job');
    const dirPath = assertSafePath(path.join(JOBS_ROOT, jobId), JOBS_ROOT);
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const sourcePath = assertSafePath(path.join(dirPath, `source${ext}`), dirPath);

    let bytesReceived = 0;
    let payloadTooLarge = false;

    try {
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytesReceived += chunk.length;
          if (bytesReceived > MAX_UPLOAD_BYTES) {
            payloadTooLarge = true;
            cb(new Error(`File exceeds the ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB inspection limit.`));
            return;
          }
          cb(null, chunk);
        },
      });
      await pipeline(req, limiter, fs.createWriteStream(sourcePath, { mode: 0o600 }));

      if (bytesReceived <= 0) {
        throw new Error('Uploaded file is empty (0 bytes).');
      }

      try {
        fs.chmodSync(sourcePath, 0o444);
      } catch {
        // ignore chmod failure on filesystems that disallow it
      }

      const sourceSha256 = await computeFileSha256(sourcePath);
      const inspection = await inspectMediaFile(sourcePath, safeName);
      const reports = evaluateMediaCompatibility(inspection, targetPlatforms);

      const record: MediaJobRecord = {
        jobId,
        ownerId,
        dirPath,
        sourcePath,
        sourceFileName: safeName,
        sourceSizeBytes: bytesReceived,
        sourceSha256,
        createdAtMs: Date.now(),
        outputs: new Map(),
      };
      activeJobs.set(jobId, record);

      res.json({
        ok: true,
        jobId,
        sourceSha256,
        binaries,
        inspection,
        reports,
      });
    } catch (err) {
      try {
        fs.rmSync(dirPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
      if (!res.headersSent) {
        res.status(payloadTooLarge ? 413 : 400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Video inspection failed.',
        });
      }
    }
  });

  app.post('/api/media/crop-preview', async (req: Request, res: Response) => {
    if (!guardMediaRequest(req, res, true)) return;
    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;
    const jobId = String(req.body?.jobId || '');
    const targetResolution = String(req.body?.targetResolution || '1080x1920') as MediaProcessingOptions['targetResolution'];
    const timestampSec = Number(req.body?.timestampSec ?? 0.5);

    if (!SAFE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'Invalid job ID.' });
      return;
    }
    const job = activeJobs.get(jobId);
    if (!job || !fs.existsSync(job.sourcePath) || job.ownerId !== ownerId) {
      res.status(404).json({ ok: false, error: 'Media job expired or not found.' });
      return;
    }

    try {
      const bins = await checkMediaBinaries();
      if (!bins.ffmpegAvailable) {
        res.status(503).json({
          ok: false,
          error: bins.error || 'FFmpeg is unavailable on the server.',
        });
        return;
      }
      const inspection = await inspectMediaFile(job.sourcePath, job.sourceFileName);
      const srcW = inspection.displayWidth ?? inspection.width ?? 1280;
      const srcH = inspection.displayHeight ?? inspection.height ?? 720;
      const targetDims = resolveTargetDims(targetResolution, srcW, srcH);
      if (!targetDims) {
        res.status(400).json({ ok: false, error: 'Select a target resolution to preview cropping.' });
        return;
      }
      const previewPath = assertSafePath(
        path.join(job.dirPath, `crop-preview-${Date.now()}.jpg`),
        job.dirPath
      );
      const frame = await generatePreviewFrame(job.sourcePath, previewPath, timestampSec);
      const cropBox = computeCropBox(srcW, srcH, targetDims.width, targetDims.height);
      try {
        fs.unlinkSync(previewPath);
      } catch {
        // ignore
      }
      res.json({
        ok: true,
        sourceDims: { width: srcW, height: srcH },
        targetDims,
        cropBox,
        previewDataUrl: `data:${frame.mimeType};base64,${frame.base64}`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to generate crop preview.',
      });
    }
  });

  app.post('/api/media/process', async (req: Request, res: Response) => {
    if (!guardMediaRequest(req, res, true)) return;
    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;
    const jobId = String(req.body?.jobId || '');
    const confirmed = req.body?.confirmed === true;
    const confirmCrop = req.body?.confirmCrop === true;
    const options = (req.body?.options || {}) as MediaProcessingOptions;

    if (!SAFE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'Invalid job ID.' });
      return;
    }
    if (!confirmed) {
      res.status(400).json({
        ok: false,
        error: 'Explicit user confirmation is required before processing video.',
      });
      return;
    }

    const job = activeJobs.get(jobId);
    if (!job || !fs.existsSync(job.sourcePath) || job.ownerId !== ownerId) {
      res.status(404).json({ ok: false, error: 'Media job expired or not found.' });
      return;
    }

    try {
      const sourceInspection = await inspectMediaFile(job.sourcePath, job.sourceFileName);
      const result = await processVideoWithFfmpeg({
        job,
        sourceInspection,
        options,
        confirmCrop,
      });

      res.json({
        ok: true,
        jobId,
        outputId: result.outputId,
        outputFileName: result.outputFileName,
        mimeType: result.mimeType,
        downloadUrl: `/api/media/jobs/${encodeURIComponent(jobId)}/output/${encodeURIComponent(result.outputId)}`,
        thumbnail: result.thumbnailOutput
          ? {
              outputId: result.thumbnailOutput.outputId,
              fileName: result.thumbnailOutput.fileName,
              sizeBytes: result.thumbnailOutput.sizeBytes,
              downloadUrl: `/api/media/jobs/${encodeURIComponent(jobId)}/output/${encodeURIComponent(result.thumbnailOutput.outputId)}`,
            }
          : null,
        verifiedInspection: result.verifiedInspection,
        sourceChecksumBefore: result.sourceChecksumBefore,
        sourceChecksumAfter: result.sourceChecksumAfter,
        sourcePreserved: result.sourcePreserved,
        compatibilityAfter: result.compatibilityAfter,
        commandSummary: result.commandSummary,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'FFmpeg processing failed.',
      });
    }
  });

  app.get('/api/media/jobs/:jobId/output/:outputId', async (req: Request, res: Response) => {
    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;
    const jobId = String(req.params.jobId || '');
    const outputId = String(req.params.outputId || '');
    if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(outputId)) {
      res.status(400).json({ ok: false, error: 'Invalid identifier.' });
      return;
    }
    const job = activeJobs.get(jobId);
    const out = job?.outputs.get(outputId);
    if (!job || !out || !fs.existsSync(out.filePath) || job.ownerId !== ownerId) {
      res.status(404).json({ ok: false, error: 'Processed output not found or expired.' });
      return;
    }
    try {
      const safePath = assertSafePath(out.filePath, job.dirPath);
      res.setHeader('Content-Type', out.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeBaseName(out.fileName)}"`
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(safePath);
    } catch {
      res.status(403).json({ ok: false, error: 'Access denied.' });
    }
  });

  app.delete('/api/media/jobs/:jobId', async (req: Request, res: Response) => {
    if (!guardMediaRequest(req, res, true)) return;
    const ownerId = await requireMediaOwner(req, res);
    if (!ownerId) return;
    const jobId = String(req.params.jobId || '');
    if (!SAFE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'Invalid job ID.' });
      return;
    }
    const job = activeJobs.get(jobId);
    if (job && job.ownerId === ownerId) {
      activeJobs.delete(jobId);
      try {
        fs.rmSync(job.dirPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    res.json({ ok: true });
  });
}
