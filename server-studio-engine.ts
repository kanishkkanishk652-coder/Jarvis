import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Express, Request, Response } from 'express';
import { isAccountScopedOwner, setRequestByokOwner } from './server-byok.ts';
import { checkMediaBinaries, inspectMediaFile } from './server-media-engine.ts';
import {
  buildDeterministicSubtitles,
  estimateVideoCost,
  generateStoryboardImage,
  generateVoiceoverAudio,
  getVideoProvidersStatus,
  getVoiceProvidersStatus,
  pollVideoGeneration,
  saveBufferSafely,
  startVideoGeneration,
} from './server-studio-providers.ts';
import type {
  StudioAspectRatio,
  StudioAssemblyExport,
  StudioTransitionMode,
  VideoProductionMode,
  VideoProviderId,
  VoiceProviderId,
} from './src/types/studio.ts';

const execFileAsync = promisify(execFile);

const STUDIO_JOBS_ROOT = path.resolve(os.tmpdir(), 'jarvis-studio-jobs');
const STUDIO_JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_ASSET_BYTES = 260 * 1024 * 1024; // 260 MB
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{6,80}$/;

const ALLOWED_UPLOAD_EXTS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp3',
  '.wav',
  '.m4a',
  '.srt',
  '.vtt',
]);

const ASPECT_DIMS: Record<StudioAspectRatio, { width: number; height: number; label: string }> = {
  '9:16': { width: 1080, height: 1920, label: '1080x1920' },
  '16:9': { width: 1920, height: 1080, label: '1920x1080' },
  '1:1': { width: 1080, height: 1080, label: '1080x1080' },
};

interface StudioFileEntry {
  fileId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  readOnly: boolean;
  durationSec?: number | null;
  kind: 'video' | 'image' | 'audio' | 'subtitle' | 'thumbnail';
}

interface StudioJobRecord {
  jobId: string;
  ownerId: string;
  dirPath: string;
  createdAtMs: number;
  files: Map<string, StudioFileEntry>;
}

interface ActiveGenerationJob {
  genJobId: string;
  ownerId: string;
  studioJobId: string;
  sceneId: string;
  provider: VideoProviderId;
  model: string;
  generationId: string;
  operationName?: string;
  status: 'generating' | 'succeeded' | 'failed' | 'cancelled';
  outputFileId?: string;
  outputFileName?: string;
  outputUrl?: string;
  outputMimeType?: string;
  outputDurationSec?: number | null;
  error?: string;
  cancelledAtMs?: number;
  createdAtMs: number;
}

const studioJobs = new Map<string, StudioJobRecord>();
const generationJobs = new Map<string, ActiveGenerationJob>();

export function listActiveStudioGenerationJobs(ownerId: string): Array<{
  genJobId: string;
  sceneId: string;
  provider: string;
  status: string;
}> {
  const out: Array<{ genJobId: string; sceneId: string; provider: string; status: string }> = [];
  for (const rec of generationJobs.values()) {
    if (rec.ownerId === ownerId && rec.status === 'generating') {
      out.push({
        genJobId: rec.genJobId,
        sceneId: rec.sceneId,
        provider: rec.provider,
        status: rec.status,
      });
    }
  }
  return out;
}

export function cancelStudioGenerationJob(
  ownerId: string,
  genJobId: string,
  reason = 'Cancelled by user.'
): { ok: boolean; alreadyTerminal?: boolean; message: string } {
  const rec = generationJobs.get(genJobId);
  if (!rec || rec.ownerId !== ownerId) {
    return { ok: false, message: 'Studio generation job not found for this account.' };
  }
  if (rec.status === 'succeeded' || rec.status === 'failed' || rec.status === 'cancelled') {
    return {
      ok: true,
      alreadyTerminal: true,
      message: `Studio generation job "${genJobId}" already ended (${rec.status}).`,
    };
  }
  rec.status = 'cancelled';
  rec.cancelledAtMs = Date.now();
  rec.error = reason;
  return {
    ok: true,
    message: `Stopped tracking Studio generation job "${genJobId}". (Note: if already accepted by ${rec.provider}, the remote provider may finish billing.)`,
  };
}

function ensureStudioRoot() {
  if (!fs.existsSync(STUDIO_JOBS_ROOT)) {
    fs.mkdirSync(STUDIO_JOBS_ROOT, { recursive: true, mode: 0o700 });
  }
}

function assertSafePath(candidate: string, baseDir: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidate);
  if (!resolvedCandidate.startsWith(resolvedBase + path.sep)) {
    throw new Error('Unsafe path rejected.');
  }
  return resolvedCandidate;
}

