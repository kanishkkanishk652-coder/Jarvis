import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MediaAsset,
  MediaAssetRole,
  PlatformVariant,
  SocialPlatform,
  WorkItem,
  WorkPlatform,
  WorkStatus,
} from '../../types/jarvis';
import {
  PRODUCTION_MODES,
  type StudioAspectRatio,
  type StudioAssemblyExport,
  type StudioAudioTrackRef,
  type StudioCostEstimate,
  type StudioCreativeBrief,
  type StudioPlatformVariant,
  type StudioScene,
  type StudioTransitionMode,
  type VideoProductionMode,
  type VideoProviderId,
  type VideoProviderStatus,
  type VoiceProviderId,
  type VoiceProviderStatus,
} from '../../types/studio';
import { getStudioDraftStorageKey } from '../../lib/accountCleanup';
import {
  startFirebaseMediaUpload,
  startLocalMediaSave,
  validateMediaFile,
} from '../../lib/mediaStorage';
import {
  AuthenticatedAudio,
  AuthenticatedDownloadButton,
  AuthenticatedImage,
  AuthenticatedVideo,
} from './AuthenticatedMedia';
import { formatFileSize, SOCIAL_PLATFORM_META } from './socialMeta';

type StudioTabId = 'plan' | 'storyboard' | 'generate' | 'audio' | 'assemble';

async function getStudioAuthHeaders(
  extra?: Record<string, string>
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  try {
    const { auth } = await import('../../lib/firebase');
    const idToken = await auth?.currentUser?.getIdToken();
    if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
  } catch {
    // Fallback to HttpOnly session cookie in local dev
  }
  return headers;
}

// Draft keys are UID-namespaced via getStudioDraftStorageKey(userId).

const ALL_SOCIAL_PLATFORMS: SocialPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
];

const EMPTY_BRIEF: StudioCreativeBrief = {
  objective: '',
  targetAudience: '',
  tone: '',
  coreMessage: '',
  hookOptions: [],
  fullScript: '',
  voiceoverScript: '',
  caption: '',
  title: '',
  description: '',
  hashtags: [],
  thumbnailConcept: '',
  musicMood: '',
  editingPlan: '',
  subtitleDraft: '',
};

interface StudioBinaryStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion?: string | null;
  ffprobeVersion?: string | null;
  error?: string;
}

interface VideoProductionStudioProps {
  userId?: string | null;
  isLocalDevUser?: boolean;
  items: WorkItem[];
  onAssetUploaded?: (asset: MediaAsset) => Promise<void>;
  onCreateWorkItem: (payload: {
    platform: WorkPlatform;
    format: string;
    title: string;
    content: string;
    tags: string;
    status?: WorkStatus;
    platformVariants?: PlatformVariant[];
    thumbnailAssetId?: string;
    subtitleAssetId?: string;
    derivativeAssetIds?: string[];
  }) => void | Promise<void>;
  onOpenLibrary?: () => void;
  onOpenQueue?: () => void;
}

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function formatSec(sec?: number | null): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '—';
  return `${sec.toFixed(1)}s`;
}

