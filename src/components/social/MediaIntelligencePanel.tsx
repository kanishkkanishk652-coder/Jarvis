import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { getWebAuthHeaders } from '../../lib/firebase';
import { isProtectedJarvisMediaUrl } from '../../lib/authenticatedMedia';
import { getLocalMediaBlob } from '../../lib/mediaStorage';
import {
  evaluateMediaCompatibility,
  PLATFORM_CAPABILITY_PROFILES,
  type CompatibilityStatus,
  type FfprobeVideoReport,
  type PlatformCompatibilityReport,
} from '../../lib/platformCapabilities';
import { SOCIAL_PLATFORMS } from '../../lib/socialFoundation';
import type { MediaAsset, MediaAssetRole, SocialPlatform } from '../../types/jarvis';
import {
  AuthenticatedDownloadButton,
  AuthenticatedImage,
  AuthenticatedVideo,
} from './AuthenticatedMedia';
import { formatFileSize } from './socialMeta';

interface MediaIntelligencePanelProps {
  userId?: string | null;
  isLocalDevUser?: boolean;
  sourceAsset?: MediaAsset | null;
  onSaveDerivative?: (params: {
    file: File;
    role: MediaAssetRole;
    parentAssetId: string;
    workItemId?: string;
  }) => Promise<void>;
  onClearSourceAsset?: () => void;
}

interface BinariesStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  error?: string;
}

interface CropPreviewState {
  sourceDims: { width: number; height: number };
  targetDims: { width: number; height: number };
  cropBox: {
    xPct: number;
    yPct: number;
    widthPct: number;
    heightPct: number;
    croppedPercent: number;
  };
  previewDataUrl: string;
}

interface ProcessResultState {
  outputId: string;
  outputFileName: string;
  downloadUrl: string;
  thumbnail: {
    outputId: string;
    fileName: string;
    sizeBytes: number;
    downloadUrl: string;
  } | null;
  verifiedInspection: FfprobeVideoReport;
  sourceChecksumBefore: string;
  sourceChecksumAfter: string;
  sourcePreserved: boolean;
  compatibilityAfter: PlatformCompatibilityReport[];
  commandSummary: string;
}

const STATUS_META: Record<
  CompatibilityStatus,
  { label: string; tone: string }
> = {
  compatible: { label: 'Compatible', tone: 'text-secondary' },
  compatible_with_warnings: { label: 'Compatible with warnings', tone: 'text-primary' },
  conversion_required: { label: 'Conversion required', tone: 'text-primary' },
  unsupported: { label: 'Unsupported', tone: 'text-error' },
  manual_publishing_required: { label: 'Manual publishing required', tone: 'text-tertiary' },
};

const RESOLUTION_OPTIONS = [
  { value: 'original', label: 'Keep original' },
  { value: '1080p_fit', label: 'Fit within 1080p (preserve aspect)' },
  { value: '720p_fit', label: 'Fit within 720p (preserve aspect)' },
  { value: '1080x1920', label: '1080 × 1920 (9:16 Vertical)' },
  { value: '1920x1080', label: '1920 × 1080 (16:9 Landscape)' },
  { value: '1080x1080', label: '1080 × 1080 (1:1 Square)' },
  { value: '1080x1350', label: '1080 × 1350 (4:5 Portrait)' },
  { value: '1280x720', label: '1280 × 720 (16:9 HD)' },
  { value: '720x1280', label: '720 × 1280 (9:16 HD)' },
] as const;