function sanitizeFileName(raw: string): string {
  const cleaned = String(raw || 'asset')
    .replace(/^.*[/\\]/, '')
    .replace(/\.\./g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (cleaned || 'asset.bin').slice(0, 120);
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
}

async function computeSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function getOrCreateStudioJob(ownerId: string, requestedJobId?: string): StudioJobRecord | null {
  ensureStudioRoot();
  if (requestedJobId && SAFE_ID_RE.test(requestedJobId)) {
    const existing = studioJobs.get(requestedJobId);
    if (existing && fs.existsSync(existing.dirPath)) {
      if (existing.ownerId !== ownerId) return null;
      return existing;
    }
  }
  const jobId = requestedJobId && SAFE_ID_RE.test(requestedJobId) && !studioJobs.has(requestedJobId)
    ? requestedJobId
    : makeId('stj');
  const dirPath = assertSafePath(path.join(STUDIO_JOBS_ROOT, jobId), STUDIO_JOBS_ROOT);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const rec: StudioJobRecord = {
    jobId,
    ownerId,
    dirPath,
    createdAtMs: Date.now(),
    files: new Map(),
  };
  studioJobs.set(jobId, rec);
  return rec;
}

function cleanupExpiredStudioJobs() {
  const now = Date.now();
  for (const [id, job] of studioJobs.entries()) {
    if (now - job.createdAtMs > STUDIO_JOB_TTL_MS) {
      studioJobs.delete(id);
      try {
        fs.rmSync(job.dirPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
  for (const [id, g] of generationJobs.entries()) {
    if (now - g.createdAtMs > STUDIO_JOB_TTL_MS) {
      generationJobs.delete(id);
    }
  }
}

function findDrawtextFont(): string | null {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function probeAudioDuration(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 10000, shell: false }
    );
    const val = Number(stdout.trim());
    return Number.isFinite(val) && val > 0 ? Number(val.toFixed(3)) : null;
  } catch {
    return null;
  }
}

function inferMimeFromExt(ext: string): { mime: string; kind: StudioFileEntry['kind'] } {
  switch (ext.toLowerCase()) {
    case '.mp4':
    case '.m4v':
      return { mime: 'video/mp4', kind: 'video' };
    case '.mov':
      return { mime: 'video/quicktime', kind: 'video' };
    case '.webm':
      return { mime: 'video/webm', kind: 'video' };
    case '.png':
      return { mime: 'image/png', kind: 'image' };
    case '.jpg':
    case '.jpeg':
      return { mime: 'image/jpeg', kind: 'image' };
    case '.webp':
      return { mime: 'image/webp', kind: 'image' };
    case '.mp3':
      return { mime: 'audio/mpeg', kind: 'audio' };
    case '.wav':
      return { mime: 'audio/wav', kind: 'audio' };
    case '.m4a':
      return { mime: 'audio/mp4', kind: 'audio' };
    case '.srt':
      return { mime: 'application/x-subrip', kind: 'subtitle' };
    case '.vtt':
      return { mime: 'text/vtt', kind: 'subtitle' };
    default:
      return { mime: 'application/octet-stream', kind: 'video' };
  }
}

function registerStudioFile(
  job: StudioJobRecord,
  filePath: string,
  fileName: string,
  mimeType: string,
  kind: StudioFileEntry['kind'],
  sha256: string,
  readOnly: boolean,
  durationSec?: number | null
): StudioFileEntry {
  const stat = fs.statSync(filePath);
  const fileId = makeId('sf');
  const entry: StudioFileEntry = {
    fileId,
    filePath,
    fileName,
    mimeType,
    sizeBytes: stat.size,
    sha256,
    readOnly,
    durationSec,
    kind,
  };
  job.files.set(fileId, entry);
  return entry;
}

export interface AssemblySegmentInput {
  type: 'video' | 'image' | 'title_card';
  filePath?: string;
  titleText?: string;
  durationSec: number;
  onScreenText?: string;
}

export async function assembleStudioVideo(params: {
  job: StudioJobRecord;
  aspectRatio: StudioAspectRatio;
  segments: AssemblySegmentInput[];
  transitionMode?: StudioTransitionMode;
  voiceoverPath?: string | null;
  musicPath?: string | null;
  musicVolume?: number;
  logoPath?: string | null;
  subtitleText?: string | null;
  subtitleFormat?: 'srt' | 'vtt';
  burnSubtitles?: boolean;
  outputStem?: string;
}): Promise<StudioAssemblyExport> {
  const bins = await checkMediaBinaries();
  if (!bins.ffmpegAvailable || !bins.ffprobeAvailable) {
    throw new Error(bins.error || 'FFmpeg and FFprobe are required for video assembly.');
  }

  const {
    job,
    aspectRatio,
    segments,
    transitionMode = 'fade',
    voiceoverPath,
    musicPath,
    musicVolume = 0.16,
    logoPath,
    subtitleText,
    subtitleFormat = 'srt',
    burnSubtitles = false,
    outputStem = 'studio-export',
  } = params;

  if (!segments.length) {
    throw new Error('At least one scene segment is required to assemble a video.');
  }

  const dims = ASPECT_DIMS[aspectRatio] ?? ASPECT_DIMS['9:16'];
  const tw = dims.width;
  const th = dims.height;
  const safeStem = sanitizeFileName(outputStem).replace(/\.[^.]+$/, '').slice(0, 48) || 'studio-video';
  const workDir = assertSafePath(path.join(job.dirPath, `asm-${aspectRatio.replace(':', 'x')}-${Date.now()}`), job.dirPath);
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });

  // Track SHA-256 of every source file before touching FFmpeg
  const sourceHashes = new Map<string, string>();
  const recordSource = async (p?: string | null) => {
    if (!p || !fs.existsSync(p)) return;
    if (!sourceHashes.has(p)) {
      sourceHashes.set(p, await computeSha256(p));
    }
  };
  for (const seg of segments) await recordSource(seg.filePath);
  await recordSource(voiceoverPath);
  await recordSource(musicPath);
  await recordSource(logoPath);

  const fontFile = findDrawtextFont();
  const normalizedPaths: string[] = [];
  const segmentDurations: number[] = [];

  try {
    // Step 1: Normalize each segment deterministically (aspect-preserving pad, 30fps, yuv420p, stereo 48kHz audio)
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const segDur = Math.max(1.5, Math.min(30, Number(seg.durationSec) || 5));
      const normPath = assertSafePath(path.join(workDir, `seg-${String(i).padStart(2, '0')}.mp4`), workDir);
      const args: string[] = ['-y'];
      let actualDur = segDur;

      if (seg.type === 'video' && seg.filePath && fs.existsSync(seg.filePath)) {
        const probe = await inspectMediaFile(seg.filePath);
        actualDur = Math.max(1, Math.min(60, probe.durationSec ?? segDur));
        args.push('-i', seg.filePath);
        if (!probe.hasAudioStream) {
          args.push('-f', 'lavfi', '-t', actualDur.toFixed(2), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
        }
        const vf = [
          `scale=${tw}:${th}:force_original_aspect_ratio=decrease`,
          `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=#0D0C0B`,
          'setsar=1',
          'fps=30',
        ];
        if (transitionMode === 'fade' && actualDur > 0.8) {
          vf.push(`fade=t=in:st=0:d=0.25`, `fade=t=out:st=${(actualDur - 0.25).toFixed(2)}:d=0.25`);
        }
        if (seg.onScreenText && seg.onScreenText.trim()) {
          const txtPath = assertSafePath(path.join(workDir, `ov-${i}.txt`), workDir);
          fs.writeFileSync(txtPath, seg.onScreenText.trim().slice(0, 120), 'utf8');
          const fontOpt = fontFile ? `fontfile=${fontFile}:` : '';
          vf.push(
            `drawtext=${fontOpt}textfile=${txtPath}:fontcolor=white:fontsize=${Math.round(tw * 0.042)}:box=1:boxcolor=black@0.55:boxborderw=14:x=(w-text_w)/2:y=h*0.82-text_h/2`
          );
        }
        args.push(
          '-map',
          '0:v:0',
          '-map',
          probe.hasAudioStream ? '0:a:0' : '1:a:0',
          '-vf',
          vf.join(','),
          '-t',
          actualDur.toFixed(2),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          normPath
        );
      } else if (seg.type === 'image' && seg.filePath && fs.existsSync(seg.filePath)) {
        args.push(
          '-loop',
          '1',
          '-t',
          segDur.toFixed(2),
          '-i',
          seg.filePath,
          '-f',
          'lavfi',
          '-t',
          segDur.toFixed(2),
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=48000'
        );
        const vf = [
          `scale=${tw}:${th}:force_original_aspect_ratio=decrease`,
          `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=#0D0C0B`,
          'setsar=1',
          'fps=30',
        ];
        if (transitionMode === 'fade' && segDur > 0.8) {
          vf.push(`fade=t=in:st=0:d=0.3`, `fade=t=out:st=${(segDur - 0.3).toFixed(2)}:d=0.3`);
        }
        if (seg.onScreenText && seg.onScreenText.trim()) {
          const txtPath = assertSafePath(path.join(workDir, `ov-${i}.txt`), workDir);
          fs.writeFileSync(txtPath, seg.onScreenText.trim().slice(0, 120), 'utf8');
          const fontOpt = fontFile ? `fontfile=${fontFile}:` : '';
          vf.push(
            `drawtext=${fontOpt}textfile=${txtPath}:fontcolor=white:fontsize=${Math.round(tw * 0.044)}:box=1:boxcolor=black@0.55:boxborderw=14:x=(w-text_w)/2:y=h*0.80-text_h/2`
          );
        }
        args.push(
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-vf',
          vf.join(','),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-shortest',
          normPath
        );
      } else {
        // Title / outro / text card — deterministic Smoked Bronze dark slate
        const cardText = (seg.titleText || seg.onScreenText || 'JARVIS STUDIO').trim().slice(0, 120);
        const txtPath = assertSafePath(path.join(workDir, `card-${i}.txt`), workDir);
        fs.writeFileSync(txtPath, cardText, 'utf8');
        const fontOpt = fontFile ? `fontfile=${fontFile}:` : '';
        const vf = [
          `drawtext=${fontOpt}textfile=${txtPath}:fontcolor=#F2E4D0:fontsize=${Math.round(tw * 0.058)}:x=(w-text_w)/2:y=(h-text_h)/2:line_spacing=12`,
          'setsar=1',
        ];
        if (transitionMode === 'fade' && segDur > 0.8) {
          vf.push(`fade=t=in:st=0:d=0.35`, `fade=t=out:st=${(segDur - 0.35).toFixed(2)}:d=0.35`);
        }
        args.push(
          '-f',
          'lavfi',
          '-t',
          segDur.toFixed(2),
          '-i',
          `color=c=#161311:s=${tw}x${th}:r=30`,
          '-f',
          'lavfi',
          '-t',
          segDur.toFixed(2),
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-vf',
          vf.join(','),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-shortest',
          normPath
        );
      }

      await execFileAsync('ffmpeg', args, { timeout: 120000, maxBuffer: 10 * 1024 * 1024, shell: false });
      normalizedPaths.push(normPath);
      segmentDurations.push(actualDur);
    }

    // Step 2: Concatenate (with optional xfade cross-dissolve)
    const joinedPath = assertSafePath(path.join(workDir, 'joined.mp4'), workDir);
    if (normalizedPaths.length === 1) {
      fs.copyFileSync(normalizedPaths[0], joinedPath);
    } else if (transitionMode === 'xfade' && normalizedPaths.length <= 8) {
      const fadeDur = 0.4;
      const inputs: string[] = ['-y'];
      for (const p of normalizedPaths) inputs.push('-i', p);

      const filterParts: string[] = [];
      let prevV = '0:v';
      let prevA = '0:a';
      let cumulative = segmentDurations[0];
      for (let i = 1; i < normalizedPaths.length; i++) {
        const safeFade = Math.min(fadeDur, segmentDurations[i - 1] * 0.25, segmentDurations[i] * 0.25);
        const offset = Math.max(0.1, cumulative - safeFade);
        const outV = i === normalizedPaths.length - 1 ? 'vout' : `v${i}`;
        const outA = i === normalizedPaths.length - 1 ? 'aout' : `a${i}`;
        filterParts.push(`[${prevV}][${i}:v]xfade=transition=fade:duration=${safeFade.toFixed(2)}:offset=${offset.toFixed(2)}[${outV}]`);
        filterParts.push(`[${prevA}][${i}:a]acrossfade=d=${safeFade.toFixed(2)}[${outA}]`);
        prevV = outV;
        prevA = outA;
        cumulative = offset + segmentDurations[i];
      }
      inputs.push(
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-ar',
        '48000',
        '-ac',
        '2',
        joinedPath
      );
      await execFileAsync('ffmpeg', inputs, { timeout: 180000, maxBuffer: 10 * 1024 * 1024, shell: false });
    } else {
      const concatListPath = assertSafePath(path.join(workDir, 'concat.txt'), workDir);
      const listContent = normalizedPaths
        .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
        .join('\n');
      fs.writeFileSync(concatListPath, listContent, 'utf8');
      await execFileAsync(
        'ffmpeg',
        ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', joinedPath],
        { timeout: 120000, maxBuffer: 10 * 1024 * 1024, shell: false }
      );
    }

    const joinedProbe = await inspectMediaFile(joinedPath);
    const totalDur = Math.max(1, joinedProbe.durationSec ?? segmentDurations.reduce((a, b) => a + b, 0));

    // Step 3: Optional final pass — Logo overlay + Voiceover + Music mixing + Subtitles
    let subtitleFilePath: string | null = null;
    let savedSubtitleEntry: StudioFileEntry | null = null;
    if (subtitleText && subtitleText.trim()) {
      const subExt = subtitleFormat === 'vtt' ? '.vtt' : '.srt';
      const subFileName = `${safeStem}-${aspectRatio.replace(':', 'x')}${subExt}`;
      subtitleFilePath = assertSafePath(path.join(job.dirPath, subFileName), job.dirPath);
      fs.writeFileSync(subtitleFilePath, subtitleText, 'utf8');
      savedSubtitleEntry = registerStudioFile(
        job,
        subtitleFilePath,
        subFileName,
        subExt === '.vtt' ? 'text/vtt' : 'application/x-subrip',
        'subtitle',
        await computeSha256(subtitleFilePath),
        false
      );
    }

    const finalFileName = `${safeStem}-${aspectRatio.replace(':', 'x')}-${Date.now().toString().slice(-5)}.mp4`;
    const finalPath = assertSafePath(path.join(job.dirPath, finalFileName), job.dirPath);

    const hasVo = Boolean(voiceoverPath && fs.existsSync(voiceoverPath));
    const hasMusic = Boolean(musicPath && fs.existsSync(musicPath));
    const hasLogo = Boolean(logoPath && fs.existsSync(logoPath));
    const hasSub = Boolean(subtitleFilePath);

    if (!hasVo && !hasMusic && !hasLogo && !hasSub) {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', joinedPath, '-c', 'copy', '-movflags', '+faststart', finalPath],
        { timeout: 60000, shell: false }
      );
    } else {
      const finalArgs: string[] = ['-y', '-i', joinedPath];
      let nextIdx = 1;
      const logoIdx = hasLogo ? nextIdx++ : -1;
      if (hasLogo && logoPath) finalArgs.push('-i', logoPath);
      const voIdx = hasVo ? nextIdx++ : -1;
      if (hasVo && voiceoverPath) finalArgs.push('-i', voiceoverPath);
      const musicIdx = hasMusic ? nextIdx++ : -1;
      if (hasMusic && musicPath) finalArgs.push('-stream_loop', '-1', '-i', musicPath);
      const subIdx = hasSub && !burnSubtitles ? nextIdx++ : -1;
      if (hasSub && !burnSubtitles && subtitleFilePath) finalArgs.push('-i', subtitleFilePath);

      const fcParts: string[] = [];
      let videoLabel = '[0:v]';

      if (hasLogo) {
        const logoW = Math.round(tw * 0.14);
        fcParts.push(`[${logoIdx}:v]scale=${logoW}:-1[logo_s]`);
        fcParts.push(`${videoLabel}[logo_s]overlay=W-w-36:36[vlogo]`);
        videoLabel = '[vlogo]';
      }

      if (hasSub && burnSubtitles && subtitleFilePath) {
        if (/['\r\n;]/.test(subtitleFilePath)) {
          throw new Error('Unsafe subtitle file path rejected.');
        }
        const escapedSub = subtitleFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
        fcParts.push(`${videoLabel}subtitles='${escapedSub}'[vsub]`);
        videoLabel = '[vsub]';
      }

      // Audio graph
      const safeMusicVol = Math.max(0.03, Math.min(0.6, Number(musicVolume) || 0.16));
      const fadeOutStart = Math.max(0.2, totalDur - 1.2).toFixed(2);
      const audioInputs: string[] = [];
      fcParts.push(`[0:a]aresample=48000,apad=whole_dur=${totalDur.toFixed(2)},atrim=0:${totalDur.toFixed(2)}[a_base]`);
      audioInputs.push('[a_base]');
      if (hasVo) {
        fcParts.push(
          `[${voIdx}:a]aresample=48000,volume=1.0,apad=whole_dur=${totalDur.toFixed(2)},atrim=0:${totalDur.toFixed(2)}[a_vo]`
        );
        audioInputs.push('[a_vo]');
      }
      if (hasMusic) {
        fcParts.push(
          `[${musicIdx}:a]aresample=48000,volume=${safeMusicVol.toFixed(2)},atrim=0:${totalDur.toFixed(2)},afade=t=out:st=${fadeOutStart}:d=1.2[a_mus]`
        );
        audioInputs.push('[a_mus]');
      }

      let audioOutLabel = '[a_base]';
      if (audioInputs.length > 1) {
        fcParts.push(
          `${audioInputs.join('')}amix=inputs=${audioInputs.length}:duration=first:dropout_transition=2:normalize=0[a_mix]`
        );
        audioOutLabel = '[a_mix]';
      }

      const needsVideoEncode = hasLogo || (hasSub && burnSubtitles);
      finalArgs.push('-filter_complex', fcParts.join(';'));
      finalArgs.push('-map', videoLabel === '[0:v]' ? '0:v:0' : videoLabel);
      finalArgs.push('-map', audioOutLabel);
      if (subIdx >= 0) finalArgs.push('-map', `${subIdx}:0`);

      if (needsVideoEncode) {
        finalArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
      } else {
        finalArgs.push('-c:v', 'copy');
      }
      finalArgs.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
      if (subIdx >= 0) finalArgs.push('-c:s', 'mov_text');
      finalArgs.push('-t', totalDur.toFixed(2), '-movflags', '+faststart', finalPath);

      await execFileAsync('ffmpeg', finalArgs, { timeout: 180000, maxBuffer: 10 * 1024 * 1024, shell: false });
    }

    // Mandatory FFprobe verification of the assembled export
    const verified = await inspectMediaFile(finalPath, finalFileName);
    if (!verified.integrity.ok || !verified.hasVideoStream) {
      throw new Error(
        `Assembled export failed FFprobe verification: ${verified.integrity.errors.join('; ') || 'missing video stream'}`
      );
    }

    // Extract thumbnail
    let thumbEntry: StudioFileEntry | null = null;
    const thumbName = `${safeStem}-${aspectRatio.replace(':', 'x')}-thumb.jpg`;
    const thumbPath = assertSafePath(path.join(job.dirPath, thumbName), job.dirPath);
    const thumbTs = Math.min(1.0, Math.max(0.1, (verified.durationSec ?? 2) / 3));
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', thumbTs.toFixed(2), '-i', finalPath, '-vframes', '1', '-q:v', '2', thumbPath],
        { timeout: 15000, shell: false }
      );
      if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
        thumbEntry = registerStudioFile(
          job,
          thumbPath,
          thumbName,
          'image/jpeg',
          'thumbnail',
          await computeSha256(thumbPath),
          false
        );
      }
    } catch {
      thumbEntry = null;
    }

    // Verify all source files are 100% preserved
    for (const [srcPath, beforeHash] of sourceHashes.entries()) {
      const afterHash = await computeSha256(srcPath);
      if (beforeHash !== afterHash) {
        throw new Error('Source asset integrity check failed — unexpected modification detected.');
      }
    }

    const finalEntry = registerStudioFile(
      job,
      finalPath,
      finalFileName,
      'video/mp4',
      'video',
      await computeSha256(finalPath),
      false,
      verified.durationSec
    );

    return {
      aspectRatio,
      resolution: dims.label,
      jobId: job.jobId,
      fileId: finalEntry.fileId,
      fileName: finalEntry.fileName,
      mimeType: 'video/mp4',
      sizeBytes: finalEntry.sizeBytes,
      durationSec: verified.durationSec,
      width: verified.displayWidth ?? verified.width,
      height: verified.displayHeight ?? verified.height,
      downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(finalEntry.fileId)}`,
      thumbnail: thumbEntry
        ? {
            fileId: thumbEntry.fileId,
            fileName: thumbEntry.fileName,
            sizeBytes: thumbEntry.sizeBytes,
            downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(thumbEntry.fileId)}`,
          }
        : null,
      subtitleFile: savedSubtitleEntry
        ? {
            fileId: savedSubtitleEntry.fileId,
            fileName: savedSubtitleEntry.fileName,
            downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(savedSubtitleEntry.fileId)}`,
          }
        : null,
      verifiedByFfprobe: true,
      sourcePreserved: true,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export type StudioStructuredPlanner = (
  req: Request,
  prompt: string,
  systemInstruction: string
) => Promise<{ text: string; provider: string; model: string }>;

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]) as Record<string, unknown>;
    }
    throw new Error('AI planner returned invalid JSON format.');
  }
}

const STUDIO_OWNER_COOKIE = 'jarvis_studio_sid';
const STUDIO_APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_ASSEMBLY_SEGMENTS = 12;
const MAX_ASSEMBLY_EXPORTS = 3;
const MAX_SUBTITLE_BYTES = 256 * 1024;
const studioRateBuckets = new Map<string, { count: number; resetAt: number }>();

interface StudioDailyUsage {
  dayUtc: string;
  estimatedUsd: number;
  videoClips: number;
  images: number;
  voiceovers: number;
}
const studioUsageByOwner = new Map<string, StudioDailyUsage>();

function getStudioLimits() {
  const numEnv = (name: string, fallback: number, min: number, max: number) => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : fallback;
  };
  return {
    maxSingleJobUsd: numEnv('STUDIO_MAX_SINGLE_JOB_USD', 2.5, 0.05, 100),
    maxDailyUsd: numEnv('STUDIO_MAX_DAILY_USD', 5.0, 0.1, 500),
    maxDailyVideoClips: Math.floor(numEnv('STUDIO_MAX_DAILY_VIDEO_CLIPS', 8, 1, 200)),
    maxDailyImages: Math.floor(numEnv('STUDIO_MAX_DAILY_IMAGES', 20, 1, 500)),
    maxDailyVoiceovers: Math.floor(numEnv('STUDIO_MAX_DAILY_VOICEOVERS', 15, 1, 500)),
  };
}

function getOrResetOwnerUsage(ownerId: string): StudioDailyUsage {
  const today = new Date().toISOString().slice(0, 10);
  const existing = studioUsageByOwner.get(ownerId);
  if (existing && existing.dayUtc === today) return existing;
  const fresh: StudioDailyUsage = {
    dayUtc: today,
    estimatedUsd: 0,
    videoClips: 0,
    images: 0,
    voiceovers: 0,
  };
  studioUsageByOwner.set(ownerId, fresh);
  return fresh;
}

export function getStudioUsageForTest(ownerId: string): StudioDailyUsage | null {
  return studioUsageByOwner.get(ownerId) ?? null;
}

export function setStudioUsageForTest(ownerId: string, usage: StudioDailyUsage): void {
  studioUsageByOwner.set(ownerId, usage);
}

const nodeRequire = createRequire(import.meta.url);

export const STUDIO_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SESSION_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type OwnerSessionCookieType = 'studio_session' | 'social_session';

export interface OwnerSessionCookiePayload extends Record<string, unknown> {
  typ: OwnerSessionCookieType;
  ownerId: string;
  iat: number;
  exp: number;
  epoch: number;
  jti: string;
}

export interface OwnerSessionRevocationState {
  ownerId: string;
  sessionEpoch: number;
  revokedBeforeMs: number;
  deletedAtMs: number | null;
  retainUntilMs: number;
  updatedAtMs: number;
}

type SqliteDbLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    run: (...params: unknown[]) => unknown;
  };
  close?: () => void;
};

let sessionRevocationDb: SqliteDbLike | null = null;
let sessionRevocationDbPathLoaded = '';
let sessionRevocationSqliteFailed = false;
let sessionRevocationDbPathOverride: string | null = null;

function resolveSessionRevocationDbPath(): string {
  const override = sessionRevocationDbPathOverride?.trim();
  if (override) return path.resolve(override);
  const envPath = process.env['JARVIS_SESSION_DB_PATH']?.trim();
  if (envPath) return path.resolve(envPath);
  return path.resolve(process.cwd(), 'data', 'jarvis_sessions.db');
}

function resolveSessionRevocationJsonFallbackPath(): string {
  return `${resolveSessionRevocationDbPath()}.json`;
}

export function setSessionRevocationDbPathForTest(dbPath?: string | null): void {
  if (sessionRevocationDb && typeof sessionRevocationDb.close === 'function') {
    try {
      sessionRevocationDb.close();
    } catch {
      // ignore close errors during test teardown
    }
  }
  sessionRevocationDb = null;
  sessionRevocationDbPathLoaded = '';
  sessionRevocationSqliteFailed = false;
  sessionRevocationDbPathOverride = dbPath && dbPath.trim() ? dbPath.trim() : null;
}

function getSessionRevocationDb(): SqliteDbLike | null {
  const targetPath = resolveSessionRevocationDbPath();
  if (sessionRevocationDb && sessionRevocationDbPathLoaded === targetPath) {
    return sessionRevocationDb;
  }
  if (sessionRevocationDb && sessionRevocationDbPathLoaded !== targetPath) {
    if (typeof sessionRevocationDb.close === 'function') {
      try {
        sessionRevocationDb.close();
      } catch {
        // ignore close error
      }
    }
    sessionRevocationDb = null;
    sessionRevocationSqliteFailed = false;
  }
  if (sessionRevocationSqliteFailed && sessionRevocationDbPathLoaded === targetPath) {
    return null;
  }
  sessionRevocationDbPathLoaded = targetPath;
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const sqlite = nodeRequire('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDbLike };
    const db = new sqlite.DatabaseSync(targetPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS owner_session_revocations (
        owner_id TEXT PRIMARY KEY,
        session_epoch INTEGER NOT NULL DEFAULT 1,
        revoked_before_ms INTEGER NOT NULL DEFAULT 0,
        deleted_at_ms INTEGER,
        retain_until_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_session_retain ON owner_session_revocations(retain_until_ms);
    `);
    sessionRevocationDb = db;
    return db;
  } catch {
    sessionRevocationSqliteFailed = true;
    return null;
  }
}