function loadSavedDraft(storageKey: string): Partial<{
  title: string;
  idea: string;
  mode: VideoProductionMode;
  targetPlatforms: SocialPlatform[];
  primaryAspectRatio: StudioAspectRatio;
  exportAspectRatios: StudioAspectRatio[];
  brief: StudioCreativeBrief;
  scenes: StudioScene[];
  platformVariants: StudioPlatformVariant[];
  selectedVideoProvider: VideoProviderId;
  selectedVideoModel: string;
  selectedVideoResolution: '540p' | '720p' | '1080p' | '4k';
  selectedVoiceProvider: VoiceProviderId;
  selectedVoiceModel: string;
  selectedVoiceName: string;
  voiceStyle: string;
  transitionMode: StudioTransitionMode;
  musicVolume: number;
  titleCardText: string;
  outroCardText: string;
  subtitleText: string;
  plannerProvider: string;
  plannerModel: string;
}> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function VideoProductionStudio({
  userId,
  isLocalDevUser = false,
  items,
  onAssetUploaded,
  onCreateWorkItem,
  onOpenLibrary,
  onOpenQueue,
}: VideoProductionStudioProps) {
  const studioDraftKey = getStudioDraftStorageKey(userId);
  const saved = useMemo(() => loadSavedDraft(studioDraftKey), [studioDraftKey]);

  const [studioTab, setStudioTab] = useState<StudioTabId>('plan');
  const [studioJobId, setStudioJobId] = useState<string>('');
  const [binaries, setBinaries] = useState<StudioBinaryStatus | null>(null);
  const [videoProviders, setVideoProviders] = useState<VideoProviderStatus[]>([]);
  const [voiceProviders, setVoiceProviders] = useState<VoiceProviderStatus[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);

  // Project state
  const [title, setTitle] = useState(saved?.title || '');
  const [idea, setIdea] = useState(saved?.idea || '');
  const [mode, setMode] = useState<VideoProductionMode>(saved?.mode || 'professional');
  const [targetPlatforms, setTargetPlatforms] = useState<SocialPlatform[]>(
    saved?.targetPlatforms?.length ? saved.targetPlatforms : ['instagram', 'youtube']
  );
  const [primaryAspectRatio, setPrimaryAspectRatio] = useState<StudioAspectRatio>(
    saved?.primaryAspectRatio || '9:16'
  );
  const [exportAspectRatios, setExportAspectRatios] = useState<StudioAspectRatio[]>(
    saved?.exportAspectRatios?.length ? saved.exportAspectRatios : ['9:16']
  );
  const [sceneCount, setSceneCount] = useState(4);
  const [brief, setBrief] = useState<StudioCreativeBrief>(saved?.brief || EMPTY_BRIEF);
  const [scenes, setScenes] = useState<StudioScene[]>(saved?.scenes || []);
  const [platformVariants, setPlatformVariants] = useState<StudioPlatformVariant[]>(
    saved?.platformVariants || []
  );
  const [plannerMeta, setPlannerMeta] = useState<{ provider: string; model: string } | null>(
    saved?.plannerProvider
      ? { provider: saved.plannerProvider, model: saved.plannerModel || '' }
      : null
  );

  // Provider selection
  const [selectedVideoProvider, setSelectedVideoProvider] = useState<VideoProviderId>(
    saved?.selectedVideoProvider || 'google_veo_31'
  );
  const [selectedVideoModel, setSelectedVideoModel] = useState(
    saved?.selectedVideoModel || 'veo-3.1-fast-generate-001'
  );
  const [selectedVideoResolution, setSelectedVideoResolution] = useState<
    '540p' | '720p' | '1080p' | '4k'
  >(saved?.selectedVideoResolution || '720p');
  const [costAck, setCostAck] = useState(false);
  const [imageConfirmAck, setImageConfirmAck] = useState(false);
  const [costEstimate, setCostEstimate] = useState<StudioCostEstimate | null>(null);

  // Voice, music & subtitles
  const [selectedVoiceProvider, setSelectedVoiceProvider] = useState<VoiceProviderId>(
    saved?.selectedVoiceProvider || 'gemini_tts'
  );
  const [selectedVoiceModel, setSelectedVoiceModel] = useState(
    saved?.selectedVoiceModel || 'gemini-3.8-flash-lite-tts'
  );
  const [selectedVoiceName, setSelectedVoiceName] = useState(
    saved?.selectedVoiceName || 'Charon'
  );
  const [voiceStyle, setVoiceStyle] = useState(
    saved?.voiceStyle || 'Warm, crisp, engaging studio narrator'
  );
  const [voicePermissionAck, setVoicePermissionAck] = useState(false);
  const [voiceover, setVoiceover] = useState<StudioAudioTrackRef | null>(null);
  const [musicTrack, setMusicTrack] = useState<StudioAudioTrackRef | null>(null);
  const [musicLicenseAck, setMusicLicenseAck] = useState(false);
  const [musicVolume, setMusicVolume] = useState(saved?.musicVolume ?? 0.16);
  const [subtitleText, setSubtitleText] = useState(saved?.subtitleText || '');
  const [subtitleFormat, setSubtitleFormat] = useState<'srt' | 'vtt'>('srt');
  const [embedSubtitles, setEmbedSubtitles] = useState(true);
  const [burnSubtitles, setBurnSubtitles] = useState(false);

  // Editing & assembly
  const [transitionMode, setTransitionMode] = useState<StudioTransitionMode>(
    saved?.transitionMode || 'fade'
  );
  const [titleCardText, setTitleCardText] = useState(saved?.titleCardText || '');
  const [outroCardText, setOutroCardText] = useState(saved?.outroCardText || '');
  const [logoAsset, setLogoAsset] = useState<{
    jobId: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    downloadUrl: string;
  } | null>(null);
  const [assemblyConfirmed, setAssemblyConfirmed] = useState(false);
  const [exports, setExports] = useState<StudioAssemblyExport[]>([]);
  const [autoSaveToHub, setAutoSaveToHub] = useState(true);

  // Activity & status
  const [planning, setPlanning] = useState(false);
  const [generatingVoice, setGeneratingVoice] = useState(false);
  const [generatingImageSceneId, setGeneratingImageSceneId] = useState<string | null>(null);
  const [batchGenerating, setBatchGenerating] = useState(false);
  const [assembling, setAssembling] = useState(false);
  const [savingExportKey, setSavingExportKey] = useState<string | null>(null);
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [previewSceneId, setPreviewSceneId] = useState<string | null>(null);

  const pollTimersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map());

  // Load real provider statuses from server
  const fetchProviders = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const res = await fetch('/api/studio/providers', {
        headers: await getStudioAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json();
      if (data.ok) {
        setBinaries(data.binaries ?? null);
        setVideoProviders(Array.isArray(data.videoProviders) ? data.videoProviders : []);
        setVoiceProviders(Array.isArray(data.voiceProviders) ? data.voiceProviders : []);
      }
    } catch {
      // ignore transient network error
    } finally {
      setProvidersLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchProviders();
    const timers = pollTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearInterval(timer);
      timers.clear();
    };
  }, [fetchProviders]);

  // Persist lightweight project metadata locally (never base64 blobs)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const slimScenes = scenes.map(({ previewImageDataUrl: _drop, ...rest }) => {
        void _drop;
        return rest;
      });
      window.localStorage.setItem(
        studioDraftKey,
        JSON.stringify({
          title,
          idea,
          mode,
          targetPlatforms,
          primaryAspectRatio,
          exportAspectRatios,
          brief,
          scenes: slimScenes,
          platformVariants,
          selectedVideoProvider,
          selectedVideoModel,
          selectedVideoResolution,
          selectedVoiceProvider,
          selectedVoiceModel,
          selectedVoiceName,
          voiceStyle,
          transitionMode,
          musicVolume,
          titleCardText,
          outroCardText,
          subtitleText,
          plannerProvider: plannerMeta?.provider,
          plannerModel: plannerMeta?.model,
        })
      );
    } catch {
      // ignore quota errors
    }
  }, [
    studioDraftKey,
    title,
    idea,
    mode,
    targetPlatforms,
    primaryAspectRatio,
    exportAspectRatios,
    brief,
    scenes,
    platformVariants,
    selectedVideoProvider,
    selectedVideoModel,
    selectedVideoResolution,
    selectedVoiceProvider,
    selectedVoiceModel,
    selectedVoiceName,
    voiceStyle,
    transitionMode,
    musicVolume,
    titleCardText,
    outroCardText,
    subtitleText,
    plannerMeta,
  ]);

  const activeVideoProvider = useMemo(
    () => videoProviders.find((p) => p.id === selectedVideoProvider) ?? null,
    [videoProviders, selectedVideoProvider]
  );

  const activeVideoModel = useMemo(
    () =>
      activeVideoProvider?.models.find((m) => m.id === selectedVideoModel) ??
      activeVideoProvider?.models[0] ??
      null,
    [activeVideoProvider, selectedVideoModel]
  );

  const activeVoiceProvider = useMemo(
    () => voiceProviders.find((p) => p.id === selectedVoiceProvider) ?? null,
    [voiceProviders, selectedVoiceProvider]
  );

  // Sync valid model/resolution when provider changes
  useEffect(() => {
    if (!activeVideoProvider) return;
    if (!activeVideoProvider.models.some((m) => m.id === selectedVideoModel)) {
      const next = activeVideoProvider.models[0];
      if (next) {
        setSelectedVideoModel(next.id);
        if (!next.supportedResolutions.includes(selectedVideoResolution)) {
          setSelectedVideoResolution(next.supportedResolutions[0] || '720p');
        }
      }
    }
  }, [activeVideoProvider, selectedVideoModel, selectedVideoResolution]);

  // Fetch accurate cost estimate for approved AI scenes
  const approvedAiScenes = useMemo(
    () =>
      scenes.filter(
        (s) =>
          s.approved &&
          (s.sourceType === 'ai_video' || s.sourceType === 'image_to_video') &&
          s.status !== 'succeeded'
      ),
    [scenes]
  );

  useEffect(() => {
    const count = Math.max(1, approvedAiScenes.length);
    const avgDur =
      approvedAiScenes.length > 0
        ? Math.round(
            approvedAiScenes.reduce((sum, s) => sum + (s.durationSec || 5), 0) /
              approvedAiScenes.length
          )
        : 5;
    let cancelled = false;
    void (async () => {
      try {
        const headers = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
        const r = await fetch('/api/studio/estimate-cost', {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({
            provider: selectedVideoProvider,
            model: selectedVideoModel,
            resolution: selectedVideoResolution,
            durationSec: avgDur,
            sceneCount: count,
          }),
        });
        const d = await r.json();
        if (!cancelled && d.ok && d.estimate) setCostEstimate(d.estimate);
      } catch {
        // ignore transient quote error
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    selectedVideoProvider,
    selectedVideoModel,
    selectedVideoResolution,
    approvedAiScenes,
  ]);

  const togglePlatform = (p: SocialPlatform) => {
    setTargetPlatforms((prev) =>
      prev.includes(p) ? (prev.length > 1 ? prev.filter((x) => x !== p) : prev) : [...prev, p]
    );
  };

  const toggleExportAspect = (ratio: StudioAspectRatio) => {
    setExportAspectRatios((prev) =>
      prev.includes(ratio)
        ? prev.length > 1
          ? prev.filter((x) => x !== ratio)
          : prev
        : [...prev, ratio]
    );
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // ignore
    }
  };

  // Upload helper for scene clips, images, logos, and licensed music
  const uploadStudioAsset = async (
    file: File
  ): Promise<{
    jobId: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    kind: string;
    sizeBytes: number;
    durationSec?: number | null;
    downloadUrl: string;
  }> => {
    const headers = await getStudioAuthHeaders({
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    });
    if (studioJobId) headers['X-Studio-Job-Id'] = studioJobId;
    const res = await fetch('/api/studio/assets/upload', {
      method: 'POST',
      headers,
      credentials: 'include',
      body: file,
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Studio upload failed.');
    }
    if (data.jobId && data.jobId !== studioJobId) {
      setStudioJobId(data.jobId);
    }
    return data;
  };

  // Step 1: Generate AI Production Plan (reuses existing Jarvis AI provider router)
  const handleGeneratePlan = async () => {
    if (!idea.trim()) {
      setErrorMsg('Enter a video idea, product brief, or source post first.');
      return;
    }
    setErrorMsg(null);
    setNoticeMsg(null);
    setPlanning(true);
    try {
      const planHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/studio/plan', {
        method: 'POST',
        headers: planHeaders,
        credentials: 'include',
        body: JSON.stringify({
          idea: idea.trim(),
          mode,
          platforms: targetPlatforms,
          aspectRatio: primaryAspectRatio,
          sceneCount,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not generate production plan.');
      }
      setTitle(data.title || idea.slice(0, 60));
      setBrief(data.brief || EMPTY_BRIEF);
      setScenes(Array.isArray(data.scenes) ? data.scenes : []);
      setPlatformVariants(Array.isArray(data.platformVariants) ? data.platformVariants : []);
      setSubtitleText(data.subtitles?.srt || data.brief?.subtitleDraft || '');
      setTitleCardText((data.title || '').slice(0, 60));
      setPlannerMeta({
        provider: data.plannerProvider || 'ai',
        model: data.plannerModel || '',
      });
      setNoticeMsg(
        `Plan created via ${data.plannerProvider}${data.plannerModel ? ` (${data.plannerModel})` : ''}. Review and approve scenes before calling any paid video generation API.`
      );
      setStudioTab('storyboard');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate production plan.');
    } finally {
      setPlanning(false);
    }
  };

  // Scene mutations
  const updateScene = (id: string, patch: Partial<StudioScene>) => {
    setScenes((prev) =>
      prev.map((s) =>
        s.id === id ? { ...s, ...patch, updatedAt: new Date().toISOString() } : s
      )
    );
  };

  const addScene = () => {
    setScenes((prev) => [
      ...prev,
      {
        id: makeLocalId('scene'),
        index: prev.length,
        title: `Scene ${prev.length + 1}`,
        durationSec: 5,
        sourceType:
          mode === 'image_to_video'
            ? 'image_to_video'
            : mode === 'upload_enhance'
              ? 'uploaded_clip'
              : 'ai_video',
        visualDescription: '',
        videoPrompt: '',
        imagePrompt: '',
        voiceoverLine: '',
        onScreenText: '',
        cameraNote: '',
        approved: false,
        status: 'draft',
      },
    ]);
  };

  const removeScene = (id: string) => {
    setScenes((prev) => prev.filter((s) => s.id !== id).map((s, i) => ({ ...s, index: i })));
  };

  const moveScene = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= scenes.length) return;
    setScenes((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(nextIdx, 0, item);
      return copy.map((s, i) => ({ ...s, index: i }));
    });
  };

  const handleSceneFileUpload = async (sceneId: string, file: File) => {
    setErrorMsg(null);
    setUploadingKey(`scene-${sceneId}`);
    try {
      const uploaded = await uploadStudioAsset(file);
      const isImage = uploaded.kind === 'image';
      const isVideo = uploaded.kind === 'video';
      if (!isImage && !isVideo) {
        throw new Error('Upload a supported video (MP4/MOV/WebM) or image (PNG/JPEG/WebP).');
      }
      updateScene(sceneId, {
        sourceType: isVideo
          ? 'uploaded_clip'
          : mode === 'image_to_video'
            ? 'image_to_video'
            : 'uploaded_image',
        uploadedJobId: uploaded.jobId,
        uploadedFileId: uploaded.fileId,
        uploadedFileName: uploaded.fileName,
        uploadedMimeType: uploaded.mimeType,
        previewImageDataUrl: isImage ? uploaded.downloadUrl : undefined,
        outputDurationSec: uploaded.durationSec ?? undefined,
        outputUrl: isVideo ? uploaded.downloadUrl : undefined,
        outputFileId: isVideo ? uploaded.fileId : undefined,
        outputFileName: isVideo ? uploaded.fileName : undefined,
        status: isVideo ? 'succeeded' : 'approved',
        approved: true,
        error: undefined,
      });
      setNoticeMsg(`Attached ${uploaded.fileName} to scene (original preserved read-only).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Scene file upload failed.');
    } finally {
      setUploadingKey(null);
    }
  };

  const handleGenerateSceneImage = async (scene: StudioScene) => {
    if (!imageConfirmAck) {
      setErrorMsg('Confirm the paid image generation checkbox before generating a keyframe image.');
      return;
    }
    const prompt = (scene.imagePrompt || scene.visualDescription || scene.videoPrompt).trim();
    if (!prompt) {
      setErrorMsg('Add an image prompt or visual description for this scene first.');
      return;
    }
    setErrorMsg(null);
    setGeneratingImageSceneId(scene.id);
    try {
      const imageHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/studio/scene-image', {
        method: 'POST',
        headers: imageHeaders,
        credentials: 'include',
        body: JSON.stringify({
          confirmed: true,
          prompt,
          aspectRatio: primaryAspectRatio,
          jobId: studioJobId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Keyframe image generation failed.');
      }
      if (data.jobId && !studioJobId) setStudioJobId(data.jobId);
      updateScene(scene.id, {
        uploadedJobId: data.jobId,
        uploadedFileId: data.fileId,
        uploadedFileName: data.fileName,
        uploadedMimeType: data.mimeType,
        previewImageDataUrl: data.previewDataUrl,
        error: undefined,
      });
      setNoticeMsg(`Generated keyframe reference for "${scene.title}" (${data.model}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Image generation failed.');
    } finally {
      setGeneratingImageSceneId(null);
    }
  };

  // Async generation polling
  const startPollingGeneration = (genJobId: string, sceneId: string) => {
    const existing = pollTimersRef.current.get(genJobId);
    if (existing) clearInterval(existing);
    const timer = setInterval(async () => {
      try {
        const pollHeaders = await getStudioAuthHeaders();
        const res = await fetch(`/api/studio/generations/${encodeURIComponent(genJobId)}`, {
          headers: pollHeaders,
          credentials: 'include',
        });
        const data = await res.json();
        if (!data.ok) {
          clearInterval(timer);
          pollTimersRef.current.delete(genJobId);
          updateScene(sceneId, { status: 'failed', error: data.error || 'Polling error.' });
          return;
        }
        if (data.status === 'succeeded') {
          clearInterval(timer);
          pollTimersRef.current.delete(genJobId);
          updateScene(sceneId, {
            status: 'succeeded',
            jobId: data.studioJobId || studioJobId,
            outputFileId: data.outputFileId,
            outputFileName: data.outputFileName,
            outputUrl: data.outputUrl,
            outputMimeType: data.outputMimeType,
            outputDurationSec: data.outputDurationSec,
            error: undefined,
          });
          setNoticeMsg(`Scene clip completed & verified by FFprobe (${data.provider} / ${data.model}).`);
        } else if (data.status === 'failed') {
          clearInterval(timer);
          pollTimersRef.current.delete(genJobId);
          updateScene(sceneId, { status: 'failed', error: data.error || 'Generation failed.' });
          setErrorMsg(`Scene generation failed: ${data.error || 'Unknown provider error.'}`);
        }
      } catch {
        // Keep polling on transient error
      }
    }, 5000);
    pollTimersRef.current.set(genJobId, timer);
  };

  const generateSingleScene = async (scene: StudioScene): Promise<boolean> => {
    if (!costAck) {
      setErrorMsg('Acknowledge the paid generation cost checkbox before calling a video provider.');
      return false;
    }
    if (!activeVideoProvider?.configured) {
      setErrorMsg(
        `${activeVideoProvider?.label || selectedVideoProvider} is awaiting credentials (${activeVideoProvider?.envKeyName || 'server env key'}).`
      );
      return false;
    }
    const prompt = (scene.videoPrompt || scene.visualDescription).trim();
    if (!prompt) {
      updateScene(scene.id, { status: 'failed', error: 'Video prompt is empty.' });
      return false;
    }

    updateScene(scene.id, {
      status: 'generating',
      provider: selectedVideoProvider,
      model: selectedVideoModel,
      error: undefined,
    });

    try {
      const studioHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });

      const quoteRes = await fetch('/api/studio/estimate-cost', {
        method: 'POST',
        headers: studioHeaders,
        credentials: 'include',
        body: JSON.stringify({
          provider: selectedVideoProvider,
          model: selectedVideoModel,
          resolution: selectedVideoResolution,
          durationSec: scene.durationSec || 5,
          sceneCount: 1,
        }),
      });
      const quoteData = await quoteRes.json();
      if (!quoteRes.ok || !quoteData.ok || !quoteData.approvalToken) {
        throw new Error(quoteData.error || 'Could not obtain a signed server cost quote.');
      }

      const res = await fetch('/api/studio/generate-scene', {
        method: 'POST',
        headers: studioHeaders,
        credentials: 'include',
        body: JSON.stringify({
          confirmed: true,
          costAcknowledged: true,
          approvalToken: quoteData.approvalToken,
          provider: selectedVideoProvider,
          model: selectedVideoModel,
          prompt,
          sceneId: scene.id,
          jobId: studioJobId || undefined,
          aspectRatio: primaryAspectRatio,
          durationSec: scene.durationSec || 5,
          resolution: selectedVideoResolution,
          imageFileId:
            scene.sourceType === 'image_to_video' ? scene.uploadedFileId : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        updateScene(scene.id, {
          status: 'failed',
          costEstimateUsd: data.costEstimate?.estimatedTotalUsd ?? null,
          costLabel: data.costEstimate?.label,
          error: data.error || 'Provider rejected generation request.',
        });
        setErrorMsg(data.error || 'Video generation failed.');
        return false;
      }

      if (data.jobId && !studioJobId) setStudioJobId(data.jobId);

      if (data.status === 'succeeded') {
        updateScene(scene.id, {
          status: 'succeeded',
          generationId: data.generationId,
          jobId: data.jobId,
          outputFileId: data.outputFileId,
          outputFileName: data.outputFileName,
          outputUrl: data.outputUrl,
          outputMimeType: data.outputMimeType,
          outputDurationSec: data.outputDurationSec,
          costEstimateUsd: data.costEstimate?.estimatedTotalUsd ?? null,
          costLabel: data.costEstimate?.label,
          error: undefined,
        });
        setNoticeMsg(`Generated "${scene.title}" via ${data.provider} (${data.model}).`);
        return true;
      }

      updateScene(scene.id, {
        status: 'generating',
        generationId: data.generationId,
        operationName: data.operationName,
        jobId: data.jobId,
        costEstimateUsd: data.costEstimate?.estimatedTotalUsd ?? null,
        costLabel: data.costEstimate?.label,
      });
      if (data.genJobId) {
        startPollingGeneration(data.genJobId, scene.id);
      }
      return true;
    } catch (err) {
      updateScene(scene.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : 'Network error calling video provider.',
      });
      return false;
    }
  };

  const handleGenerateAllApproved = async () => {
    if (approvedAiScenes.length === 0) {
      setErrorMsg('Approve at least one AI Video or Image-to-Video scene first.');
      return;
    }
    if (!costAck) {
      setErrorMsg('Acknowledge paid API costs before batch generation.');
      return;
    }
    setErrorMsg(null);
    setBatchGenerating(true);
    let started = 0;
    for (const sc of approvedAiScenes) {
      const ok = await generateSingleScene(sc);
      if (ok) started += 1;
      // Continue remaining scenes even if one fails — successful scenes are always preserved!
    }
    setBatchGenerating(false);
    if (started > 0) {
      setNoticeMsg(`Dispatched ${started} of ${approvedAiScenes.length} approved scenes. Successful scenes are preserved even if another scene fails.`);
    }
  };

  // Voiceover generation
  const handleGenerateVoiceover = async () => {
    const scriptText = (
      brief.voiceoverScript || scenes.map((s) => s.voiceoverLine).filter(Boolean).join(' ')
    ).trim();
    if (!scriptText) {
      setErrorMsg('Add a voiceover script or per-scene narration lines first.');
      return;
    }
    if (!voicePermissionAck) {
      setErrorMsg('Confirm the preset/authorized voice usage checkbox before generating audio.');
      return;
    }
    setErrorMsg(null);
    setGeneratingVoice(true);
    try {
      const voHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/studio/voiceover', {
        method: 'POST',
        headers: voHeaders,
        credentials: 'include',
        body: JSON.stringify({
          confirmed: true,
          permissionAcknowledged: true,
          provider: selectedVoiceProvider,
          model: selectedVoiceModel,
          voiceName: selectedVoiceName,
          script: scriptText,
          style: voiceStyle,
          jobId: studioJobId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Voiceover generation failed.');
      }
      if (data.jobId && !studioJobId) setStudioJobId(data.jobId);
      setVoiceover({
        jobId: data.jobId,
        fileId: data.fileId,
        fileName: data.fileName,
        mimeType: data.mimeType,
        durationSec: data.durationSec,
        downloadUrl: data.downloadUrl,
        provider: data.provider,
        voiceName: data.voiceName,
      });
      setNoticeMsg(`Generated voiceover (${formatSec(data.durationSec)}) via ${data.model}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Voiceover generation failed.');
    } finally {
      setGeneratingVoice(false);
    }
  };

  const handleUploadMusic = async (file: File) => {
    if (!musicLicenseAck) {
      setErrorMsg('Confirm you have rights/a valid license to use this audio track.');
      return;
    }
    setErrorMsg(null);
    setUploadingKey('music');
    try {
      const uploaded = await uploadStudioAsset(file);
      if (uploaded.kind !== 'audio') {
        throw new Error('Upload a supported audio file (MP3, WAV, or M4A).');
      }
      setMusicTrack({
        jobId: uploaded.jobId,
        fileId: uploaded.fileId,
        fileName: uploaded.fileName,
        mimeType: uploaded.mimeType,
        durationSec: uploaded.durationSec ?? undefined,
        downloadUrl: uploaded.downloadUrl,
        provider: 'user_upload',
        licenseConfirmed: true,
      });
      setNoticeMsg(`Loaded licensed music track: ${uploaded.fileName}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Music upload failed.');
    } finally {
      setUploadingKey(null);
    }
  };

  const handleUploadLogo = async (file: File) => {
    setErrorMsg(null);
    setUploadingKey('logo');
    try {
      const uploaded = await uploadStudioAsset(file);
      if (uploaded.kind !== 'image') {
        throw new Error('Upload a PNG, JPEG, or WebP logo image.');
      }
      setLogoAsset({
        jobId: uploaded.jobId,
        fileId: uploaded.fileId,
        fileName: uploaded.fileName,
        mimeType: uploaded.mimeType,
        downloadUrl: uploaded.downloadUrl,
      });
      setNoticeMsg(`Loaded logo overlay: ${uploaded.fileName}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Logo upload failed.');
    } finally {
      setUploadingKey(null);
    }
  };

  const handleBuildSubtitles = async (fmt: 'srt' | 'vtt') => {
    setErrorMsg(null);
    try {
      const subHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/studio/subtitles', {
        method: 'POST',
        headers: subHeaders,
        credentials: 'include',
        body: JSON.stringify({ scenes }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Subtitle generation failed.');
      setSubtitleFormat(fmt);
      setSubtitleText(fmt === 'vtt' ? data.vtt : data.srt);
      setNoticeMsg(`Generated ${data.cueCount} deterministic ${fmt.toUpperCase()} subtitle cues.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Subtitle generation failed.');
    }
  };

  // Persist an assembled video (+ thumbnail + subtitle) into Media Library AND Creator & Work Hub
  const saveExportToLibraryAndHub = async (exp: StudioAssemblyExport, createHubItem: boolean) => {
    if (!onAssetUploaded) {
      throw new Error('Media Library persistence handler is unavailable.');
    }
    const target = isLocalDevUser ? 'local_indexeddb' : 'firebase_storage';
    const uid = userId || 'local-dev-user';

    const persistFile = async (
      url: string,
      fileName: string,
      mimeType: string,
      role: MediaAssetRole,
      parentAssetId?: string
    ): Promise<MediaAsset> => {
      const fetchHeaders = url.startsWith('/api/') ? await getStudioAuthHeaders() : undefined;
      const resp = await fetch(
        url,
        fetchHeaders ? { headers: fetchHeaders, credentials: 'include' } : undefined
      );
      if (!resp.ok) throw new Error(`Could not fetch ${fileName} for saving.`);
      const blob = await resp.blob();
      const file = new File([blob], fileName, { type: mimeType });
      const check = validateMediaFile(file, { target, role });
      if (!check.ok) throw new Error(check.reason);
      const handle =
        target === 'firebase_storage'
          ? startFirebaseMediaUpload({
              file,
              userId: uid,
              validated: check,
              role,
              parentAssetId,
              onProgress: () => {},
            })
          : startLocalMediaSave({
              file,
              userId: uid,
              validated: check,
              role,
              parentAssetId,
              onProgress: () => {},
            });
      const savedAsset = await handle.promise;
      await onAssetUploaded(savedAsset);
      return savedAsset;
    };

    const videoAsset = await persistFile(
      exp.downloadUrl,
      exp.fileName,
      exp.mimeType,
      'generated'
    );
    const derivativeIds: string[] = [];
    let thumbId: string | undefined;
    let subId: string | undefined;

    if (exp.thumbnail) {
      try {
        const thumbAsset = await persistFile(
          exp.thumbnail.downloadUrl,
          exp.thumbnail.fileName,
          'image/jpeg',
          'thumbnail',
          videoAsset.id
        );
        thumbId = thumbAsset.id;
        derivativeIds.push(thumbAsset.id);
      } catch {
        // non-fatal
      }
    }

    if (exp.subtitleFile) {
      try {
        const subMime = exp.subtitleFile.fileName.endsWith('.vtt')
          ? 'text/vtt'
          : 'application/x-subrip';
        const subAsset = await persistFile(
          exp.subtitleFile.downloadUrl,
          exp.subtitleFile.fileName,
          subMime,
          'subtitle',
          videoAsset.id
        );
        subId = subAsset.id;
        derivativeIds.push(subAsset.id);
      } catch {
        // non-fatal
      }
    }

    setExports((prev) =>
      prev.map((item) =>
        item.fileId === exp.fileId
          ? { ...item, savedToLibraryAssetId: videoAsset.id }
          : item
      )
    );

    if (createHubItem) {
      const primaryPlatform: WorkPlatform = targetPlatforms[0] || 'instagram';
      const mappedVariants: PlatformVariant[] = platformVariants.slice(0, 10).map((v) => ({
        id: makeLocalId('var'),
        platform: v.platform,
        format: v.format || 'Video',
        title: v.title,
        caption: v.caption,
        description: v.description,
        hashtags: v.hashtags,
        callToAction: v.callToAction,
        status: 'ready',
        mediaAssetIds: [videoAsset.id],
        thumbnailAssetId: thumbId,
        subtitleAssetId: subId,
        updatedAt: new Date().toISOString(),
      }));

      await onCreateWorkItem({
        platform: primaryPlatform,
        format: exp.aspectRatio === '9:16' ? 'Reel' : exp.aspectRatio === '1:1' ? 'Post' : 'Video',
        title: `${title || 'Studio Video'} (${exp.aspectRatio})`.slice(0, 160),
        content: [
          brief.caption || brief.coreMessage || brief.fullScript,
          brief.voiceoverScript ? `\n\n--- Voiceover ---\n${brief.voiceoverScript}` : '',
          brief.hashtags.length ? `\n\n${brief.hashtags.join(' ')}` : '',
        ]
          .join('')
          .trim()
          .slice(0, 8000),
        tags: brief.hashtags.join(' ').slice(0, 300),
        status: 'ready',
        platformVariants: mappedVariants.length ? mappedVariants : undefined,
        thumbnailAssetId: thumbId,
        subtitleAssetId: subId,
        derivativeAssetIds: derivativeIds.length ? derivativeIds : undefined,
      });
    }

    return videoAsset;
  };

  // Step 5: Deterministic FFmpeg Assembly
  const handleAssembleVideo = async () => {
    if (!assemblyConfirmed) {
      setErrorMsg('Confirm the assembly checkbox before rendering.');
      return;
    }
    const segments: Array<{
      type: 'video' | 'image' | 'title_card';
      fileId?: string;
      titleText?: string;
      onScreenText?: string;
      durationSec: number;
    }> = [];

    if (titleCardText.trim()) {
      segments.push({ type: 'title_card', titleText: titleCardText.trim(), durationSec: 2.5 });
    }
    for (const sc of scenes) {
      if (sc.outputFileId && sc.status === 'succeeded') {
        segments.push({
          type: 'video',
          fileId: sc.outputFileId,
          onScreenText: sc.onScreenText,
          durationSec: sc.outputDurationSec || sc.durationSec || 5,
        });
      } else if (sc.uploadedFileId && (sc.sourceType === 'uploaded_image' || sc.sourceType === 'image_to_video')) {
        segments.push({
          type: 'image',
          fileId: sc.uploadedFileId,
          onScreenText: sc.onScreenText,
          durationSec: sc.durationSec || 5,
        });
      } else if (sc.sourceType === 'title_card' || (!sc.outputFileId && !sc.uploadedFileId)) {
        segments.push({
          type: 'title_card',
          titleText: sc.onScreenText || sc.title,
          durationSec: sc.durationSec || 4,
        });
      }
    }
    if (outroCardText.trim()) {
      segments.push({ type: 'title_card', titleText: outroCardText.trim(), durationSec: 2.5 });
    }

    if (segments.length === 0) {
      setErrorMsg('Add at least one scene or title card before assembling.');
      return;
    }

    setErrorMsg(null);
    setAssembling(true);
    try {
      const assembleHeaders = await getStudioAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/studio/assemble', {
        method: 'POST',
        headers: assembleHeaders,
        credentials: 'include',
        body: JSON.stringify({
          confirmed: true,
          jobId: studioJobId || undefined,
          title: title || 'jarvis-studio-video',
          exportAspectRatios,
          transitionMode,
          segments,
          voiceoverFileId: voiceover?.fileId,
          musicFileId: musicTrack?.fileId,
          musicVolume,
          logoFileId: logoAsset?.fileId,
          subtitleText: embedSubtitles || burnSubtitles ? subtitleText : undefined,
          subtitleFormat,
          burnSubtitles,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'FFmpeg video assembly failed.');
      }
      if (data.jobId && !studioJobId) setStudioJobId(data.jobId);
      const nextExports = Array.isArray(data.exports) ? (data.exports as StudioAssemblyExport[]) : [];
      setExports(nextExports);

      if (autoSaveToHub && nextExports.length > 0 && onAssetUploaded) {
        let savedCount = 0;
        for (let i = 0; i < nextExports.length; i++) {
          try {
            await saveExportToLibraryAndHub(nextExports[i], i === 0);
            savedCount += 1;
          } catch {
            // user can manually retry saving from the export card
          }
        }
        setNoticeMsg(
          `Assembled ${nextExports.length} verified MP4 export(s)${savedCount > 0 ? ` and automatically saved ${savedCount} to Media Library & Creator Hub (ready for approval).` : '.'}`
        );
      } else {
        setNoticeMsg(`Assembled ${nextExports.length} verified MP4 export(s). All source files preserved unchanged.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Video assembly failed.');
    } finally {
      setAssembling(false);
    }
  };

  const handleSaveVariantToHub = async (v: StudioPlatformVariant) => {
    await onCreateWorkItem({
      platform: v.platform,
      format: v.format || 'Video',
      title: (v.title || title || `${SOCIAL_PLATFORM_META[v.platform].label} Variant`).slice(0, 160),
      content: [
        v.hook ? `HOOK: ${v.hook}` : '',
        v.caption,
        v.description && v.description !== v.caption ? `\n\n${v.description}` : '',
        v.callToAction ? `\n\nCTA: ${v.callToAction}` : '',
        v.hashtags?.length ? `\n\n${v.hashtags.join(' ')}` : '',
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 8000),
      tags: (v.hashtags || []).join(' ').slice(0, 300),
      status: 'drafted',
    });
    setNoticeMsg(`Saved ${SOCIAL_PLATFORM_META[v.platform].label} variant to Creator & Work Hub.`);
  };

  const succeededSceneCount = scenes.filter((s) => s.status === 'succeeded').length;
  const approvedSceneCount = scenes.filter((s) => s.approved).length;
  const failedSceneCount = scenes.filter((s) => s.status === 'failed').length;

  return (
    <div className="flex flex-col gap-5">
      {/* Provider Readiness Strip */}
      <div className="rounded-lg bg-surface-container-lowest border border-outline-variant p-3.5 flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
              movie_filter
            </span>
            <p className="font-label text-[12px] font-semibold text-on-surface uppercase tracking-wider">
              Production Engine Readiness
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchProviders()}
            disabled={providersLoading}
            className="font-mono text-[11px] text-on-surface-variant hover:text-primary cursor-pointer"
          >
            {providersLoading ? 'Checking…' : 'Refresh status'}
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
          {videoProviders.map((vp) => (
            <div
              key={vp.id}
              className="rounded-md bg-surface-container-low border border-outline-variant/70 px-2.5 py-2 flex flex-col gap-0.5"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-label text-[11px] font-semibold text-on-surface truncate">
                  {vp.label}
                </span>
                <span
                  className={`font-mono text-[10px] shrink-0 ${
                    vp.configured ? 'text-primary' : 'text-outline'
                  }`}
                >
                  {vp.configured ? 'KEY' : 'NO KEY'}
                </span>
              </div>
              <span className="font-body text-[10px] text-on-surface-variant leading-tight line-clamp-2">
                {vp.configured ? vp.statusLabel : `Awaiting ${vp.envKeyName}`}
              </span>
            </div>
          ))}
          <div className="rounded-md bg-surface-container-low border border-outline-variant/70 px-2.5 py-2 flex flex-col gap-0.5">
            <div className="flex items-center justify-between gap-1">
              <span className="font-label text-[11px] font-semibold text-on-surface truncate">
                FFmpeg Assembly
              </span>
              <span
                className={`font-mono text-[10px] shrink-0 ${
                  binaries?.ffmpegAvailable && binaries?.ffprobeAvailable
                    ? 'text-secondary'
                    : 'text-error'
                }`}
              >
                {binaries?.ffmpegAvailable && binaries?.ffprobeAvailable ? 'READY' : 'MISSING'}
              </span>
            </div>
            <span className="font-body text-[10px] text-on-surface-variant leading-tight truncate">
              {binaries?.ffmpegAvailable
                ? 'H.264, xfade, drawtext, subtitles'
                : 'Install ffmpeg/ffprobe'}
            </span>
          </div>
        </div>
      </div>

      {/* Status alerts */}
      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg bg-error/10 border border-error/40 px-4 py-2.5 flex items-start justify-between gap-3"
        >
          <p className="font-body text-[12px] text-error">{errorMsg}</p>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-error/80 hover:text-error cursor-pointer text-[12px] font-semibold shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}
      {noticeMsg && (
        <div className="rounded-lg bg-primary/10 border border-primary/40 px-4 py-2.5 flex items-start justify-between gap-3">
          <p className="font-body text-[12px] text-on-surface">{noticeMsg}</p>
          <button
            type="button"
            onClick={() => setNoticeMsg(null)}
            className="text-on-surface-variant hover:text-on-surface cursor-pointer text-[12px] font-semibold shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Workflow Stage Switcher */}
      <div
        role="tablist"
        aria-label="Video production workflow stages"
        className="flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant overflow-x-auto"
      >
        {(
          [
            { id: 'plan', label: '1. Brief & Plan', icon: 'lightbulb' },
            {
              id: 'storyboard',
              label: `2. Storyboard (${scenes.length})`,
              icon: 'view_carousel',
            },
            {
              id: 'generate',
              label: `3. Generate (${succeededSceneCount}/${scenes.length})`,
              icon: 'videocam',
            },
            { id: 'audio', label: '4. Voice & Subtitles', icon: 'graphic_eq' },
            {
              id: 'assemble',
              label: `5. Assemble (${exports.length})`,
              icon: 'movie_edit',
            },
          ] as Array<{ id: StudioTabId; label: string; icon: string }>
        ).map((tab) => {
          const active = studioTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setStudioTab(tab.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-md font-label text-[12px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                active
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                {tab.icon}
              </span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* ================= TAB 1: BRIEF & PLAN ================= */}
      {studioTab === 'plan' && (
        <div className="flex flex-col gap-5">
          {/* 6 Production Modes */}
          <div className="flex flex-col gap-2">
            <label className="font-label text-[12px] font-semibold text-on-surface-variant uppercase tracking-wider">
              Production Mode
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {PRODUCTION_MODES.map((m) => {
                const active = mode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setMode(m.id);
                      setSceneCount(m.defaultScenes);
                    }}
                    className={`rounded-lg border p-3 text-left transition-colors cursor-pointer flex items-start gap-2.5 ${
                      active
                        ? 'bg-surface-container-high border-primary text-on-surface'
                        : 'bg-surface-container border-outline-variant text-on-surface-variant hover:border-outline'
                    }`}
                  >
                    <span
                      className={`material-symbols-outlined text-[20px] shrink-0 mt-0.5 ${
                        active ? 'text-primary' : 'text-on-surface-variant'
                      }`}
                      aria-hidden="true"
                    >
                      {m.icon}
                    </span>
                    <div className="min-w-0">
                      <p className="font-label text-[13px] font-semibold text-on-surface">
                        {m.label}
                      </p>
                      <p className="font-body text-[11px] text-on-surface-variant mt-0.5 leading-snug">
                        {m.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Idea & Platform Config */}
          <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Project Title (optional)
                </span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Launch Reel — AI Productivity Stack"
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1.5">
                  <span className="font-label text-[12px] font-semibold text-on-surface">
                    Primary Aspect
                  </span>
                  <select
                    value={primaryAspectRatio}
                    onChange={(e) => setPrimaryAspectRatio(e.target.value as StudioAspectRatio)}
                    className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
                  >
                    <option value="9:16">9:16 Vertical</option>
                    <option value="16:9">16:9 Horizontal</option>
                    <option value="1:1">1:1 Square</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="font-label text-[12px] font-semibold text-on-surface">
                    Scenes
                  </span>
                  <select
                    value={sceneCount}
                    onChange={(e) => setSceneCount(Number(e.target.value))}
                    className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
                  >
                    {[2, 3, 4, 5, 6, 8].map((n) => (
                      <option key={n} value={n}>
                        {n} scenes
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="font-label text-[12px] font-semibold text-on-surface">
                Video Idea, Product Offer, or Content to Repurpose
              </span>
              <textarea
                rows={4}
                value={idea}
                onChange={(e) => setIdea(e.target.value)}
                placeholder="Describe your concept, target audience, product benefit, key message, or paste an existing post to repurpose across platforms…"
                className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary resize-y"
              />
            </label>

            <div className="flex flex-col gap-1.5">
              <span className="font-label text-[12px] font-semibold text-on-surface">
                Target Platforms (separate variant generated for each)
              </span>
              <div className="flex flex-wrap gap-1.5">
                {ALL_SOCIAL_PLATFORMS.map((p) => {
                  const active = targetPlatforms.includes(p);
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => togglePlatform(p)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border font-label text-[12px] font-semibold cursor-pointer ${
                        active
                          ? 'bg-primary/15 border-primary text-primary'
                          : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant hover:text-on-surface'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                        {SOCIAL_PLATFORM_META[p].icon}
                      </span>
                      <span>{SOCIAL_PLATFORM_META[p].label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="font-body text-[11px] text-on-surface-variant">
                Uses your active Jarvis AI provider to plan brief, script, storyboard, prompts, voiceover, subtitles &amp; platform variants. No paid video API is called in this step.
              </p>
              <button
                type="button"
                disabled={planning || !idea.trim()}
                onClick={() => void handleGeneratePlan()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[13px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  auto_awesome
                </span>
                <span>{planning ? 'Planning Production…' : 'Create Production Plan'}</span>
              </button>
            </div>
          </div>

          {/* Generated Creative Brief Summary */}
          {(brief.coreMessage || brief.fullScript || brief.hookOptions.length > 0) && (
            <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-title text-[15px] font-semibold text-on-surface">
                  Creative Brief &amp; Script
                </h4>
                {plannerMeta && (
                  <span className="font-mono text-[11px] text-on-surface-variant">
                    Planned via {plannerMeta.provider}
                    {plannerMeta.model ? ` · ${plannerMeta.model}` : ''}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[12px]">
                <div className="rounded-md bg-surface-container-lowest border border-outline-variant/60 p-3">
                  <p className="font-label font-semibold text-primary uppercase text-[10px] tracking-wider">
                    Objective &amp; Audience
                  </p>
                  <p className="font-body text-on-surface mt-1">{brief.objective || '—'}</p>
                  <p className="font-body text-on-surface-variant mt-1">
                    Audience: {brief.targetAudience || '—'} · Tone: {brief.tone || '—'}
                  </p>
                </div>
                <div className="rounded-md bg-surface-container-lowest border border-outline-variant/60 p-3">
                  <p className="font-label font-semibold text-primary uppercase text-[10px] tracking-wider">
                    Thumbnail &amp; Music Direction
                  </p>
                  <p className="font-body text-on-surface mt-1">{brief.thumbnailConcept || '—'}</p>
                  <p className="font-body text-on-surface-variant mt-1">
                    Music mood: {brief.musicMood || '—'}
                  </p>
                </div>
              </div>

              {brief.hookOptions.length > 0 && (
                <div>
                  <p className="font-label text-[11px] font-semibold text-on-surface-variant uppercase tracking-wider mb-1.5">
                    Hook Options
                  </p>
                  <ul className="flex flex-col gap-1">
                    {brief.hookOptions.map((h, i) => (
                      <li
                        key={i}
                        className="rounded-md bg-surface-container-lowest border border-outline-variant/60 px-3 py-1.5 font-body text-[12px] text-on-surface flex items-center justify-between gap-2"
                      >
                        <span>{h}</span>
                        <button
                          type="button"
                          onClick={() => void copyText(`hook-${i}`, h)}
                          className="font-mono text-[10px] text-primary hover:underline cursor-pointer shrink-0"
                        >
                          {copiedKey === `hook-${i}` ? 'Copied' : 'Copy'}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {brief.fullScript && (
                <div className="rounded-md bg-surface-container-lowest border border-outline-variant/60 p-3">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="font-label text-[11px] font-semibold text-on-surface-variant uppercase tracking-wider">
                      Full Script
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText('script', brief.fullScript)}
                      className="font-mono text-[10px] text-primary hover:underline cursor-pointer"
                    >
                      {copiedKey === 'script' ? 'Copied' : 'Copy script'}
                    </button>
                  </div>
                  <p className="font-body text-[12px] text-on-surface whitespace-pre-wrap leading-relaxed">
                    {brief.fullScript}
                  </p>
                </div>
              )}

              {brief.editingPlan && (
                <p className="font-body text-[12px] text-on-surface-variant">
                  <strong className="text-on-surface">Editing plan:</strong> {brief.editingPlan}
                </p>
              )}
            </div>
          )}

          {/* Separate Platform-Specific Variants */}
          {platformVariants.length > 0 && (
            <div className="flex flex-col gap-2.5">
              <h4 className="font-title text-[15px] font-semibold text-on-surface">
                Platform-Specific Content Variants ({platformVariants.length})
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {platformVariants.map((v, i) => {
                  const meta = SOCIAL_PLATFORM_META[v.platform] || SOCIAL_PLATFORM_META.work;
                  return (
                    <div
                      key={`${v.platform}-${i}`}
                      className="rounded-lg bg-surface-container border border-outline-variant p-3.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`material-symbols-outlined text-[16px] ${meta.tone}`} aria-hidden="true">
                            {meta.icon}
                          </span>
                          <span className="font-label text-[13px] font-semibold text-on-surface truncate">
                            {meta.label} · {v.format}
                          </span>
                        </div>
                        <span className="font-mono text-[10px] text-outline shrink-0">
                          {v.aspectRatio}
                        </span>
                      </div>
                      {v.title && (
                        <p className="font-label text-[12px] font-semibold text-on-surface">
                          {v.title}
                        </p>
                      )}
                      {v.hook && (
                        <p className="font-body text-[11px] text-primary">Hook: {v.hook}</p>
                      )}
                      <p className="font-body text-[12px] text-on-surface-variant whitespace-pre-wrap line-clamp-4">
                        {v.caption || v.description}
                      </p>
                      {v.hashtags?.length > 0 && (
                        <p className="font-mono text-[10px] text-tertiary truncate">
                          {v.hashtags.join(' ')}
                        </p>
                      )}
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleSaveVariantToHub(v)}
                          className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                        >
                          Save to Creator Hub
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(
                              `var-${i}`,
                              [v.title, v.hook, v.caption, v.callToAction, v.hashtags?.join(' ')]
                                .filter(Boolean)
                                .join('\n\n')
                            )
                          }
                          className="font-mono text-[11px] text-primary hover:underline cursor-pointer"
                        >
                          {copiedKey === `var-${i}` ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================= TAB 2: STORYBOARD & SCENES ================= */}
      {studioTab === 'storyboard' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-title text-[16px] font-semibold text-on-surface">
                Scene-by-Scene Storyboard
              </h4>
              <p className="font-body text-[12px] text-on-surface-variant">
                Edit prompts, attach real clips or stills, and approve individual scenes before calling paid video generation APIs.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={addScene}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">add</span>
                Add Scene
              </button>
              {scenes.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setScenes((prev) =>
                      prev.map((s) => ({
                        ...s,
                        approved: true,
                        status: s.status === 'draft' ? 'approved' : s.status,
                      }))
                    )
                  }
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-primary/15 border border-primary/50 font-label text-[12px] font-semibold text-primary hover:bg-primary/25 cursor-pointer"
                >
                  Approve All ({scenes.length})
                </button>
              )}
            </div>
          </div>

          <label className="flex items-center gap-2 rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              checked={imageConfirmAck}
              onChange={(e) => setImageConfirmAck(e.target.checked)}
              className="accent-primary"
            />
            <span className="font-body text-[12px] text-on-surface-variant">
              Allow optional paid keyframe reference image generation (Gemini Flash Lite Image — check Google AI billing)
            </span>
          </label>

          {scenes.length === 0 ? (
            <div className="rounded-xl bg-surface-container border border-dashed border-outline-variant p-8 text-center flex flex-col items-center gap-2">
              <span className="material-symbols-outlined text-[28px] text-outline" aria-hidden="true">
                view_carousel
              </span>
              <p className="font-label text-[14px] font-semibold text-on-surface">
                No storyboard scenes yet
              </p>
              <p className="font-body text-[12px] text-on-surface-variant max-w-md">
                Generate a plan in Step 1 or click &ldquo;Add Scene&rdquo; to assemble uploaded clips, images, and title cards manually.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {scenes.map((scene, idx) => (
                <div
                  key={scene.id}
                  className={`rounded-xl border p-4 flex flex-col gap-3 ${
                    scene.approved
                      ? 'bg-surface-container border-primary/50'
                      : 'bg-surface-container border-outline-variant'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-surface-container-lowest border border-outline-variant text-primary">
                        #{idx + 1}
                      </span>
                      <input
                        type="text"
                        value={scene.title}
                        onChange={(e) => updateScene(scene.id, { title: e.target.value })}
                        className="bg-transparent font-label text-[14px] font-semibold text-on-surface focus:outline-none border-b border-transparent focus:border-primary"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={scene.sourceType}
                        onChange={(e) =>
                          updateScene(scene.id, {
                            sourceType: e.target.value as StudioScene['sourceType'],
                          })
                        }
                        className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface"
                      >
                        <option value="ai_video">AI Video</option>
                        <option value="image_to_video">Image-to-Video</option>
                        <option value="uploaded_clip">Uploaded Clip</option>
                        <option value="uploaded_image">Uploaded Image</option>
                        <option value="title_card">Title Card</option>
                      </select>
                      <select
                        value={scene.durationSec}
                        onChange={(e) =>
                          updateScene(scene.id, { durationSec: Number(e.target.value) })
                        }
                        className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface"
                      >
                        {[3, 4, 5, 6, 8, 9, 10].map((d) => (
                          <option key={d} value={d}>
                            {d}s
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          updateScene(scene.id, {
                            approved: !scene.approved,
                            status:
                              scene.status === 'succeeded' || scene.status === 'generating'
                                ? scene.status
                                : !scene.approved
                                  ? 'approved'
                                  : 'draft',
                          })
                        }
                        className={`px-2.5 py-1 rounded font-label text-[11px] font-semibold cursor-pointer ${
                          scene.approved
                            ? 'bg-primary text-on-primary'
                            : 'bg-surface-container-high border border-outline-variant text-on-surface'
                        }`}
                      >
                        {scene.approved ? 'Approved' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        onClick={() => moveScene(idx, -1)}
                        disabled={idx === 0}
                        aria-label="Move scene up"
                        className="p-1 text-on-surface-variant hover:text-on-surface disabled:opacity-30 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_upward</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => moveScene(idx, 1)}
                        disabled={idx === scenes.length - 1}
                        aria-label="Move scene down"
                        className="p-1 text-on-surface-variant hover:text-on-surface disabled:opacity-30 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_downward</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeScene(scene.id)}
                        aria-label="Delete scene"
                        className="p-1 text-error/80 hover:text-error cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">delete</span>
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                    <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                          Video Generation Prompt
                        </span>
                        <textarea
                          rows={2}
                          value={scene.videoPrompt}
                          onChange={(e) => updateScene(scene.id, { videoPrompt: e.target.value })}
                          placeholder="Camera movement, subject, lighting, pacing…"
                          className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:outline-none focus:border-primary"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                          Image Keyframe Prompt
                        </span>
                        <textarea
                          rows={2}
                          value={scene.imagePrompt}
                          onChange={(e) => updateScene(scene.id, { imagePrompt: e.target.value })}
                          placeholder="Still reference frame description…"
                          className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:outline-none focus:border-primary"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                          Voiceover Line
                        </span>
                        <textarea
                          rows={2}
                          value={scene.voiceoverLine}
                          onChange={(e) => updateScene(scene.id, { voiceoverLine: e.target.value })}
                          placeholder="Spoken narration for this scene…"
                          className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:outline-none focus:border-primary"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                          On-Screen Text Overlay
                        </span>
                        <input
                          type="text"
                          value={scene.onScreenText || ''}
                          onChange={(e) => updateScene(scene.id, { onScreenText: e.target.value })}
                          placeholder="Short headline overlay…"
                          className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:outline-none focus:border-primary"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                          Camera / Motion Note
                        </span>
                        <input
                          type="text"
                          value={scene.cameraNote || ''}
                          onChange={(e) => updateScene(scene.id, { cameraNote: e.target.value })}
                          placeholder="e.g. slow push-in, handheld"
                          className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:outline-none focus:border-primary"
                        />
                      </label>
                    </div>

                    {/* Visual Reference / Upload Slot */}
                    <div className="rounded-lg bg-surface-container-lowest border border-outline-variant/80 p-2.5 flex flex-col gap-2 justify-between">
                      {scene.outputUrl && (scene.sourceType === 'uploaded_clip' || scene.status === 'succeeded') ? (
                        <AuthenticatedVideo
                          src={scene.outputUrl}
                          controls
                          className="w-full h-32 object-contain rounded bg-black"
                        />
                      ) : scene.previewImageDataUrl ? (
                        <AuthenticatedImage
                          src={scene.previewImageDataUrl}
                          alt={scene.title}
                          className="w-full h-32 object-cover rounded bg-black"
                        />
                      ) : (
                        <div className="w-full h-32 rounded bg-surface-container-low border border-dashed border-outline-variant flex items-center justify-center text-center px-3">
                          <span className="font-body text-[11px] text-outline">
                            No clip or visual reference attached yet
                          </span>
                        </div>
                      )}
                      <div className="flex flex-col gap-1.5">
                        <label className="text-center px-2.5 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer">
                          <input
                            type="file"
                            accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) void handleSceneFileUpload(scene.id, f);
                              e.target.value = '';
                            }}
                          />
                          {uploadingKey === `scene-${scene.id}`
                            ? 'Uploading…'
                            : 'Upload Clip / Image'}
                        </label>
                        <button
                          type="button"
                          disabled={generatingImageSceneId === scene.id || !imageConfirmAck}
                          onClick={() => void handleGenerateSceneImage(scene)}
                          className="px-2.5 py-1.5 rounded border border-outline-variant font-label text-[11px] font-semibold text-on-surface-variant hover:text-primary hover:border-primary disabled:opacity-40 cursor-pointer"
                        >
                          {generatingImageSceneId === scene.id
                            ? 'Generating Frame…'
                            : 'Generate Keyframe Image'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {scenes.length > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setStudioTab('generate')}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[13px] font-semibold cursor-pointer"
              >
                <span>Continue to Clip Generation ({approvedSceneCount} approved)</span>
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_forward</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* ================= TAB 3: GENERATE CLIPS & COST CONTROL ================= */}
      {studioTab === 'generate' && (
        <div className="flex flex-col gap-4">
          <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="flex flex-col gap-1">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Video Provider
                </span>
                <select
                  value={selectedVideoProvider}
                  onChange={(e) => setSelectedVideoProvider(e.target.value as VideoProviderId)}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface"
                >
                  {videoProviders.map((vp) => (
                    <option key={vp.id} value={vp.id}>
                      {vp.label} {vp.configured ? '' : '(Awaiting credentials)'}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Model / Tier
                </span>
                <select
                  value={selectedVideoModel}
                  onChange={(e) => setSelectedVideoModel(e.target.value)}
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface"
                >
                  {(activeVideoProvider?.models || []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} {m.supportsPreviewTier ? '· Preview' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Resolution
                </span>
                <select
                  value={selectedVideoResolution}
                  onChange={(e) =>
                    setSelectedVideoResolution(
                      e.target.value as '540p' | '720p' | '1080p' | '4k'
                    )
                  }
                  className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface"
                >
                  {(activeVideoModel?.supportedResolutions || ['720p', '1080p']).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {activeVideoModel && (
              <p className="font-body text-[12px] text-on-surface-variant">
                {activeVideoModel.pricingNote}
                {!activeVideoProvider?.configured && activeVideoProvider?.envKeyName
                  ? ` — Set ${activeVideoProvider.envKeyName} on the server to enable live generation.`
                  : ''}
              </p>
            )}

            {/* Cost Estimate & Confirmation Gate */}
            <div className="rounded-lg bg-surface-container-lowest border border-primary/40 p-3 flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-label text-[12px] font-semibold text-primary">
                    Cost Control Estimate ({approvedAiScenes.length} pending approved AI scene
                    {approvedAiScenes.length === 1 ? '' : 's'})
                  </p>
                  <p className="font-mono text-[13px] text-on-surface mt-0.5 tabular-nums">
                    {costEstimate?.label || 'Calculating estimate…'}
                  </p>
                </div>
                <span className="font-mono text-[10px] uppercase tracking-wider text-outline">
                  {costEstimate?.pricingBasis?.replace('_', ' ') || 'paid API'}
                </span>
              </div>

              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={costAck}
                  onChange={(e) => setCostAck(e.target.checked)}
                  className="accent-primary mt-0.5"
                />
                <span className="font-body text-[12px] text-on-surface-variant">
                  I confirm I want to call a paid external video-generation API and understand that final charges depend on the provider’s billing tier. Jarvis never simulates or fakes video clips.
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={
                    batchGenerating ||
                    !costAck ||
                    approvedAiScenes.length === 0 ||
                    !activeVideoProvider?.configured
                  }
                  onClick={() => void handleGenerateAllApproved()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold disabled:opacity-40 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    play_arrow
                  </span>
                  <span>
                    {batchGenerating
                      ? 'Dispatching…'
                      : `Generate All Approved (${approvedAiScenes.length})`}
                  </span>
                </button>
                {failedSceneCount > 0 && (
                  <span className="font-mono text-[11px] text-error">
                    {failedSceneCount} failed — successful scenes remain intact
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Per-scene generation status & retry cards */}
          <div className="flex flex-col gap-2.5">
            {scenes.map((scene, idx) => {
              const isAi = scene.sourceType === 'ai_video' || scene.sourceType === 'image_to_video';
              const isPreviewOpen = previewSceneId === scene.id && Boolean(scene.outputUrl);
              return (
                <div
                  key={scene.id}
                  className="rounded-lg bg-surface-container border border-outline-variant p-3.5 flex flex-col gap-3"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] text-primary">#{idx + 1}</span>
                        <span className="font-label text-[13px] font-semibold text-on-surface truncate">
                          {scene.title}
                        </span>
                        <span
                          className={`font-mono text-[10px] px-1.5 py-0.5 rounded uppercase ${
                            scene.status === 'succeeded'
                              ? 'bg-secondary/15 text-secondary'
                              : scene.status === 'generating'
                                ? 'bg-primary/15 text-primary'
                                : scene.status === 'failed'
                                  ? 'bg-error/15 text-error'
                                  : 'bg-surface-container-lowest text-on-surface-variant'
                          }`}
                        >
                          {scene.status}
                        </span>
                        <span className="font-mono text-[10px] text-outline">
                          {scene.sourceType} · {scene.durationSec}s
                        </span>
                      </div>
                      <p className="font-body text-[11px] text-on-surface-variant line-clamp-2">
                        {scene.videoPrompt || scene.visualDescription || 'No prompt'}
                      </p>
                      {(scene.provider || scene.generationId || scene.costLabel) && (
                        <p className="font-mono text-[10px] text-outline tabular-nums">
                          {scene.provider ? `${scene.provider}` : ''}
                          {scene.model ? ` / ${scene.model}` : ''}
                          {scene.generationId ? ` · ID: ${scene.generationId.slice(0, 18)}` : ''}
                          {scene.costLabel ? ` · ${scene.costLabel}` : ''}
                        </p>
                      )}
                      {scene.error && (
                        <p className="font-body text-[11px] text-error">{scene.error}</p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {scene.outputUrl && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewSceneId((prev) => (prev === scene.id ? null : scene.id))
                            }
                            className="px-2.5 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                          >
                            {isPreviewOpen ? 'Hide Preview' : 'Preview'}
                          </button>
                          <AuthenticatedDownloadButton
                            url={scene.outputUrl}
                            fileName={`${scene.id || `scene-${idx + 1}`}.mp4`}
                            className="px-2.5 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary"
                          >
                            Download
                          </AuthenticatedDownloadButton>
                        </>
                      )}
                      {isAi && (
                        <button
                          type="button"
                          disabled={
                            scene.status === 'generating' ||
                            !costAck ||
                            !activeVideoProvider?.configured
                          }
                          onClick={() => void generateSingleScene(scene)}
                          className="px-3 py-1.5 rounded bg-primary/15 border border-primary/50 font-label text-[11px] font-semibold text-primary hover:bg-primary/25 disabled:opacity-40 cursor-pointer"
                        >
                          {scene.status === 'succeeded'
                            ? 'Regenerate'
                            : scene.status === 'failed'
                              ? 'Retry Scene'
                              : scene.status === 'generating'
                                ? 'Generating…'
                                : 'Generate Clip'}
                        </button>
                      )}
                    </div>
                  </div>
                  {isPreviewOpen && scene.outputUrl && (
                    <AuthenticatedVideo
                      src={scene.outputUrl}
                      controls
                      className="w-full max-h-64 rounded bg-black object-contain"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ================= TAB 4: VOICE, AUDIO & SUBTITLES ================= */}
      {studioTab === 'audio' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Voiceover Adapter */}
          <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
            <h4 className="font-title text-[15px] font-semibold text-on-surface flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
                record_voice_over
              </span>
              Voiceover Narration
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">Provider</span>
                <select
                  value={selectedVoiceProvider}
                  onChange={(e) => {
                    const next = e.target.value as VoiceProviderId;
                    setSelectedVoiceProvider(next);
                    const vp = voiceProviders.find((p) => p.id === next);
                    if (vp?.models[0]) setSelectedVoiceModel(vp.models[0].id);
                    if (vp?.voices[0]) setSelectedVoiceName(vp.voices[0].id);
                  }}
                  className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
                >
                  {voiceProviders.map((vp) => (
                    <option key={vp.id} value={vp.id}>
                      {vp.label} {vp.configured ? '' : '(Awaiting credentials)'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">Preset Voice</span>
                <select
                  value={selectedVoiceName}
                  onChange={(e) => setSelectedVoiceName(e.target.value)}
                  className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
                >
                  {(activeVoiceProvider?.voices || []).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label} — {v.description}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] text-on-surface-variant uppercase">Delivery Style</span>
              <input
                type="text"
                value={voiceStyle}
                onChange={(e) => setVoiceStyle(e.target.value)}
                className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] text-on-surface-variant uppercase">Narration Script</span>
              <textarea
                rows={4}
                value={brief.voiceoverScript}
                onChange={(e) => setBrief((prev) => ({ ...prev, voiceoverScript: e.target.value }))}
                placeholder="Paste or edit the narration script…"
                className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
              />
            </label>

            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={voicePermissionAck}
                onChange={(e) => setVoicePermissionAck(e.target.checked)}
                className="accent-primary mt-0.5"
              />
              <span className="font-body text-[11px] text-on-surface-variant">
                {activeVoiceProvider?.ethicsNotice ||
                  'Uses built-in synthetic preset voices only. No unauthorized voice imitation.'}
              </span>
            </label>

            <button
              type="button"
              disabled={generatingVoice || !voicePermissionAck || !activeVoiceProvider?.configured}
              onClick={() => void handleGenerateVoiceover()}
              className="px-3.5 py-2 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold disabled:opacity-40 cursor-pointer self-start"
            >
              {generatingVoice ? 'Synthesizing…' : 'Generate Voiceover Track'}
            </button>

            {voiceover && (
              <div className="rounded-md bg-surface-container-lowest border border-outline-variant p-2.5 flex flex-col gap-1.5">
                <span className="font-mono text-[11px] text-secondary">
                  {voiceover.fileName} · {formatSec(voiceover.durationSec)} ({voiceover.voiceName})
                </span>
                <AuthenticatedAudio src={voiceover.downloadUrl} controls className="w-full h-9" />
              </div>
            )}
          </div>

          {/* Licensed Music & Subtitles */}
          <div className="flex flex-col gap-4">
            <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
              <h4 className="font-title text-[15px] font-semibold text-on-surface flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
                  library_music
                </span>
                Licensed Music &amp; Sound Bed
              </h4>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={musicLicenseAck}
                  onChange={(e) => setMusicLicenseAck(e.target.checked)}
                  className="accent-primary mt-0.5"
                />
                <span className="font-body text-[11px] text-on-surface-variant">
                  I confirm this audio file is original, royalty-free, or properly licensed for commercial social use.
                </span>
              </label>
              <label className="inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer self-start">
                <input
                  type="file"
                  accept="audio/mpeg,audio/wav,audio/mp4,audio/x-m4a"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadMusic(f);
                    e.target.value = '';
                  }}
                />
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">upload</span>
                <span>{uploadingKey === 'music' ? 'Uploading…' : 'Upload Licensed Music'}</span>
              </label>
              {musicTrack && (
                <div className="flex flex-col gap-1.5">
                  <span className="font-mono text-[11px] text-secondary">
                    {musicTrack.fileName} · {formatSec(musicTrack.durationSec)}
                  </span>
                  <AuthenticatedAudio src={musicTrack.downloadUrl} controls className="w-full h-9" />
                </div>
              )}
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-on-surface-variant">
                  Background Music Volume: {Math.round(musicVolume * 100)}%
                </span>
                <input
                  type="range"
                  min={0.05}
                  max={0.5}
                  step={0.01}
                  value={musicVolume}
                  onChange={(e) => setMusicVolume(Number(e.target.value))}
                  className="accent-primary"
                />
              </label>
            </div>

            <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-title text-[15px] font-semibold text-on-surface">
                  Subtitles ({subtitleFormat.toUpperCase()})
                </h4>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleBuildSubtitles('srt')}
                    className="px-2 py-1 rounded bg-surface-container-high border border-outline-variant font-mono text-[10px] text-on-surface hover:border-primary cursor-pointer"
                  >
                    Build SRT
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleBuildSubtitles('vtt')}
                    className="px-2 py-1 rounded bg-surface-container-high border border-outline-variant font-mono text-[10px] text-on-surface hover:border-primary cursor-pointer"
                  >
                    Build VTT
                  </button>
                </div>
              </div>
              <textarea
                rows={5}
                value={subtitleText}
                onChange={(e) => setSubtitleText(e.target.value)}
                placeholder="Click Build SRT/VTT to generate deterministic cues from your scenes…"
                className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-mono text-[11px] text-on-surface"
              />
            </div>
          </div>
        </div>
      )}

      {/* ================= TAB 5: ASSEMBLE & EXPORT ================= */}
      {studioTab === 'assemble' && (
        <div className="flex flex-col gap-4">
          <div className="rounded-xl bg-surface-container border border-outline-variant p-4 flex flex-col gap-4">
            <h4 className="font-title text-[16px] font-semibold text-on-surface flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
                movie_edit
              </span>
              Deterministic FFmpeg Assembly &amp; Multi-Aspect Export
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                  Opening Title Card (optional)
                </span>
                <input
                  type="text"
                  value={titleCardText}
                  onChange={(e) => setTitleCardText(e.target.value)}
                  placeholder="Leave blank to skip"
                  className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                  Closing Outro / CTA Card (optional)
                </span>
                <input
                  type="text"
                  value={outroCardText}
                  onChange={(e) => setOutroCardText(e.target.value)}
                  placeholder="e.g. Follow for Part 2"
                  className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                  Transitions
                </span>
                <select
                  value={transitionMode}
                  onChange={(e) => setTransitionMode(e.target.value as StudioTransitionMode)}
                  className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface"
                >
                  <option value="fade">Fade dip-to-black (fast &amp; reliable)</option>
                  <option value="xfade">Cross-dissolve (xfade)</option>
                  <option value="none">Hard cuts (instant)</option>
                </select>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <div className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                  Export Aspect Ratios (aspect-preserving, never stretches)
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: '9:16', label: 'Vertical 9:16 (1080×1920)' },
                      { id: '16:9', label: 'Horizontal 16:9 (1920×1080)' },
                      { id: '1:1', label: 'Square 1:1 (1080×1080)' },
                    ] as Array<{ id: StudioAspectRatio; label: string }>
                  ).map((opt) => {
                    const active = exportAspectRatios.includes(opt.id);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => toggleExportAspect(opt.id)}
                        className={`px-3 py-1.5 rounded-md border font-label text-[11px] font-semibold cursor-pointer ${
                          active
                            ? 'bg-primary/15 border-primary text-primary'
                            : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] text-on-surface-variant uppercase">
                  Corner Logo Asset (optional PNG/JPG)
                </span>
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadLogo(f);
                      e.target.value = '';
                    }}
                  />
                  <span className="material-symbols-outlined text-[15px]" aria-hidden="true">image</span>
                  <span>{logoAsset ? logoAsset.fileName : uploadingKey === 'logo' ? 'Uploading…' : 'Upload Logo'}</span>
                </label>
              </div>
            </div>

            <div className="flex flex-wrap gap-4 text-[12px]">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={embedSubtitles}
                  onChange={(e) => setEmbedSubtitles(e.target.checked)}
                  className="accent-primary"
                />
                <span className="font-body text-on-surface-variant">Embed soft subtitles (mov_text)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={burnSubtitles}
                  onChange={(e) => setBurnSubtitles(e.target.checked)}
                  className="accent-primary"
                />
                <span className="font-body text-on-surface-variant">Burn subtitles into video</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoSaveToHub}
                  onChange={(e) => setAutoSaveToHub(e.target.checked)}
                  className="accent-primary"
                />
                <span className="font-body text-on-surface-variant">
                  Auto-save finished video to Media Library &amp; Creator Hub (Ready for approval)
                </span>
              </label>
            </div>

            <label className="flex items-center gap-2 rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                checked={assemblyConfirmed}
                onChange={(e) => setAssemblyConfirmed(e.target.checked)}
                className="accent-primary"
              />
              <span className="font-body text-[12px] text-on-surface-variant">
                Confirm assembly of {scenes.length} scene(s)
                {voiceover ? ' + voiceover' : ''}
                {musicTrack ? ' + licensed music' : ''}
                {logoAsset ? ' + logo' : ''}. Source files will remain untouched and SHA-256 verified.
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={assembling || !assemblyConfirmed || scenes.length === 0}
                onClick={() => void handleAssembleVideo()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[13px] font-semibold disabled:opacity-40 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  build
                </span>
                <span>
                  {assembling
                    ? 'Assembling Exports…'
                    : `Assemble ${exportAspectRatios.length} Export${exportAspectRatios.length === 1 ? '' : 's'}`}
                </span>
              </button>
              <span className="font-mono text-[11px] text-outline">
                {items.length} Creator Hub items · {succeededSceneCount} ready scene clip(s)
              </span>
            </div>
          </div>

          {/* Verified Exports */}
          {exports.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {exports.map((exp) => (
                <div
                  key={exp.fileId}
                  className="rounded-xl bg-surface-container border border-outline-variant p-3.5 flex flex-col gap-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-label text-[13px] font-semibold text-on-surface">
                      {exp.aspectRatio} · {exp.resolution}
                    </span>
                    <span className="font-mono text-[10px] text-secondary">
                      {exp.verifiedByFfprobe ? 'FFprobe OK' : 'Unverified'}
                    </span>
                  </div>
                  <AuthenticatedVideo
                    src={exp.downloadUrl}
                    controls
                    className="w-full h-44 object-contain rounded bg-black"
                  />
                  <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                    {formatSec(exp.durationSec)} · {formatFileSize(exp.sizeBytes)} · Originals preserved
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <AuthenticatedDownloadButton
                      url={exp.downloadUrl}
                      fileName={exp.fileName}
                      className="px-2.5 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary"
                    >
                      Download MP4
                    </AuthenticatedDownloadButton>
                    {exp.subtitleFile && (
                      <AuthenticatedDownloadButton
                        url={exp.subtitleFile.downloadUrl}
                        fileName={exp.subtitleFile.fileName}
                        className="px-2.5 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary"
                      >
                        SRT/VTT
                      </AuthenticatedDownloadButton>
                    )}
                    {!exp.savedToLibraryAssetId ? (
                      <button
                        type="button"
                        disabled={savingExportKey === exp.fileId}
                        onClick={async () => {
                          setSavingExportKey(exp.fileId);
                          try {
                            await saveExportToLibraryAndHub(exp, true);
                            setNoticeMsg(`Saved ${exp.fileName} to Media Library & Creator Hub.`);
                          } catch (err) {
                            setErrorMsg(err instanceof Error ? err.message : 'Save failed.');
                          } finally {
                            setSavingExportKey(null);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded bg-primary text-on-primary font-label text-[11px] font-semibold cursor-pointer"
                      >
                        {savingExportKey === exp.fileId ? 'Saving…' : 'Save to Hub'}
                      </button>
                    ) : (
                      <span className="font-mono text-[11px] text-secondary self-center">
                        In Media Library
                      </span>
                    )}
                  </div>
                  {exp.savedToLibraryAssetId && (onOpenLibrary || onOpenQueue) && (
                    <div className="flex items-center gap-3 pt-1 border-t border-outline-variant/60">
                      {onOpenLibrary && (
                        <button
                          type="button"
                          onClick={onOpenLibrary}
                          className="font-label text-[11px] text-primary hover:underline cursor-pointer"
                        >
                          View in Media Library
                        </button>
                      )}
                      {onOpenQueue && (
                        <button
                          type="button"
                          onClick={onOpenQueue}
                          className="font-label text-[11px] text-primary hover:underline cursor-pointer"
                        >
                          Open Approval Queue
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