export function MediaIntelligencePanel({
  sourceAsset,
  onSaveDerivative,
  onClearSourceAsset,
}: MediaIntelligencePanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const subInputRef = useRef<HTMLInputElement | null>(null);

  const [binaries, setBinaries] = useState<BinariesStatus | null>(null);
  const [profileVersion, setProfileVersion] = useState<string>('');
  const [selectedPlatforms, setSelectedPlatforms] = useState<SocialPlatform[]>([
    ...SOCIAL_PLATFORMS,
  ]);
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [sourceSha256, setSourceSha256] = useState<string | null>(null);
  const [inspection, setInspection] = useState<FfprobeVideoReport | null>(null);
  const [reports, setReports] = useState<PlatformCompatibilityReport[]>([]);

  // Conversion options
  const [videoCodec, setVideoCodec] = useState<'h264' | 'hevc' | 'copy'>('h264');
  const [audioMode, setAudioMode] = useState<
    'aac_128' | 'aac_192' | 'mp3_192' | 'opus_128' | 'copy' | 'remove'
  >('aac_128');
  const [targetResolution, setTargetResolution] =
    useState<(typeof RESOLUTION_OPTIONS)[number]['value']>('original');
  const [aspectMode, setAspectMode] = useState<'keep' | 'pad' | 'crop'>('pad');
  const [fps, setFps] = useState<'original' | '24' | '25' | '30' | '50' | '60'>('original');
  const [videoBitrateKbps, setVideoBitrateKbps] = useState<string>('');
  const [extractThumbnail, setExtractThumbnail] = useState(true);
  const [thumbnailTimestampSec, setThumbnailTimestampSec] = useState('0.5');
  const [subtitleText, setSubtitleText] = useState('');
  const [subtitleFormat, setSubtitleFormat] = useState<'srt' | 'vtt'>('srt');
  const [subtitleFileName, setSubtitleFileName] = useState('');

  // Crop preview & confirmation
  const [cropPreview, setCropPreview] = useState<CropPreviewState | null>(null);
  const [loadingCropPreview, setLoadingCropPreview] = useState(false);
  const [cropConfirmed, setCropConfirmed] = useState(false);
  const [showConfirmStep, setShowConfirmStep] = useState(false);

  // Processing state
  const [processing, setProcessing] = useState(false);
  const [processError, setProcessError] = useState<string | null>(null);
  const [processResult, setProcessResult] = useState<ProcessResultState | null>(null);
  const [savingDerivative, setSavingDerivative] = useState(false);
  const [derivativeSavedNote, setDerivativeSavedNote] = useState<string | null>(null);

  // Fetch real FFmpeg / FFprobe capability status
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const headers = await getWebAuthHeaders();
        const r = await fetch('/api/media/capabilities', {
          cache: 'no-store',
          headers,
          credentials: 'include',
        });
        const data = await r.json();
        if (!active) return;
        if (data?.binaries) setBinaries(data.binaries);
        if (data?.profileVersion) setProfileVersion(String(data.profileVersion));
      } catch (err) {
        if (!active) return;
        setBinaries({
          ffmpegAvailable: false,
          ffprobeAvailable: false,
          ffmpegVersion: null,
          ffprobeVersion: null,
          error: err instanceof Error ? err.message : 'Unable to reach media engine endpoint.',
        });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Re-evaluate compatibility locally whenever selected platforms change
  useEffect(() => {
    if (!inspection) return;
    setReports(evaluateMediaCompatibility(inspection, selectedPlatforms));
  }, [inspection, selectedPlatforms]);

  // Cleanup ephemeral server job on unmount or new job
  const cleanupJob = async (id: string | null) => {
    if (!id) return;
    const headers = await getWebAuthHeaders();
    await fetch(`/api/media/jobs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers,
      credentials: 'include',
    }).catch(() => {});
  };

  const inspectFileBlob = async (blob: Blob, fileName: string) => {
    setInspecting(true);
    setInspectError(null);
    setProcessResult(null);
    setProcessError(null);
    setCropPreview(null);
    setCropConfirmed(false);
    setShowConfirmStep(false);
    setDerivativeSavedNote(null);

    if (jobId) void cleanupJob(jobId);

    try {
      const inspectHeaders = await getWebAuthHeaders({
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(fileName),
        'X-Target-Platforms': selectedPlatforms.join(','),
      });
      const res = await fetch('/api/media/inspect', {
        method: 'POST',
        headers: inspectHeaders,
        credentials: 'include',
        body: blob,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Inspection failed (HTTP ${res.status}).`);
      }
      setJobId(data.jobId);
      setSourceSha256(data.sourceSha256);
      setInspection(data.inspection);
      setReports(evaluateMediaCompatibility(data.inspection, selectedPlatforms));
      if (data.binaries) setBinaries(data.binaries);
    } catch (err) {
      setInspection(null);
      setReports([]);
      setJobId(null);
      setInspectError(err instanceof Error ? err.message : 'FFprobe inspection failed.');
    } finally {
      setInspecting(false);
    }
  };

  // Auto-inspect when user clicks "Inspect & Convert" on a Media Library video asset
  useEffect(() => {
    if (!sourceAsset || sourceAsset.kind !== 'video') return;
    let active = true;
    (async () => {
      try {
        let blob: Blob | null = null;
        if (sourceAsset.storage === 'local_indexeddb' && sourceAsset.localKey) {
          blob = await getLocalMediaBlob(sourceAsset.localKey);
        } else if (sourceAsset.downloadUrl) {
          const r = isProtectedJarvisMediaUrl(sourceAsset.downloadUrl)
            ? await fetch(sourceAsset.downloadUrl, {
                headers: await getWebAuthHeaders(),
                credentials: 'include',
              })
            : await fetch(sourceAsset.downloadUrl);
          if (!r.ok) throw new Error(`Failed to fetch source video (HTTP ${r.status}).`);
          blob = await r.blob();
        }
        if (!active) return;
        if (!blob) {
          setInspectError('Could not load source video blob for FFprobe inspection.');
          return;
        }
        await inspectFileBlob(blob, sourceAsset.fileName);
      } catch (err) {
        if (active) {
          setInspectError(
            err instanceof Error ? err.message : 'Could not load video for inspection.'
          );
        }
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceAsset?.id]);

  const handleFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void inspectFileBlob(file, file.name);
  };

  const handleSubtitlePick = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const ext = file.name.toLowerCase().endsWith('.vtt') ? 'vtt' : 'srt';
    const text = await file.text();
    setSubtitleFormat(ext);
    setSubtitleFileName(file.name);
    setSubtitleText(text);
  };

  const togglePlatform = (p: SocialPlatform) => {
    setSelectedPlatforms((prev) =>
      prev.includes(p)
        ? prev.length > 1
          ? prev.filter((x) => x !== p)
          : prev
        : [...prev, p]
    );
  };

  const handleLoadCropPreview = async () => {
    if (!jobId || targetResolution === 'original') return;
    setLoadingCropPreview(true);
    setProcessError(null);
    setCropConfirmed(false);
    try {
      const cropHeaders = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/media/crop-preview', {
        method: 'POST',
        headers: cropHeaders,
        credentials: 'include',
        body: JSON.stringify({
          jobId,
          targetResolution,
          timestampSec: Number(thumbnailTimestampSec) || 0.5,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Could not generate crop preview.');
      }
      setCropPreview({
        sourceDims: data.sourceDims,
        targetDims: data.targetDims,
        cropBox: data.cropBox,
        previewDataUrl: data.previewDataUrl,
      });
    } catch (err) {
      setProcessError(err instanceof Error ? err.message : 'Crop preview failed.');
    } finally {
      setLoadingCropPreview(false);
    }
  };

  const estimatedSizeBytes = useMemo(() => {
    if (!inspection?.durationSec) return null;
    if (videoCodec === 'copy' && audioMode === 'copy') return inspection.fileSizeBytes;
    const vKbps =
      videoBitrateKbps.trim()
        ? Number(videoBitrateKbps)
        : inspection.videoBitrateKbps
          ? Math.min(inspection.videoBitrateKbps, 8000)
          : 4000;
    const aKbps =
      audioMode === 'remove'
        ? 0
        : audioMode === 'aac_192' || audioMode === 'mp3_192'
          ? 192
          : 128;
    if (!Number.isFinite(vKbps) || vKbps <= 0) return null;
    return Math.round(((vKbps + aKbps) * 1000 * inspection.durationSec) / 8);
  }, [audioMode, inspection, videoBitrateKbps, videoCodec]);

  const conversionReasons = useMemo(() => {
    const out: string[] = [];
    for (const r of reports) {
      for (const reason of r.recommendedConversion.reasons) {
        if (!out.includes(reason)) out.push(reason);
      }
    }
    if (subtitleFileName) out.push(`Embed soft subtitles from ${subtitleFileName}.`);
    if (extractThumbnail) out.push(`Extract JPEG thumbnail at ${thumbnailTimestampSec || '0.5'}s.`);
    if (out.length === 0) out.push('Optional transcode / normalization requested by user.');
    return out;
  }, [extractThumbnail, reports, subtitleFileName, thumbnailTimestampSec]);

  const handleConfirmProcess = async () => {
    if (!jobId) return;
    if (aspectMode === 'crop' && targetResolution !== 'original' && !cropConfirmed) {
      setProcessError('Preview the crop region and confirm cropping before processing.');
      return;
    }

    setProcessing(true);
    setProcessError(null);
    setProcessResult(null);
    setDerivativeSavedNote(null);

    try {
      const parsedBitrate = videoBitrateKbps.trim() ? Number(videoBitrateKbps) : null;
      const processHeaders = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/media/process', {
        method: 'POST',
        headers: processHeaders,
        credentials: 'include',
        body: JSON.stringify({
          jobId,
          confirmed: true,
          confirmCrop: aspectMode === 'crop' ? cropConfirmed : false,
          options: {
            videoCodec,
            audioMode,
            targetResolution,
            aspectMode,
            fps: fps === 'original' ? 'original' : Number(fps),
            videoBitrateKbps:
              parsedBitrate && Number.isFinite(parsedBitrate) ? parsedBitrate : null,
            extractThumbnail,
            thumbnailTimestampSec: Number(thumbnailTimestampSec) || 0.5,
            subtitleFormat: subtitleText ? subtitleFormat : undefined,
            subtitleText: subtitleText || undefined,
            targetPlatforms: selectedPlatforms,
          },
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Processing failed (HTTP ${res.status}).`);
      }
      setProcessResult({
        outputId: data.outputId,
        outputFileName: data.outputFileName,
        downloadUrl: data.downloadUrl,
        thumbnail: data.thumbnail,
        verifiedInspection: data.verifiedInspection,
        sourceChecksumBefore: data.sourceChecksumBefore,
        sourceChecksumAfter: data.sourceChecksumAfter,
        sourcePreserved: Boolean(data.sourcePreserved),
        compatibilityAfter: data.compatibilityAfter,
        commandSummary: data.commandSummary,
      });
      setShowConfirmStep(false);
    } catch (err) {
      setProcessError(err instanceof Error ? err.message : 'FFmpeg processing failed.');
    } finally {
      setProcessing(false);
    }
  };

  const handleSaveResultAsDerivative = async (kind: 'converted' | 'thumbnail') => {
    if (!processResult || !sourceAsset || !onSaveDerivative) return;
    setSavingDerivative(true);
    setDerivativeSavedNote(null);
    setProcessError(null);
    try {
      const target = kind === 'thumbnail' ? processResult.thumbnail : processResult;
      if (!target) return;
      const downloadHeaders = target.downloadUrl.startsWith('/api/')
        ? await getWebAuthHeaders()
        : undefined;
      const res = await fetch(
        target.downloadUrl,
        downloadHeaders ? { headers: downloadHeaders, credentials: 'include' } : undefined
      );
      if (!res.ok) throw new Error(`Failed to fetch verified output (HTTP ${res.status}).`);
      const blob = await res.blob();
      const fileName = kind === 'thumbnail' ? processResult.thumbnail!.fileName : processResult.outputFileName;
      const mimeType = kind === 'thumbnail' ? 'image/jpeg' : 'video/mp4';
      const file = new File([blob], fileName, { type: mimeType });
      await onSaveDerivative({
        file,
        role: kind,
        parentAssetId: sourceAsset.id,
        workItemId: sourceAsset.workItemId,
      });
      setDerivativeSavedNote(
        `Saved ${fileName} as a linked ${kind} derivative in your Media Library. Original file was not modified.`
      );
    } catch (err) {
      setProcessError(err instanceof Error ? err.message : 'Failed to save derivative.');
    } finally {
      setSavingDerivative(false);
    }
  };

  return (
    <div className="flex flex-col gap-5 rounded-xl bg-surface-container border border-outline-variant p-4 sm:p-5">
      {/* Header + Real Binary Status */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="font-headline text-[16px] leading-[22px] font-semibold text-on-surface">
            Video Intelligence &amp; FFmpeg Engine
          </h4>
          <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
            Inspect actual media streams with FFprobe, check compatibility against versioned platform profiles, and run optional FFmpeg conversions without overwriting originals.
          </p>
        </div>
        <div className="text-right font-mono text-[11px] shrink-0">
          {binaries === null ? (
            <span className="text-outline">Checking FFprobe/FFmpeg…</span>
          ) : binaries.ffprobeAvailable && binaries.ffmpegAvailable ? (
            <span className="text-secondary">
              FFprobe &amp; FFmpeg ready
              {profileVersion ? ` · Profiles ${profileVersion}` : ''}
            </span>
          ) : (
            <span className="text-error">Dependency unavailable</span>
          )}
        </div>
      </div>

      {binaries && (!binaries.ffprobeAvailable || !binaries.ffmpegAvailable) && (
        <div className="rounded-md bg-surface-container-lowest border border-error/60 p-3 font-body text-[12px] text-error" role="alert">
          {binaries.error || 'FFmpeg / FFprobe binaries were not found on this server.'}
        </div>
      )}

      {/* Source selector */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-container-lowest border border-outline-variant p-3.5">
        <div className="min-w-0">
          <p className="font-label text-[13px] font-semibold text-on-surface truncate">
            {sourceAsset
              ? `Inspecting library asset: ${sourceAsset.fileName}`
              : inspection
                ? `Inspecting: ${inspection.fileName}`
                : 'Select a video file to inspect with FFprobe'}
          </p>
          {sourceSha256 && (
            <p className="font-mono text-[11px] text-outline truncate">
              Source SHA-256: {sourceSha256.slice(0, 16)}… (locked read-only)
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".mp4,.mov,.m4v,.webm,.mkv,.avi,video/*"
            onChange={handleFilePick}
            className="sr-only"
          />
          <button
            type="button"
            disabled={inspecting || !binaries?.ffprobeAvailable}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary disabled:opacity-45 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              troubleshoot
            </span>
            <span>{inspecting ? 'Inspecting…' : 'Inspect video'}</span>
          </button>
          {sourceAsset && onClearSourceAsset && (
            <button
              type="button"
              onClick={onClearSourceAsset}
              className="px-2.5 py-1.5 font-label text-[12px] text-outline hover:text-on-surface cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {inspectError && (
        <p className="font-body text-[12px] text-error" role="alert">
          {inspectError}
        </p>
      )}

      {/* Real FFprobe Inspection Report */}
      {inspection && (
        <>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h5 className="font-title text-[14px] font-semibold text-on-surface">
                FFprobe Technical Report
              </h5>
              <span
                className={`font-mono text-[11px] ${
                  inspection.integrity.ok ? 'text-secondary' : 'text-error'
                }`}
              >
                Integrity: {inspection.integrity.ok ? 'Passed' : 'Failed'}
              </span>
            </div>
            <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-2.5 rounded-lg bg-surface-container-lowest border border-outline-variant p-4 text-[12px]">
              {[
                ['Container', inspection.container],
                ['Video codec', inspection.videoCodec ?? 'None'],
                ['Audio codec', inspection.audioCodec ?? 'None'],
                [
                  'Dimensions',
                  inspection.width && inspection.height
                    ? `${inspection.width}×${inspection.height}`
                    : '—',
                ],
                ['Aspect ratio', inspection.aspectRatioLabel ?? '—'],
                [
                  'Frame rate',
                  inspection.frameRate !== null ? `${inspection.frameRate} fps` : '—',
                ],
                [
                  'Duration',
                  inspection.durationSec !== null ? `${inspection.durationSec.toFixed(2)}s` : '—',
                ],
                [
                  'Video bitrate',
                  inspection.videoBitrateKbps !== null
                    ? `${inspection.videoBitrateKbps} kbps`
                    : '—',
                ],
                [
                  'Audio bitrate',
                  inspection.audioBitrateKbps !== null
                    ? `${inspection.audioBitrateKbps} kbps`
                    : '—',
                ],
                [
                  'Sample rate',
                  inspection.audioSampleRateHz !== null
                    ? `${inspection.audioSampleRateHz} Hz`
                    : '—',
                ],
                [
                  'Audio channels',
                  inspection.audioChannels !== null ? String(inspection.audioChannels) : '—',
                ],
                ['Rotation', `${inspection.rotationDeg}°`],
                ['Audio stream', inspection.hasAudioStream ? 'Present' : 'Absent'],
                [
                  'Subtitle streams',
                  inspection.hasSubtitleStream
                    ? `Present (${inspection.subtitleCount})`
                    : 'None',
                ],
                ['Pixel format', inspection.pixFmt ?? '—'],
                ['File size', formatFileSize(inspection.fileSizeBytes)],
              ].map(([label, val]) => (
                <div key={label}>
                  <dt className="font-mono text-[11px] text-outline">{label}</dt>
                  <dd className="font-body text-on-surface tabular-nums break-all">{val}</dd>
                </div>
              ))}
            </dl>
            {inspection.integrity.errors.length > 0 && (
              <p className="font-body text-[12px] text-error" role="alert">
                {inspection.integrity.errors.join(' · ')}
              </p>
            )}
          </div>

          {/* Platform selector & compatibility report */}
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="font-title text-[14px] font-semibold text-on-surface">
                Platform Compatibility Report
              </h5>
              <div className="flex flex-wrap gap-1.5">
                {SOCIAL_PLATFORMS.map((p) => {
                  const active = selectedPlatforms.includes(p);
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => togglePlatform(p)}
                      className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold border cursor-pointer ${
                        active
                          ? 'bg-surface-container-high border-primary text-primary'
                          : 'bg-surface-container-lowest border-outline-variant text-outline hover:text-on-surface'
                      }`}
                    >
                      {PLATFORM_CAPABILITY_PROFILES[p].label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="divide-y divide-outline-variant/60 rounded-lg bg-surface-container-lowest border border-outline-variant">
              {reports.map((rep) => {
                const st = STATUS_META[rep.status];
                return (
                  <div key={rep.platform} className="p-3.5 flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-label text-[13px] font-semibold text-on-surface">
                          {rep.label}
                        </span>
                        <span className="font-mono text-[11px] text-outline">
                          {rep.targetFormat} · {rep.profileVersion}
                        </span>
                      </div>
                      <span className={`font-mono text-[11px] font-semibold ${st.tone}`}>
                        {st.label}
                      </span>
                    </div>
                    {rep.blockers.map((b, i) => (
                      <p key={`b-${i}`} className="font-body text-[12px] text-error">
                        • {b}
                      </p>
                    ))}
                    {rep.reasons.map((r, i) => (
                      <p key={`r-${i}`} className="font-body text-[12px] text-on-surface-variant">
                        • {r}
                      </p>
                    ))}
                    {rep.warnings.map((w, i) => (
                      <p key={`w-${i}`} className="font-body text-[12px] text-primary">
                        • {w}
                      </p>
                    ))}
                    {rep.unknownConstraints.length > 0 && (
                      <details className="pt-0.5">
                        <summary className="font-mono text-[11px] text-outline cursor-pointer hover:text-on-surface">
                          {rep.unknownConstraints.length} unverified / tier-dependent constraint(s)
                        </summary>
                        <ul className="mt-1 pl-4 list-disc font-body text-[11px] text-outline space-y-0.5">
                          {rep.unknownConstraints.map((u, i) => (
                            <li key={i}>{u}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Optional FFmpeg Processing Controls */}
          <div className="flex flex-col gap-3 pt-2 border-t border-outline-variant/60">
            <h5 className="font-title text-[14px] font-semibold text-on-surface">
              Optional FFmpeg Conversion (Creates New Derivative — Original Untouched)
            </h5>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">Video codec</span>
                <select
                  value={videoCodec}
                  onChange={(e) => setVideoCodec(e.target.value as 'h264' | 'hevc' | 'copy')}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface"
                >
                  <option value="h264">H.264 (libx264, yuv420p, +faststart)</option>
                  <option value="hevc">HEVC / H.265 (libx265)</option>
                  <option value="copy">Stream copy (no re-encode)</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">Resolution</span>
                <select
                  value={targetResolution}
                  onChange={(e) => {
                    setTargetResolution(
                      e.target.value as (typeof RESOLUTION_OPTIONS)[number]['value']
                    );
                    setCropPreview(null);
                    setCropConfirmed(false);
                  }}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface"
                >
                  {RESOLUTION_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">Aspect adaptation</span>
                <select
                  value={aspectMode}
                  onChange={(e) => {
                    setAspectMode(e.target.value as 'keep' | 'pad' | 'crop');
                    setCropPreview(null);
                    setCropConfirmed(false);
                  }}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface"
                >
                  <option value="pad">Pad / Letterbox (safe, no crop/stretch)</option>
                  <option value="keep">Fit inside bounds (exact aspect)</option>
                  <option value="crop">Center crop (requires preview &amp; confirm)</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">Frame rate</span>
                <select
                  value={fps}
                  onChange={(e) =>
                    setFps(e.target.value as 'original' | '24' | '25' | '30' | '50' | '60')
                  }
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface"
                >
                  <option value="original">Keep original</option>
                  <option value="24">24 fps</option>
                  <option value="25">25 fps</option>
                  <option value="30">30 fps</option>
                  <option value="50">50 fps</option>
                  <option value="60">60 fps</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">
                  Video bitrate cap (kbps, optional)
                </span>
                <input
                  type="number"
                  min={500}
                  max={50000}
                  step={500}
                  placeholder="Auto (CRF quality)"
                  value={videoBitrateKbps}
                  onChange={(e) => setVideoBitrateKbps(e.target.value)}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface placeholder:text-outline"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-outline">Audio conversion</span>
                <select
                  value={audioMode}
                  onChange={(e) =>
                    setAudioMode(
                      e.target.value as
                        | 'aac_128'
                        | 'aac_192'
                        | 'mp3_192'
                        | 'opus_128'
                        | 'copy'
                        | 'remove'
                    )
                  }
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface"
                >
                  <option value="aac_128">AAC 48 kHz Stereo (128 kbps)</option>
                  <option value="aac_192">AAC 48 kHz Stereo (192 kbps)</option>
                  <option value="mp3_192">MP3 48 kHz Stereo (192 kbps)</option>
                  <option value="opus_128">Opus 48 kHz Stereo (128 kbps)</option>
                  <option value="copy">Copy audio stream</option>
                  <option value="remove">Remove audio</option>
                </select>
              </label>
            </div>

            {/* Thumbnail + subtitle options */}
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-2 font-body text-[12px] text-on-surface cursor-pointer">
                <input
                  type="checkbox"
                  checked={extractThumbnail}
                  onChange={(e) => setExtractThumbnail(e.target.checked)}
                />
                <span>Extract JPEG thumbnail at</span>
              </label>
              {extractThumbnail && (
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={thumbnailTimestampSec}
                  onChange={(e) => setThumbnailTimestampSec(e.target.value)}
                  className="w-20 rounded-md bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[12px] text-on-surface"
                />
              )}

              <input
                ref={subInputRef}
                type="file"
                accept=".srt,.vtt"
                onChange={(e) => void handleSubtitlePick(e)}
                className="sr-only"
              />
              <button
                type="button"
                onClick={() => subInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
              >
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  subtitles
                </span>
                <span>
                  {subtitleFileName ? `Subtitle: ${subtitleFileName}` : 'Embed .SRT / .VTT'}
                </span>
              </button>
              {subtitleFileName && (
                <button
                  type="button"
                  onClick={() => {
                    setSubtitleText('');
                    setSubtitleFileName('');
                  }}
                  className="font-label text-[11px] text-outline hover:text-error cursor-pointer"
                >
                  Remove
                </button>
              )}
            </div>

            {/* Mandatory crop preview when crop mode is selected */}
            {aspectMode === 'crop' && targetResolution !== 'original' && (
              <div className="rounded-lg bg-surface-container-lowest border border-primary/60 p-4 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-label text-[12px] font-semibold text-primary">
                    Crop preview required before cropping
                  </p>
                  <button
                    type="button"
                    disabled={loadingCropPreview}
                    onClick={() => void handleLoadCropPreview()}
                    className="px-3 py-1 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                  >
                    {loadingCropPreview ? 'Generating preview…' : 'Generate crop preview'}
                  </button>
                </div>

                {cropPreview && (
                  <div className="flex flex-col gap-2">
                    <div className="relative inline-block max-w-full self-start rounded-md overflow-hidden bg-black">
                      <img
                        src={cropPreview.previewDataUrl}
                        alt="Video crop preview"
                        className="max-h-[260px] w-auto block"
                      />
                      <div
                        className="absolute border-2 border-primary pointer-events-none"
                        style={{
                          left: `${cropPreview.cropBox.xPct}%`,
                          top: `${cropPreview.cropBox.yPct}%`,
                          width: `${cropPreview.cropBox.widthPct}%`,
                          height: `${cropPreview.cropBox.heightPct}%`,
                          boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)',
                        }}
                      />
                    </div>
                    <p className="font-mono text-[11px] text-on-surface-variant">
                      Cropping removes approximately {cropPreview.cropBox.croppedPercent}% of the frame ({cropPreview.sourceDims.width}×{cropPreview.sourceDims.height} → {cropPreview.targetDims.width}×{cropPreview.targetDims.height}).
                    </p>
                    <label className="inline-flex items-center gap-2 font-body text-[12px] text-on-surface cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cropConfirmed}
                        onChange={(e) => setCropConfirmed(e.target.checked)}
                      />
                      <span>I confirm cropping the highlighted region</span>
                    </label>
                  </div>
                )}
              </div>
            )}

            {/* Review & Confirmation Step */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!binaries?.ffmpegAvailable || processing}
                onClick={() => setShowConfirmStep(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:opacity-90 disabled:opacity-45 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  tune
                </span>
                <span>Review conversion plan</span>
              </button>
            </div>

            {showConfirmStep && (
              <div className="rounded-lg bg-surface-container-lowest border border-outline-variant p-4 flex flex-col gap-3">
                <h6 className="font-title text-[13px] font-semibold text-on-surface">
                  Confirm FFmpeg Processing
                </h6>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[12px]">
                  <div>
                    <p className="font-mono text-[11px] text-outline mb-1">Original (preserved untouched)</p>
                    <p className="font-body text-on-surface">
                      {inspection.container} · {inspection.videoCodec ?? 'none'} / {inspection.audioCodec ?? 'none'}
                    </p>
                    <p className="font-body text-on-surface-variant tabular-nums">
                      {inspection.displayWidth ?? inspection.width}×{inspection.displayHeight ?? inspection.height} · {inspection.frameRate ?? '—'} fps · {formatFileSize(inspection.fileSizeBytes)}
                    </p>
                  </div>
                  <div>
                    <p className="font-mono text-[11px] text-outline mb-1">Proposed derivative output</p>
                    <p className="font-body text-on-surface">
                      MP4 · {videoCodec === 'copy' ? 'copy' : videoCodec.toUpperCase()} / {audioMode}
                    </p>
                    <p className="font-body text-on-surface-variant tabular-nums">
                      {targetResolution} ({aspectMode}) · {fps === 'original' ? 'original fps' : `${fps} fps`}
                      {estimatedSizeBytes ? ` · est. ${formatFileSize(estimatedSizeBytes)}` : ''}
                    </p>
                  </div>
                </div>
                <ul className="list-disc pl-4 font-body text-[12px] text-on-surface-variant space-y-0.5">
                  {conversionReasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={processing}
                    onClick={() => void handleConfirmProcess()}
                    className="px-4 py-1.5 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer"
                  >
                    {processing ? 'Processing with FFmpeg…' : 'Confirm & Process Video'}
                  </button>
                  <button
                    type="button"
                    disabled={processing}
                    onClick={() => setShowConfirmStep(false)}
                    className="px-3 py-1.5 font-label text-[12px] text-outline hover:text-on-surface cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {processError && (
              <p className="font-body text-[12px] text-error" role="alert">
                {processError}
              </p>
            )}

            {/* Verified Output Result */}
            {processResult && (
              <div className="rounded-lg bg-surface-container-lowest border border-secondary/60 p-4 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h6 className="font-title text-[14px] font-semibold text-secondary">
                    Conversion Verified by FFprobe
                  </h6>
                  <span className="font-mono text-[11px] text-secondary">
                    Original preserved: {processResult.sourcePreserved ? 'YES (SHA-256 matched)' : 'NO'}
                  </span>
                </div>

                <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                  Output: {processResult.outputFileName} ·{' '}
                  {formatFileSize(processResult.verifiedInspection.fileSizeBytes)} ·{' '}
                  {processResult.verifiedInspection.videoCodec ?? 'none'} /{' '}
                  {processResult.verifiedInspection.audioCodec ?? 'none'} ·{' '}
                  {processResult.verifiedInspection.displayWidth}×
                  {processResult.verifiedInspection.displayHeight} ·{' '}
                  {processResult.verifiedInspection.durationSec?.toFixed(2)}s
                </p>

                <AuthenticatedVideo
                  src={processResult.downloadUrl}
                  controls
                  className="w-full max-h-[280px] rounded-md bg-black object-contain"
                />

                {processResult.thumbnail && (
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <AuthenticatedImage
                      src={processResult.thumbnail.downloadUrl}
                      alt="Extracted thumbnail"
                      className="w-28 h-20 rounded-md object-cover bg-black"
                    />
                    <div className="flex flex-col gap-1">
                      <p className="font-label text-[12px] font-semibold text-on-surface">
                        Extracted thumbnail ({formatFileSize(processResult.thumbnail.sizeBytes)})
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <AuthenticatedDownloadButton
                          url={processResult.thumbnail.downloadUrl}
                          fileName={processResult.thumbnail.fileName}
                          className="font-label text-[11px] font-semibold text-primary hover:underline"
                        >
                          Download thumbnail
                        </AuthenticatedDownloadButton>
                        {sourceAsset && onSaveDerivative && (
                          <button
                            type="button"
                            disabled={savingDerivative}
                            onClick={() => void handleSaveResultAsDerivative('thumbnail')}
                            className="font-label text-[11px] font-semibold text-secondary hover:underline cursor-pointer"
                          >
                            Save thumbnail as derivative
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <AuthenticatedDownloadButton
                    url={processResult.downloadUrl}
                    fileName={processResult.outputFileName}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary"
                  >
                    <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                      download
                    </span>
                    <span>Download verified MP4</span>
                  </AuthenticatedDownloadButton>
                  {sourceAsset && onSaveDerivative && (
                    <button
                      type="button"
                      disabled={savingDerivative}
                      onClick={() => void handleSaveResultAsDerivative('converted')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-secondary/20 border border-secondary font-label text-[12px] font-semibold text-secondary hover:bg-secondary/30 disabled:opacity-50 cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                        add_link
                      </span>
                      <span>
                        {savingDerivative ? 'Saving…' : 'Save as converted derivative'}
                      </span>
                    </button>
                  )}
                </div>

                {derivativeSavedNote && (
                  <p className="font-body text-[12px] text-secondary">{derivativeSavedNote}</p>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