function readJsonRevocations(): Record<string, OwnerSessionRevocationState> {
  const filePath = resolveSessionRevocationJsonFallbackPath();
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, OwnerSessionRevocationState>;
  } catch {
    return {};
  }
}

function writeJsonRevocations(map: Record<string, OwnerSessionRevocationState>): void {
  const filePath = resolveSessionRevocationJsonFallbackPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function pruneExpiredDeletionRecordsOnStore(nowMs: number): void {
  const db = getSessionRevocationDb();
  if (db) {
    try {
      db.prepare(
        `DELETE FROM owner_session_revocations
         WHERE deleted_at_ms IS NOT NULL AND retain_until_ms > 0 AND retain_until_ms < ?`
      ).run(nowMs);
    } catch {
      // non-fatal pruning failure
    }
    return;
  }
  const map = readJsonRevocations();
  let changed = false;
  for (const [k, row] of Object.entries(map)) {
    if (row.deletedAtMs !== null && row.retainUntilMs > 0 && row.retainUntilMs < nowMs) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) writeJsonRevocations(map);
}

export function getOwnerSessionRevocationState(
  ownerId: string,
  nowMs = Date.now()
): OwnerSessionRevocationState | null {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!isAccountScopedOwner(cleanOwner)) return null;
  const db = getSessionRevocationDb();
  if (db) {
    const row = db
      .prepare(
        `SELECT owner_id, session_epoch, revoked_before_ms, deleted_at_ms, retain_until_ms, updated_at_ms
         FROM owner_session_revocations
         WHERE owner_id = ?`
      )
      .get(cleanOwner) as
      | {
          owner_id: string;
          session_epoch: number;
          revoked_before_ms: number;
          deleted_at_ms: number | null;
          retain_until_ms: number;
          updated_at_ms: number;
        }
      | undefined;
    if (!row) return null;
    if (row.deleted_at_ms !== null && row.retain_until_ms > 0 && nowMs > row.retain_until_ms) {
      pruneExpiredDeletionRecordsOnStore(nowMs);
      return null;
    }
    return {
      ownerId: row.owner_id,
      sessionEpoch: Number(row.session_epoch) || 1,
      revokedBeforeMs: Number(row.revoked_before_ms) || 0,
      deletedAtMs: row.deleted_at_ms === null || row.deleted_at_ms === undefined ? null : Number(row.deleted_at_ms),
      retainUntilMs: Number(row.retain_until_ms) || 0,
      updatedAtMs: Number(row.updated_at_ms) || 0,
    };
  }
  const map = readJsonRevocations();
  const row = map[cleanOwner];
  if (!row) return null;
  if (row.deletedAtMs !== null && row.retainUntilMs > 0 && nowMs > row.retainUntilMs) {
    pruneExpiredDeletionRecordsOnStore(nowMs);
    return null;
  }
  return row;
}

export function isOwnerSessionDeleted(ownerId: string, nowMs = Date.now()): boolean {
  const row = getOwnerSessionRevocationState(ownerId, nowMs);
  return Boolean(row && row.deletedAtMs !== null && nowMs <= row.retainUntilMs);
}

export function revokeOwnerSessions(
  ownerId: string,
  options?: { deleted?: boolean; maxCookieTtlMs?: number; nowMs?: number }
): OwnerSessionRevocationState | null {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!isAccountScopedOwner(cleanOwner)) return null;
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? Math.floor(options.nowMs) : Date.now();
  const maxCookieTtlMs =
    typeof options?.maxCookieTtlMs === 'number' && options.maxCookieTtlMs > 0
      ? Math.floor(options.maxCookieTtlMs)
      : MAX_SESSION_COOKIE_TTL_MS;
  const retainUntilMs = nowMs + maxCookieTtlMs;
  const markDeleted = options?.deleted === true;

  evictStudioTokenFromCache(null, cleanOwner);
  pruneExpiredDeletionRecordsOnStore(nowMs);

  const db = getSessionRevocationDb();
  if (db) {
    const existing = getOwnerSessionRevocationState(cleanOwner, nowMs);
    const nextEpoch = (existing?.sessionEpoch ?? 1) + 1;
    const nextRevokedBeforeMs = Math.max(existing?.revokedBeforeMs ?? 0, nowMs);
    const nextDeletedAtMs = markDeleted ? nowMs : existing?.deletedAtMs ?? null;
    const nextRetainUntilMs = Math.max(existing?.retainUntilMs ?? 0, retainUntilMs);
    db.prepare(
      `INSERT INTO owner_session_revocations (
        owner_id, session_epoch, revoked_before_ms, deleted_at_ms, retain_until_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET
        session_epoch = owner_session_revocations.session_epoch + 1,
        revoked_before_ms = MAX(owner_session_revocations.revoked_before_ms, excluded.revoked_before_ms),
        deleted_at_ms = CASE
          WHEN excluded.deleted_at_ms IS NOT NULL THEN excluded.deleted_at_ms
          ELSE owner_session_revocations.deleted_at_ms
        END,
        retain_until_ms = MAX(owner_session_revocations.retain_until_ms, excluded.retain_until_ms),
        updated_at_ms = excluded.updated_at_ms`
    ).run(cleanOwner, nextEpoch, nextRevokedBeforeMs, nextDeletedAtMs, nextRetainUntilMs, nowMs);
    return getOwnerSessionRevocationState(cleanOwner, nowMs);
  }

  const map = readJsonRevocations();
  const existing = map[cleanOwner];
  const next: OwnerSessionRevocationState = {
    ownerId: cleanOwner,
    sessionEpoch: (existing?.sessionEpoch ?? 1) + 1,
    revokedBeforeMs: Math.max(existing?.revokedBeforeMs ?? 0, nowMs),
    deletedAtMs: markDeleted ? nowMs : existing?.deletedAtMs ?? null,
    retainUntilMs: Math.max(existing?.retainUntilMs ?? 0, retainUntilMs),
    updatedAtMs: nowMs,
  };
  map[cleanOwner] = next;
  writeJsonRevocations(map);
  return next;
}

function getStudioSigningKey(): Buffer {
  const secret =
    process.env['JARVIS_SOCIAL_TOKEN_SECRET']?.trim() ||
    process.env['JARVIS_VAULT_SECRET']?.trim();
  if (secret) return crypto.scryptSync(secret, 'jarvis-studio-auth-v1', 32);
  const g = globalThis as typeof globalThis & { __jarvisStudioEphemeralKey?: Buffer };
  if (!g.__jarvisStudioEphemeralKey) g.__jarvisStudioEphemeralKey = crypto.randomBytes(32);
  return g.__jarvisStudioEphemeralKey;
}

function signStudioToken(payloadObj: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getStudioSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyStudioToken<T extends Record<string, unknown>>(raw: string | undefined): T | null {
  if (!raw || !raw.includes('.')) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', getStudioSigningKey()).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function signOwnerSessionCookie(
  ownerId: string,
  cookieType: OwnerSessionCookieType = 'studio_session',
  ttlMs = STUDIO_SESSION_TTL_MS,
  options?: { nowMs?: number; epochOverride?: number; jtiOverride?: string }
): string {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!isAccountScopedOwner(cleanOwner)) {
    throw new Error('Verified fb:<uid> owner is required to mint a session cookie.');
  }
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? Math.floor(options.nowMs)
      : Date.now();
  const rev = getOwnerSessionRevocationState(cleanOwner, nowMs);
  const epoch =
    typeof options?.epochOverride === 'number' && options.epochOverride >= 1
      ? Math.floor(options.epochOverride)
      : rev?.sessionEpoch ?? 1;
  // Ensure fresh post-logout mints strictly advance past revokedBeforeMs even within the same millisecond.
  const iat =
    rev && nowMs <= rev.revokedBeforeMs && options?.nowMs === undefined
      ? rev.revokedBeforeMs + 1
      : nowMs;
  const safeTtlMs = Math.max(1000, Math.min(MAX_SESSION_COOKIE_TTL_MS, Math.floor(ttlMs)));
  const exp = nowMs + safeTtlMs;
  const jti = options?.jtiOverride?.trim() || crypto.randomBytes(12).toString('hex');
  return signStudioToken({
    typ: cookieType,
    ownerId: cleanOwner,
    iat,
    exp,
    epoch,
    jti,
  });
}

export function verifyOwnerSessionCookie(
  raw: string | undefined,
  expectedType: OwnerSessionCookieType = 'studio_session',
  nowMs = Date.now()
): OwnerSessionCookiePayload | null {
  const decoded = verifyStudioToken<Partial<OwnerSessionCookiePayload>>(raw);
  if (!decoded) return null;
  if (decoded.typ !== expectedType) return null;
  if (typeof decoded.ownerId !== 'string' || !isAccountScopedOwner(decoded.ownerId)) return null;
  if (typeof decoded.iat !== 'number' || !Number.isFinite(decoded.iat) || decoded.iat <= 0) return null;
  if (typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp) || decoded.exp <= 0) return null;
  if (typeof decoded.epoch !== 'number' || !Number.isInteger(decoded.epoch) || decoded.epoch < 1) return null;
  if (typeof decoded.jti !== 'string' || decoded.jti.trim().length < 8) return null;
  if (nowMs > decoded.exp || decoded.iat > decoded.exp) return null;
  if (decoded.iat > nowMs + 60_000) return null;

  const rev = getOwnerSessionRevocationState(decoded.ownerId, nowMs);
  if (rev) {
    if (rev.deletedAtMs !== null && nowMs <= rev.retainUntilMs) {
      return null;
    }
    if (decoded.epoch !== rev.sessionEpoch) {
      return null;
    }
    if (decoded.iat <= rev.revokedBeforeMs) {
      return null;
    }
  }

  return {
    typ: decoded.typ,
    ownerId: decoded.ownerId,
    iat: decoded.iat,
    exp: decoded.exp,
    epoch: decoded.epoch,
    jti: decoded.jti,
  };
}

export function issueStudioApprovalTokenForTest(params: {
  ownerId: string;
  provider: VideoProviderId;
  model: string;
  resolution: string;
  durationSec: number;
  maxEstimatedUsd: number;
  ttlMs?: number;
}): string {
  return signStudioToken({
    typ: 'video_quote',
    ownerId: params.ownerId,
    provider: params.provider,
    model: params.model,
    resolution: params.resolution,
    durationSec: params.durationSec,
    maxEstimatedUsd: params.maxEstimatedUsd,
    exp: Date.now() + (params.ttlMs ?? STUDIO_APPROVAL_TTL_MS),
  });
}

export function verifyStudioApprovalToken(params: {
  token: string | undefined;
  ownerId: string;
  provider: VideoProviderId;
  model: string;
  resolution: string;
  durationSec: number;
  estimatedUsd: number;
}): { ok: boolean; error?: string } {
  const decoded = verifyStudioToken<{
    typ?: string;
    ownerId?: string;
    provider?: string;
    model?: string;
    resolution?: string;
    durationSec?: number;
    maxEstimatedUsd?: number;
    exp?: number;
  }>(params.token);
  if (!decoded || decoded.typ !== 'video_quote') {
    return { ok: false, error: 'Missing or invalid server cost-approval token. Request a fresh estimate first.' };
  }
  if (!decoded.exp || decoded.exp < Date.now()) {
    return { ok: false, error: 'Cost-approval quote expired. Request a fresh estimate and confirm again.' };
  }
  if (decoded.ownerId !== params.ownerId) {
    return { ok: false, error: 'Cost-approval token does not belong to the signed-in user.' };
  }
  if (
    decoded.provider !== params.provider ||
    decoded.model !== params.model ||
    decoded.resolution !== params.resolution ||
    Number(decoded.durationSec) !== Number(params.durationSec)
  ) {
    return { ok: false, error: 'Generation parameters changed after cost estimate. Refresh the estimate and confirm again.' };
  }
  if (typeof decoded.maxEstimatedUsd !== 'number' || params.estimatedUsd > decoded.maxEstimatedUsd + 0.01) {
    return { ok: false, error: 'Estimated cost exceeds the approved quote ceiling.' };
  }
  return { ok: true };
}

function parseStudioCookies(header: string | undefined): Record<string, string> {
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

export interface VerifiedFirebaseTokenDetails {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  authTimeSec: number | null;
  providerIds: string[];
}

const studioTokenCache = new Map<string, VerifiedFirebaseTokenDetails & { expiresAt: number }>();

function decodeJwtAuthTimeSec(idToken: string): number | null {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as { auth_time?: unknown };
    const n = Number(payload?.auth_time);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

export function isRecentAuthTime(
  authTimeSec: number | null | undefined,
  maxAgeSec?: number
): boolean {
  const configuredMax = Number(process.env.JARVIS_REAUTH_MAX_AGE_SEC);
  const limit =
    typeof maxAgeSec === 'number' && Number.isFinite(maxAgeSec) && maxAgeSec > 0
      ? Math.floor(maxAgeSec)
      : Number.isFinite(configuredMax) && configuredMax >= 30 && configuredMax <= 3600
        ? Math.floor(configuredMax)
        : 300;
  if (typeof authTimeSec !== 'number' || !Number.isFinite(authTimeSec) || authTimeSec <= 0) {
    return false;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (authTimeSec > nowSec + 60) return false;
  return nowSec - authTimeSec <= limit;
}

export function evictStudioTokenFromCache(idToken?: string | null, uid?: string | null): void {
  if (typeof idToken === 'string' && idToken.trim()) {
    const hash = crypto.createHash('sha256').update(idToken.trim()).digest('hex');
    studioTokenCache.delete(hash);
  }
  if (typeof uid === 'string' && uid.trim()) {
    const targetUid = uid.trim().replace(/^fb:/, '');
    for (const [k, v] of studioTokenCache) {
      if (v.uid === targetUid) studioTokenCache.delete(k);
    }
  }
}

export function clearStudioOwnerCookie(req: Request, res: Response): void {
  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  res.clearCookie(STUDIO_OWNER_COOKIE, {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    path: '/',
  });
}

export function purgeStudioJobsForOwner(ownerId: string): { removedJobs: number; failed: number } {
  const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!cleanOwner) return { removedJobs: 0, failed: 0 };
  let removedJobs = 0;
  let failed = 0;
  for (const [jobId, job] of Array.from(studioJobs.entries())) {
    if (job.ownerId !== cleanOwner) continue;
    try {
      studioJobs.delete(jobId);
      if (job.dirPath && fs.existsSync(job.dirPath)) {
        fs.rmSync(job.dirPath, { recursive: true, force: true });
      }
      removedJobs += 1;
    } catch {
      failed += 1;
    }
  }
  for (const [genId, gen] of Array.from(generationJobs.entries())) {
    if (gen.ownerId === cleanOwner) generationJobs.delete(genId);
  }
  studioUsageByOwner.delete(cleanOwner);
  return { removedJobs, failed };
}

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);
}

export function isExplicitLocalDevMode(): boolean {
  return !isProductionRuntime() && process.env.JARVIS_DEV_ALLOW_LOCAL_BYPASS === 'true';
}

export function parsePlatformOwnerUids(): ReadonlySet<string> {
  const raw = String(process.env.JARVIS_PLATFORM_OWNER_UIDS || '').trim();
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const cleaned = part.trim().replace(/^fb:/, '');
    if (cleaned) out.add(cleaned);
  }
  return out;
}

export function extractFirebaseUid(ownerId: string | undefined): string | null {
  if (typeof ownerId !== 'string') return null;
  if (!ownerId.startsWith('fb:') || ownerId.length <= 3) return null;
  return ownerId.slice(3).trim() || null;
}

export function isPlatformOwner(ownerId: string | undefined): boolean {
  const uid = extractFirebaseUid(ownerId);
  if (!uid) return false;
  const allowList = parsePlatformOwnerUids();
  if (allowList.size === 0) return false; // Fail closed when unconfigured
  return allowList.has(uid);
}

function allowUnverifiedEmailInDev(): boolean {
  return !isProductionRuntime() && process.env.JARVIS_DEV_ALLOW_UNVERIFIED_EMAIL === 'true';
}

export function __clearStudioTokenCacheForTests(): void {
  studioTokenCache.clear();
}

export async function verifyStudioFirebaseTokenDetails(
  idToken: string,
  options?: { bypassCache?: boolean }
): Promise<VerifiedFirebaseTokenDetails | null> {
  const cleanToken = typeof idToken === 'string' ? idToken.trim() : '';
  if (!cleanToken) return null;
  const hash = crypto.createHash('sha256').update(cleanToken).digest('hex');
  if (!options?.bypassCache) {
    const cached = studioTokenCache.get(hash);
    if (cached && cached.expiresAt > Date.now()) {
      if (cached.disabled || isOwnerSessionDeleted(`fb:${cached.uid}`)) return null;
      if (!cached.emailVerified && !allowUnverifiedEmailInDev()) return null;
      return {
        uid: cached.uid,
        email: cached.email,
        emailVerified: cached.emailVerified,
        disabled: cached.disabled,
        authTimeSec: cached.authTimeSec,
        providerIds: [...cached.providerIds],
      };
    }
  }
  try {
    const cfgPath = path.resolve('firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { apiKey?: string };
    if (!cfg.apiKey) return null;
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: cleanToken }),
      }
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        disabled?: boolean;
        providerUserInfo?: Array<{ providerId?: string }>;
      }>;
    };
    const user = data.users?.[0];
    const uid = user?.localId ?? null;
    const emailVerified = user?.emailVerified === true;
    const disabled = user?.disabled === true;
    if (!uid || disabled || isOwnerSessionDeleted(`fb:${uid}`)) return null;
    const details: VerifiedFirebaseTokenDetails = {
      uid,
      email: typeof user?.email === 'string' ? user.email : undefined,
      emailVerified,
      disabled,
      authTimeSec: decodeJwtAuthTimeSec(cleanToken),
      providerIds: Array.isArray(user?.providerUserInfo)
        ? user.providerUserInfo.map((p) => String(p.providerId || '')).filter(Boolean)
        : [],
    };
    studioTokenCache.set(hash, { ...details, expiresAt: Date.now() + 60_000 });
    if (studioTokenCache.size > 500) {
      const first = studioTokenCache.keys().next().value;
      if (first) studioTokenCache.delete(first);
    }
    if (!emailVerified && !allowUnverifiedEmailInDev()) return null;
    return details;
  } catch {
    return null;
  }
}

export async function verifyStudioFirebaseBearer(idToken: string): Promise<string | null> {
  const details = await verifyStudioFirebaseTokenDetails(idToken);
  return details ? details.uid : null;
}

export async function resolveStudioOwner(
  req: Request,
  res?: Response,
  _createCookie = false
): Promise<{ ownerId: string; authRejected?: boolean }> {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    if (!authHeader.startsWith('Bearer ')) {
      return { ownerId: '', authRejected: true };
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      return { ownerId: '', authRejected: true };
    }
    const uid = await verifyStudioFirebaseBearer(token);
    if (!uid) return { ownerId: '', authRejected: true };
    const fbOwner = `fb:${uid}`;
    if (res) {
      const isHttps =
        req.secure ||
        String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
      res.cookie(
        STUDIO_OWNER_COOKIE,
        signOwnerSessionCookie(fbOwner, 'studio_session', STUDIO_SESSION_TTL_MS),
        {
          httpOnly: true,
          secure: isHttps,
          sameSite: isHttps ? 'none' : 'lax',
          path: '/',
          maxAge: STUDIO_SESSION_TTL_MS,
        }
      );
    }
    return { ownerId: fbOwner };
  }
  const cookies = parseStudioCookies(req.headers.cookie);
  const existing = verifyOwnerSessionCookie(cookies[STUDIO_OWNER_COOKIE], 'studio_session');
  if (existing?.ownerId && isAccountScopedOwner(existing.ownerId)) {
    return { ownerId: existing.ownerId };
  }
  return { ownerId: '' };
}

export async function requireStudioAccountOwner(
  req: Request,
  res: Response
): Promise<string | null> {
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

function checkStudioRateLimit(key: string, maxPerMin = 60): boolean {
  const now = Date.now();
  if (studioRateBuckets.size > 5000) studioRateBuckets.clear();
  const bucket = studioRateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    studioRateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= maxPerMin) return false;
  bucket.count += 1;
  return true;
}

function isAllowedStudioOrigin(req: Request): boolean {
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

function guardStudioMutation(
  req: Request,
  res: Response,
  bucket = 'default',
  maxPerMin = 30
): boolean {
  if (!isAllowedStudioOrigin(req)) {
    res.status(403).json({ ok: false, error: 'Cross-origin studio request forbidden.' });
    return false;
  }
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  if (!checkStudioRateLimit(`${bucket}:${ip}`, maxPerMin)) {
    res.status(429).json({ ok: false, error: 'Too many studio requests. Wait a moment and retry.' });
    return false;
  }
  return true;
}

function decodeStudioFileName(raw: unknown, fallback = 'upload.mp4'): string | null {
  try {
    return sanitizeFileName(decodeURIComponent(String(raw || fallback)));
  } catch {
    return null;
  }
}

export function registerStudioRoutes(
  app: Express,
  deps: { runStructuredPlan: StudioStructuredPlanner }
): void {
  ensureStudioRoot();
  const cleanupTimer = setInterval(cleanupExpiredStudioJobs, 15 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  // 1. Provider readiness, pricing metadata & FFmpeg availability (auth + BYOK-scoped)
  app.get('/api/studio/providers', async (req: Request, res: Response) => {
    try {
      const ownerId = await requireStudioAccountOwner(req, res);
      if (!ownerId) return;
      const binaries = await checkMediaBinaries();
      const limits = getStudioLimits();
      const usage = getOrResetOwnerUsage(ownerId);
      res.json({
        ok: true,
        binaries,
        videoProviders: getVideoProvidersStatus(req),
        voiceProviders: getVoiceProvidersStatus(req),
        limits,
        dailyUsage: usage,
        costEstimatesSample: {
          veo31Fast5s: estimateVideoCost({
            provider: 'google_veo_31',
            model: 'veo-3.1-fast-generate-001',
            resolution: '720p',
            durationSec: 5,
          }),
          runway5s: estimateVideoCost({
            provider: 'runway',
            model: 'gen4_turbo',
            resolution: '720p',
            durationSec: 5,
          }),
          luma5s: estimateVideoCost({
            provider: 'luma',
            model: 'ray-2',
            resolution: '720p',
            durationSec: 5,
          }),
        },
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load studio providers.',
      });
    }
  });

  // 2. Cost estimate calculator (issues a short-lived server-signed approval quote token)
  app.post('/api/studio/estimate-cost', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'estimate', 30)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const provider = String(req.body?.provider || 'google_veo_31') as VideoProviderId;
    const model = String(req.body?.model || 'veo-3.1-fast-generate-001');
    const resolution = String(req.body?.resolution || '720p');
    const durationSec = Math.max(3, Math.min(15, Number(req.body?.durationSec || 5)));
    const sceneCount = Math.max(1, Math.min(12, Number(req.body?.sceneCount || 1)));
    const estimate = estimateVideoCost({ provider, model, resolution, durationSec, sceneCount });
    const limits = getStudioLimits();
    const maxUsd =
      typeof estimate.estimatedTotalUsd === 'number' && Number.isFinite(estimate.estimatedTotalUsd)
        ? estimate.estimatedTotalUsd
        : limits.maxSingleJobUsd;
    const approvalToken = issueStudioApprovalTokenForTest({
      ownerId,
      provider,
      model,
      resolution,
      durationSec,
      maxEstimatedUsd: Math.min(limits.maxSingleJobUsd, maxUsd),
    });
    res.json({
      ok: true,
      estimate,
      approvalToken,
      expiresInSec: Math.floor(STUDIO_APPROVAL_TTL_MS / 1000),
      limits,
      dailyUsage: getOrResetOwnerUsage(ownerId),
    });
  });

  // 3. AI Production Planner — reuses existing Jarvis AI provider router (no duplicate AI system)
  app.post('/api/studio/plan', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const idea = String(req.body?.idea || '').trim().slice(0, 2500);
    const mode = String(req.body?.mode || 'professional') as VideoProductionMode;
    const rawPlatforms = Array.isArray(req.body?.platforms) ? req.body.platforms : ['instagram', 'youtube'];
    const platforms = rawPlatforms
      .map((p: unknown) => String(p).toLowerCase().trim())
      .filter((p: string) =>
        ['instagram', 'youtube', 'facebook', 'linkedin', 'x', 'pinterest', 'threads', 'work'].includes(p)
      )
      .slice(0, 8);
    const targetPlatforms = platforms.length > 0 ? platforms : ['instagram', 'youtube'];
    const aspectRatio = (['9:16', '16:9', '1:1'].includes(String(req.body?.aspectRatio))
      ? String(req.body.aspectRatio)
      : '9:16') as StudioAspectRatio;
    const sceneCount = Math.max(2, Math.min(8, Number(req.body?.sceneCount || (mode === 'quick' ? 3 : mode === 'product_ad' ? 4 : 5))));

    if (!idea) {
      res.status(400).json({ ok: false, error: 'Please enter a video idea, brief, or source post.' });
      return;
    }

    const systemInstruction = `You are a senior creative director and social video producer inside J.A.R.V.I.S.
Return ONLY valid JSON with no markdown fences and no commentary.
Every scene prompt must be concrete, visual, cinematic, safe, and tailored for real AI video generation (Veo 3.1 / Runway / Luma).
Create distinct platform-specific variants tailored to each platform's style, hook length, caption tone, and hashtag norms.`;

    const prompt = `Create a complete video production plan and multi-platform social package for:
Idea / Brief: ${idea}
Production Mode: ${mode}
Target Aspect Ratio: ${aspectRatio}
Target Platforms: ${targetPlatforms.join(', ')}
Requested Scene Count: ${sceneCount}

Return JSON strictly matching this shape:
{
  "title": "short compelling project title",
  "brief": {
    "objective": "...",
    "targetAudience": "...",
    "tone": "...",
    "coreMessage": "...",
    "hookOptions": ["hook 1", "hook 2", "hook 3"],
    "fullScript": "...",
    "voiceoverScript": "...",
    "caption": "...",
    "title": "...",
    "description": "...",
    "hashtags": ["#tag1", "#tag2", "#tag3"],
    "thumbnailConcept": "...",
    "musicMood": "...",
    "editingPlan": "...",
    "subtitleDraft": "..."
  },
  "scenes": [
    {
      "title": "Scene 1 title",
      "durationSec": 5,
      "visualDescription": "what the viewer sees",
      "videoPrompt": "detailed motion/lighting/camera prompt for AI video model",
      "imagePrompt": "detailed still keyframe prompt for image-to-video",
      "voiceoverLine": "exact spoken line for this scene",
      "onScreenText": "short 3-6 word overlay text",
      "cameraNote": "e.g. slow dolly in, eye-level"
    }
  ],
  "platformVariants": [
    {
      "platform": "instagram",
      "format": "Reel",
      "title": "...",
      "hook": "...",
      "caption": "...",
      "description": "...",
      "hashtags": ["#..."],
      "callToAction": "...",
      "aspectRatio": "9:16",
      "thumbnailConcept": "..."
    }
  ]
}
Include one platformVariant object for EVERY platform in: ${targetPlatforms.join(', ')}.`;

    try {
      const outcome = await deps.runStructuredPlan(req, prompt, systemInstruction);
      const parsed = extractJsonObject(outcome.text);
      const rawScenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
      const scenes = rawScenes.slice(0, 8).map((sc: unknown, idx: number) => {
        const s = (sc && typeof sc === 'object' ? sc : {}) as Record<string, unknown>;
        return {
          id: `scene-${Date.now()}-${idx + 1}`,
          index: idx,
          title: String(s.title || `Scene ${idx + 1}`).slice(0, 100),
          durationSec: Math.max(3, Math.min(10, Math.round(Number(s.durationSec) || 5))),
          sourceType:
            mode === 'image_to_video'
              ? 'image_to_video'
              : mode === 'upload_enhance'
                ? 'uploaded_clip'
                : 'ai_video',
          visualDescription: String(s.visualDescription || '').slice(0, 800),
          videoPrompt: String(s.videoPrompt || s.visualDescription || '').slice(0, 1200),
          imagePrompt: String(s.imagePrompt || s.visualDescription || '').slice(0, 1000),
          voiceoverLine: String(s.voiceoverLine || '').slice(0, 600),
          onScreenText: String(s.onScreenText || '').slice(0, 120),
          cameraNote: String(s.cameraNote || '').slice(0, 160),
          approved: false,
          status: 'draft' as const,
        };
      });

      const subResult = buildDeterministicSubtitles(scenes);
      const briefRaw = (parsed.brief && typeof parsed.brief === 'object' ? parsed.brief : {}) as Record<string, unknown>;

      res.json({
        ok: true,
        plannerProvider: outcome.provider,
        plannerModel: outcome.model,
        title: String(parsed.title || idea.slice(0, 60)).slice(0, 120),
        brief: {
          objective: String(briefRaw.objective || ''),
          targetAudience: String(briefRaw.targetAudience || ''),
          tone: String(briefRaw.tone || ''),
          coreMessage: String(briefRaw.coreMessage || ''),
          hookOptions: Array.isArray(briefRaw.hookOptions)
            ? briefRaw.hookOptions.map((h) => String(h)).slice(0, 5)
            : [],
          fullScript: String(briefRaw.fullScript || ''),
          voiceoverScript: String(briefRaw.voiceoverScript || scenes.map((s) => s.voiceoverLine).filter(Boolean).join(' ')),
          caption: String(briefRaw.caption || ''),
          title: String(briefRaw.title || parsed.title || ''),
          description: String(briefRaw.description || ''),
          hashtags: Array.isArray(briefRaw.hashtags) ? briefRaw.hashtags.map((h) => String(h)).slice(0, 20) : [],
          thumbnailConcept: String(briefRaw.thumbnailConcept || ''),
          musicMood: String(briefRaw.musicMood || ''),
          editingPlan: String(briefRaw.editingPlan || ''),
          subtitleDraft: String(briefRaw.subtitleDraft || subResult.srt),
        },
        scenes,
        platformVariants: Array.isArray(parsed.platformVariants) ? parsed.platformVariants : [],
        subtitles: subResult,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to generate production plan.',
      });
    }
  });

  // 4. Upload local clips, images, logos, voiceovers, or licensed music into studio job dir (immutable source)
  app.post('/api/studio/assets/upload', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res)) return;
    cleanupExpiredStudioJobs();

    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_BYTES) {
      res.status(413).json({ ok: false, error: 'Asset exceeds the 260 MB studio upload limit.' });
      return;
    }

    const jobIdHeader = String(req.headers['x-studio-job-id'] || '').trim();
    const safeName = decodeStudioFileName(req.headers['x-file-name'], 'upload.mp4');
    if (!safeName) {
      res.status(400).json({ ok: false, error: 'Invalid URL encoding in X-File-Name header.' });
      return;
    }
    const ext = path.extname(safeName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      res.status(400).json({ ok: false, error: `Unsupported studio asset extension "${ext}".` });
      return;
    }

    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const job = getOrCreateStudioJob(ownerId, jobIdHeader || undefined);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Studio job not found for this user.' });
      return;
    }
    const targetName = `src-${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${safeName}`;
    const destPath = assertSafePath(path.join(job.dirPath, targetName), job.dirPath);

    let bytes = 0;
    let payloadTooLarge = false;
    try {
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > MAX_ASSET_BYTES) {
            payloadTooLarge = true;
            cb(new Error('Asset exceeds the 260 MB studio upload limit.'));
            return;
          }
          cb(null, chunk);
        },
      });
      await pipeline(req, limiter, fs.createWriteStream(destPath, { mode: 0o600 }));

      if (bytes <= 0) throw new Error('Uploaded file is empty.');
      try {
        fs.chmodSync(destPath, 0o444);
      } catch {
        // ignore if unsupported
      }

      const info = inferMimeFromExt(ext);
      const durationSec =
        info.kind === 'video' || info.kind === 'audio' ? await probeAudioDuration(destPath) : null;
      const sha256 = await computeSha256(destPath);
      const entry = registerStudioFile(job, destPath, safeName, info.mime, info.kind, sha256, true, durationSec);

      res.json({
        ok: true,
        jobId: job.jobId,
        fileId: entry.fileId,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        kind: entry.kind,
        sizeBytes: entry.sizeBytes,
        durationSec: entry.durationSec,
        downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(entry.fileId)}`,
      });
    } catch (err) {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {
        // ignore
      }
      if (!res.headersSent) {
        res.status(payloadTooLarge ? 413 : 400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Asset upload failed.',
        });
      }
    }
  });

  // 5. Generate storyboard keyframe reference image (paid confirmation + daily cap required)
  app.post('/api/studio/scene-image', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'scene_image', 10)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    if (req.body?.confirmed !== true) {
      res.status(400).json({ ok: false, error: 'Explicit confirmation required before generating an image.' });
      return;
    }
    const limits = getStudioLimits();
    const usage = getOrResetOwnerUsage(ownerId);
    if (usage.images >= limits.maxDailyImages) {
      res.status(429).json({
        ok: false,
        error: `Daily storyboard image limit reached (${limits.maxDailyImages}/day).`,
      });
      return;
    }
    const prompt = String(req.body?.prompt || '').trim().slice(0, 1500);
    const aspectRatio = (['9:16', '16:9', '1:1'].includes(String(req.body?.aspectRatio))
      ? String(req.body.aspectRatio)
      : '9:16') as StudioAspectRatio;
    const jobId = String(req.body?.jobId || '').trim();
    if (!prompt) {
      res.status(400).json({ ok: false, error: 'Image prompt is required.' });
      return;
    }

    const job = getOrCreateStudioJob(ownerId, jobId || undefined);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Studio job not found for this user.' });
      return;
    }

    try {
      const result = await generateStoryboardImage({ prompt, aspectRatio, req });
      usage.images += 1;
      const ext = result.mimeType.includes('jpeg') ? '.jpg' : '.png';
      const fileName = `keyframe-${Date.now()}${ext}`;
      const buf = Buffer.from(result.data, 'base64');
      const filePath = saveBufferSafely(job.dirPath, fileName, buf);
      const entry = registerStudioFile(
        job,
        filePath,
        fileName,
        result.mimeType,
        'image',
        await computeSha256(filePath),
        true
      );
      res.json({
        ok: true,
        jobId: job.jobId,
        fileId: entry.fileId,
        fileName: entry.fileName,
        mimeType: result.mimeType,
        model: result.model,
        previewDataUrl: `data:${result.mimeType};base64,${result.data}`,
        downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(entry.fileId)}`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Storyboard image generation failed.',
      });
    }
  });

  // 6. Generate real scene video clip (requires server-signed cost approval token + spending cap check)
  app.post('/api/studio/generate-scene', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'generate_scene', 5)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    if (req.body?.confirmed !== true || req.body?.costAcknowledged !== true) {
      res.status(400).json({
        ok: false,
        error: 'Explicit confirmation and cost acknowledgment are required before calling paid video APIs.',
      });
      return;
    }
    const provider = String(req.body?.provider || 'google_veo_31') as VideoProviderId;
    const model = String(req.body?.model || 'veo-3.1-fast-generate-001');
    const prompt = String(req.body?.prompt || '').trim().slice(0, 2000);
    const sceneId = String(req.body?.sceneId || '').trim();
    const studioJobId = String(req.body?.jobId || '').trim();
    const aspectRatio = (['9:16', '16:9', '1:1'].includes(String(req.body?.aspectRatio))
      ? String(req.body.aspectRatio)
      : '9:16') as StudioAspectRatio;
    const durationSec = Math.max(3, Math.min(15, Number(req.body?.durationSec || 5)));
    const resolution = (['540p', '720p', '1080p', '4k'].includes(String(req.body?.resolution))
      ? String(req.body.resolution)
      : '720p') as '540p' | '720p' | '1080p' | '4k';

    if (!prompt || !sceneId) {
      res.status(400).json({ ok: false, error: 'Scene ID and video prompt are required.' });
      return;
    }

    const costEstimate = estimateVideoCost({ provider, model, resolution, durationSec, sceneCount: 1 });
    const estUsd =
      typeof costEstimate.estimatedTotalUsd === 'number' && Number.isFinite(costEstimate.estimatedTotalUsd)
        ? costEstimate.estimatedTotalUsd
        : 0;
    const approvalCheck = verifyStudioApprovalToken({
      token: typeof req.body?.approvalToken === 'string' ? req.body.approvalToken : undefined,
      ownerId,
      provider,
      model,
      resolution,
      durationSec,
      estimatedUsd: estUsd,
    });
    if (!approvalCheck.ok) {
      res.status(403).json({
        ok: false,
        provider,
        model,
        costEstimate,
        error: approvalCheck.error,
      });
      return;
    }

    const limits = getStudioLimits();
    const usage = getOrResetOwnerUsage(ownerId);
    if (estUsd > limits.maxSingleJobUsd) {
      res.status(403).json({
        ok: false,
        error: `Estimated cost ($${estUsd.toFixed(2)}) exceeds single-job cap ($${limits.maxSingleJobUsd.toFixed(2)}).`,
      });
      return;
    }
    if (usage.videoClips >= limits.maxDailyVideoClips) {
      res.status(429).json({
        ok: false,
        error: `Daily video clip limit reached (${limits.maxDailyVideoClips}/day).`,
      });
      return;
    }
    if (usage.estimatedUsd + estUsd > limits.maxDailyUsd) {
      res.status(429).json({
        ok: false,
        error: `Daily studio spend cap reached ($${limits.maxDailyUsd.toFixed(2)}/day).`,
      });
      return;
    }

    const job = getOrCreateStudioJob(ownerId, studioJobId || undefined);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Studio job not found for this user.' });
      return;
    }

    // Optional image-to-video source from studio job file
    let imageBase64: string | undefined;
    let imageMimeType: string | undefined;
    const imageFileId = String(req.body?.imageFileId || '').trim();
    if (imageFileId && SAFE_ID_RE.test(imageFileId)) {
      const imgEntry = job.files.get(imageFileId);
      if (imgEntry && imgEntry.kind === 'image' && fs.existsSync(imgEntry.filePath)) {
        imageBase64 = fs.readFileSync(imgEntry.filePath).toString('base64');
        imageMimeType = imgEntry.mimeType;
      }
    }

    try {
      const handle = await startVideoGeneration({
        provider,
        model,
        prompt,
        aspectRatio,
        durationSec,
        resolution,
        imageBase64,
        imageMimeType,
        req,
      });

      usage.videoClips += 1;
      usage.estimatedUsd = Number((usage.estimatedUsd + estUsd).toFixed(4));

      const genJobId = makeId('gen');

      // Synchronous completion (e.g. Gemini Omni Flash Interactions API)
      if (handle.status === 'succeeded' && handle.videoBuffer) {
        const fileName = `scene-${sanitizeFileName(sceneId)}-${Date.now().toString().slice(-5)}.mp4`;
        const filePath = saveBufferSafely(job.dirPath, fileName, handle.videoBuffer);
        const probe = await inspectMediaFile(filePath, fileName);
        if (!probe.integrity.ok || !probe.hasVideoStream) {
          throw new Error('Generated video returned by provider failed FFprobe integrity verification.');
        }
        const entry = registerStudioFile(
          job,
          filePath,
          fileName,
          handle.mimeType || 'video/mp4',
          'video',
          await computeSha256(filePath),
          true,
          probe.durationSec
        );
        const outputUrl = `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(entry.fileId)}`;
        generationJobs.set(genJobId, {
          genJobId,
          ownerId,
          studioJobId: job.jobId,
          sceneId,
          provider: handle.provider,
          model: handle.model,
          generationId: handle.generationId,
          status: 'succeeded',
          outputFileId: entry.fileId,
          outputFileName: entry.fileName,
          outputUrl,
          outputMimeType: entry.mimeType,
          outputDurationSec: probe.durationSec,
          createdAtMs: Date.now(),
        });
        res.json({
          ok: true,
          genJobId,
          jobId: job.jobId,
          sceneId,
          provider: handle.provider,
          model: handle.model,
          generationId: handle.generationId,
          status: 'succeeded',
          outputFileId: entry.fileId,
          outputFileName: entry.fileName,
          outputUrl,
          outputMimeType: entry.mimeType,
          outputDurationSec: probe.durationSec,
          costEstimate,
        });
        return;
      }

      // Async long-running operation (Veo 3.1, Runway, Luma)
      generationJobs.set(genJobId, {
        genJobId,
        ownerId,
        studioJobId: job.jobId,
        sceneId,
        provider: handle.provider,
        model: handle.model,
        generationId: handle.generationId,
        operationName: handle.operationName,
        status: 'generating',
        createdAtMs: Date.now(),
      });

      res.json({
        ok: true,
        genJobId,
        jobId: job.jobId,
        sceneId,
        provider: handle.provider,
        model: handle.model,
        generationId: handle.generationId,
        operationName: handle.operationName,
        status: 'generating',
        costEstimate,
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        provider,
        model,
        costEstimate,
        error: err instanceof Error ? err.message : 'Video generation request failed.',
      });
    }
  });

  // 7. Poll async video generation job (owner-verified)
  app.get('/api/studio/generations/:genJobId', async (req: Request, res: Response) => {
    const genJobId = String(req.params.genJobId || '');
    if (!SAFE_ID_RE.test(genJobId)) {
      res.status(400).json({ ok: false, error: 'Invalid generation job ID.' });
      return;
    }
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const rec = generationJobs.get(genJobId);
    if (!rec || rec.ownerId !== ownerId) {
      res.status(404).json({ ok: false, error: 'Generation job not found or expired.' });
      return;
    }
    if (rec.status === 'succeeded' || rec.status === 'failed' || rec.status === 'cancelled') {
      res.json({ ok: true, ...rec });
      return;
    }

    try {
      const poll = await pollVideoGeneration({
        provider: rec.provider,
        generationId: rec.generationId,
        operationName: rec.operationName,
        req,
      });
      if (poll.status === 'generating') {
        res.json({ ok: true, ...rec, status: 'generating' });
        return;
      }
      if (poll.status === 'failed') {
        rec.status = 'failed';
        rec.error = poll.error || 'Generation failed on provider.';
        res.json({ ok: true, ...rec });
        return;
      }
      if (poll.videoBuffer) {
        const job = getOrCreateStudioJob(ownerId, rec.studioJobId);
        if (!job) {
          rec.status = 'failed';
          rec.error = 'Studio job ownership mismatch.';
          res.status(404).json({ ok: false, ...rec });
          return;
        }
        const fileName = `scene-${sanitizeFileName(rec.sceneId)}-${Date.now().toString().slice(-5)}.mp4`;
        const filePath = saveBufferSafely(job.dirPath, fileName, poll.videoBuffer);
        const probe = await inspectMediaFile(filePath, fileName);
        if (!probe.integrity.ok || !probe.hasVideoStream) {
          rec.status = 'failed';
          rec.error = 'Downloaded video clip failed FFprobe verification.';
          res.json({ ok: true, ...rec });
          return;
        }
        const entry = registerStudioFile(
          job,
          filePath,
          fileName,
          poll.mimeType || 'video/mp4',
          'video',
          await computeSha256(filePath),
          true,
          probe.durationSec
        );
        rec.status = 'succeeded';
        rec.outputFileId = entry.fileId;
        rec.outputFileName = entry.fileName;
        rec.outputMimeType = entry.mimeType;
        rec.outputDurationSec = probe.durationSec;
        rec.outputUrl = `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(entry.fileId)}`;
        res.json({ ok: true, ...rec });
        return;
      }
      res.json({ ok: true, ...rec });
    } catch (err) {
      rec.status = 'failed';
      rec.error = err instanceof Error ? err.message : 'Failed to poll generation job.';
      res.json({ ok: true, ...rec });
    }
  });

  // 8. Voiceover narration generation (requires confirmation + voice ethics acknowledgment + daily cap)
  app.post('/api/studio/voiceover', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'voiceover', 10)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    if (req.body?.confirmed !== true || req.body?.permissionAcknowledged !== true) {
      res.status(400).json({
        ok: false,
        error: 'Confirm voice generation and acknowledge preset/authorized voice usage before proceeding.',
      });
      return;
    }
    const limits = getStudioLimits();
    const usage = getOrResetOwnerUsage(ownerId);
    if (usage.voiceovers >= limits.maxDailyVoiceovers) {
      res.status(429).json({
        ok: false,
        error: `Daily voiceover limit reached (${limits.maxDailyVoiceovers}/day).`,
      });
      return;
    }
    const provider = (String(req.body?.provider || 'gemini_tts') === 'elevenlabs'
      ? 'elevenlabs'
      : 'gemini_tts') as VoiceProviderId;
    const model = String(req.body?.model || 'gemini-3.8-flash-lite-tts');
    const voiceName = String(req.body?.voiceName || 'Charon');
    const script = String(req.body?.script || '').trim().slice(0, 4000);
    const style = String(req.body?.style || '').trim().slice(0, 240);
    const jobId = String(req.body?.jobId || '').trim();

    if (!script) {
      res.status(400).json({ ok: false, error: 'Voiceover script is required.' });
      return;
    }

    const job = getOrCreateStudioJob(ownerId, jobId || undefined);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Studio job not found for this user.' });
      return;
    }

    try {
      const out = await generateVoiceoverAudio({ provider, model, voiceName, script, style, req });
      usage.voiceovers += 1;
      const fileName = `voiceover-${Date.now()}${out.ext}`;
      const filePath = saveBufferSafely(job.dirPath, fileName, out.buffer);
      const durationSec = await probeAudioDuration(filePath);
      const entry = registerStudioFile(
        job,
        filePath,
        fileName,
        out.mimeType,
        'audio',
        await computeSha256(filePath),
        true,
        durationSec
      );
      res.json({
        ok: true,
        jobId: job.jobId,
        fileId: entry.fileId,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        durationSec,
        provider: out.provider,
        model: out.model,
        voiceName,
        downloadUrl: `/api/studio/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(entry.fileId)}`,
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Voiceover generation failed.',
      });
    }
  });

  // 9. Deterministic subtitles generator
  app.post('/api/studio/subtitles', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'subtitles', 30)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const scenes = Array.isArray(req.body?.scenes) ? req.body.scenes : [];
    const result = buildDeterministicSubtitles(scenes);
    res.json({ ok: true, ...result });
  });

  // 10. Deterministic FFmpeg multi-scene assembly & multi-aspect export (owner-isolated + bounded)
  app.post('/api/studio/assemble', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'assemble', 10)) return;
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    if (req.body?.confirmed !== true) {
      res.status(400).json({
        ok: false,
        error: 'Explicit confirmation required before assembling the final video.',
      });
      return;
    }

    const jobId = String(req.body?.jobId || '').trim();
    const job = getOrCreateStudioJob(ownerId, jobId || undefined);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Studio job not found for this user.' });
      return;
    }
    const rawAspects = Array.isArray(req.body?.exportAspectRatios) ? req.body.exportAspectRatios : ['9:16'];
    const exportAspectRatios = rawAspects
      .filter((a: unknown): a is StudioAspectRatio => a === '9:16' || a === '16:9' || a === '1:1')
      .slice(0, MAX_ASSEMBLY_EXPORTS);
    const targetAspects: StudioAspectRatio[] = exportAspectRatios.length > 0 ? Array.from(new Set(exportAspectRatios)) : ['9:16'];
    const transitionMode = (['none', 'fade', 'xfade'].includes(String(req.body?.transitionMode))
      ? String(req.body.transitionMode)
      : 'fade') as StudioTransitionMode;

    const rawSegments = Array.isArray(req.body?.segments) ? req.body.segments : [];
    if (rawSegments.length > MAX_ASSEMBLY_SEGMENTS) {
      res.status(400).json({ ok: false, error: `Maximum ${MAX_ASSEMBLY_SEGMENTS} segments allowed per assembly.` });
      return;
    }
    const segments: AssemblySegmentInput[] = [];
    for (const rawSeg of rawSegments) {
      if (!rawSeg || typeof rawSeg !== 'object') continue;
      const s = rawSeg as Record<string, unknown>;
      const type =
        s.type === 'video' || s.type === 'image' || s.type === 'title_card'
          ? s.type
          : 'title_card';
      let filePath: string | undefined;
      if (typeof s.fileId === 'string' && SAFE_ID_RE.test(s.fileId)) {
        const entry = job.files.get(s.fileId);
        if (entry && fs.existsSync(entry.filePath)) {
          filePath = entry.filePath;
        }
      }
      segments.push({
        type: filePath ? type : 'title_card',
        filePath,
        titleText: typeof s.titleText === 'string' ? s.titleText : undefined,
        onScreenText: typeof s.onScreenText === 'string' ? s.onScreenText : undefined,
        durationSec: Math.max(1.5, Math.min(30, Number(s.durationSec) || 5)),
      });
    }

    if (segments.length === 0) {
      res.status(400).json({ ok: false, error: 'Add at least one clip, image, or title card to assemble.' });
      return;
    }

    const resolveOptionalFile = (fileIdRaw: unknown, kind: StudioFileEntry['kind']): string | null => {
      if (typeof fileIdRaw !== 'string' || !SAFE_ID_RE.test(fileIdRaw)) return null;
      const entry = job.files.get(fileIdRaw);
      if (!entry || entry.kind !== kind || !fs.existsSync(entry.filePath)) return null;
      return entry.filePath;
    };

    const voiceoverPath = resolveOptionalFile(req.body?.voiceoverFileId, 'audio');
    const musicPath = resolveOptionalFile(req.body?.musicFileId, 'audio');
    const logoPath = resolveOptionalFile(req.body?.logoFileId, 'image');
    const rawSubtitleText = typeof req.body?.subtitleText === 'string' ? req.body.subtitleText : null;
    if (rawSubtitleText && Buffer.byteLength(rawSubtitleText, 'utf8') > MAX_SUBTITLE_BYTES) {
      res.status(400).json({ ok: false, error: 'Subtitle text exceeds the 256 KB limit.' });
      return;
    }
    const subtitleText = rawSubtitleText;
    const subtitleFormat = req.body?.subtitleFormat === 'vtt' ? 'vtt' : 'srt';
    const burnSubtitles = req.body?.burnSubtitles === true;
    const musicVolume = Number(req.body?.musicVolume ?? 0.16);
    const outputStem = String(req.body?.title || 'jarvis-studio-video');

    try {
      const exports: StudioAssemblyExport[] = [];
      for (const ratio of targetAspects) {
        const exp = await assembleStudioVideo({
          job,
          aspectRatio: ratio,
          segments,
          transitionMode,
          voiceoverPath,
          musicPath,
          musicVolume,
          logoPath,
          subtitleText,
          subtitleFormat,
          burnSubtitles,
          outputStem,
        });
        exports.push(exp);
      }

      res.json({
        ok: true,
        jobId: job.jobId,
        exports,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Video assembly failed.',
      });
    }
  });

  // 11. Safe file preview / download stream (owner-verified + HTTP 206 Range support)
  app.get('/api/studio/jobs/:jobId/files/:fileId', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    const fileId = String(req.params.fileId || '');
    if (!SAFE_ID_RE.test(jobId) || !SAFE_ID_RE.test(fileId)) {
      res.status(400).json({ ok: false, error: 'Invalid identifier.' });
      return;
    }
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const job = studioJobs.get(jobId);
    const entry = job?.files.get(fileId);
    if (!job || !entry || !fs.existsSync(entry.filePath) || job.ownerId !== ownerId) {
      res.status(404).json({ ok: false, error: 'Studio file not found or expired.' });
      return;
    }
    try {
      const safe = assertSafePath(entry.filePath, job.dirPath);
      res.setHeader('Content-Type', entry.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFileName(entry.fileName)}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(safe);
    } catch {
      res.status(403).json({ ok: false, error: 'Access denied.' });
    }
  });

  // 12. Cleanup ephemeral studio job (owner-verified)
  app.delete('/api/studio/jobs/:jobId', async (req: Request, res: Response) => {
    if (!guardStudioMutation(req, res, 'delete', 20)) return;
    const jobId = String(req.params.jobId || '');
    if (!SAFE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'Invalid job ID.' });
      return;
    }
    const ownerId = await requireStudioAccountOwner(req, res);
    if (!ownerId) return;
    const job = studioJobs.get(jobId);
    if (job && job.ownerId === ownerId) {
      studioJobs.delete(jobId);
      try {
        fs.rmSync(job.dirPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    res.json({ ok: true });
  });
}
