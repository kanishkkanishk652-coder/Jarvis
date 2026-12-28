import type { SocialPlatform, WorkPlatform } from './jarvis';

export type VideoProductionMode =
  | 'quick'
  | 'professional'
  | 'image_to_video'
  | 'product_ad'
  | 'repurpose'
  | 'upload_enhance';

export type VideoProviderId =
  | 'google_veo_31'
  | 'google_omni_flash'
  | 'runway'
  | 'luma';

export type VoiceProviderId = 'gemini_tts' | 'elevenlabs';

export type StudioAspectRatio = '9:16' | '16:9' | '1:1';

export type SceneSourceType =
  | 'ai_video'
  | 'image_to_video'
  | 'uploaded_clip'
  | 'uploaded_image'
  | 'title_card';

export type SceneJobStatus =
  | 'draft'
  | 'approved'
  | 'queued'
  | 'generating'
  | 'succeeded'
  | 'failed';

export type StudioTransitionMode = 'none' | 'fade' | 'xfade';

export interface VideoProviderModelOption {
  id: string;
  label: string;
  pricePerSecUsd: number | null;
  pricingBasis: 'published_rate' | 'credit_estimate' | 'check_billing';
  pricingNote: string;
  supportedResolutions: Array<'540p' | '720p' | '1080p' | '4k'>;
  supportedDurationsSec: number[];
  supportsTextToVideo: boolean;
  supportsImageToVideo: boolean;
  supportsNativeAudio: boolean;
  supportsPreviewTier?: boolean;
}

export interface VideoProviderStatus {
  id: VideoProviderId;
  label: string;
  vendor: string;
  configured: boolean;
  envKeyName: string;
  statusLabel: string;
  docsUrl: string;
  notes: string;
  models: VideoProviderModelOption[];
}

export interface VoiceProviderStatus {
  id: VoiceProviderId;
  label: string;
  configured: boolean;
  envKeyName: string;
  statusLabel: string;
  models: Array<{ id: string; label: string; pricingNote: string }>;
  voices: Array<{ id: string; label: string; description: string }>;
  ethicsNotice: string;
}

export interface StudioCostEstimate {
  provider: VideoProviderId;
  model: string;
  resolution: string;
  durationSec: number;
  sceneCount: number;
  unitRateUsdPerSec: number | null;
  estimatedTotalUsd: number | null;
  pricingBasis: 'published_rate' | 'credit_estimate' | 'check_billing';
  label: string;
  warning: string;
}

export interface StudioPlatformVariant {
  platform: WorkPlatform;
  format: string;
  title: string;
  hook: string;
  caption: string;
  description: string;
  hashtags: string[];
  callToAction: string;
  aspectRatio: StudioAspectRatio;
  thumbnailConcept?: string;
}

export interface StudioCreativeBrief {
  objective: string;
  targetAudience: string;
  tone: string;
  coreMessage: string;
  hookOptions: string[];
  fullScript: string;
  voiceoverScript: string;
  caption: string;
  title: string;
  description: string;
  hashtags: string[];
  thumbnailConcept: string;
  musicMood: string;
  editingPlan: string;
  subtitleDraft: string;
}

export interface StudioScene {
  id: string;
  index: number;
  title: string;
  durationSec: number;
  sourceType: SceneSourceType;
  visualDescription: string;
  videoPrompt: string;
  imagePrompt: string;
  voiceoverLine: string;
  onScreenText?: string;
  cameraNote?: string;
  approved: boolean;
  status: SceneJobStatus;
  // Attached visual or uploaded clip reference (ephemeral studio job file or data URL preview)
  uploadedJobId?: string;
  uploadedFileId?: string;
  uploadedFileName?: string;
  uploadedMimeType?: string;
  previewImageDataUrl?: string;
  // Generation tracking
  provider?: VideoProviderId;
  model?: string;
  generationId?: string;
  operationName?: string;
  jobId?: string;
  outputFileId?: string;
  outputFileName?: string;
  outputUrl?: string;
  outputMimeType?: string;
  outputDurationSec?: number;
  costEstimateUsd?: number | null;
  actualCostUsd?: number | null;
  costLabel?: string;
  error?: string;
  updatedAt?: string;
}

export interface StudioAudioTrackRef {
  jobId: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  durationSec?: number;
  downloadUrl: string;
  provider?: VoiceProviderId | 'user_upload';
  voiceName?: string;
  licenseConfirmed?: boolean;
}

export interface StudioAssemblyExport {
  aspectRatio: StudioAspectRatio;
  resolution: string;
  jobId: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  downloadUrl: string;
  thumbnail?: {
    fileId: string;
    fileName: string;
    sizeBytes: number;
    downloadUrl: string;
  } | null;
  subtitleFile?: {
    fileId: string;
    fileName: string;
    downloadUrl: string;
  } | null;
  verifiedByFfprobe: boolean;
  sourcePreserved: boolean;
  savedToLibraryAssetId?: string;
}

export interface VideoProductionProject {
  id: string;
  title: string;
  idea: string;
  mode: VideoProductionMode;
  targetPlatforms: SocialPlatform[];
  primaryAspectRatio: StudioAspectRatio;
  exportAspectRatios: StudioAspectRatio[];
  status: 'planning' | 'storyboard_ready' | 'generating' | 'assembling' | 'completed' | 'failed';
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
  musicVolume: number; // 0.0 - 0.5
  titleCardText?: string;
  outroCardText?: string;
  embedSubtitles: boolean;
  burnSubtitles: boolean;
  voiceover?: StudioAudioTrackRef | null;
  musicTrack?: StudioAudioTrackRef | null;
  logoAsset?: {
    jobId: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    downloadUrl: string;
  } | null;
  exports: StudioAssemblyExport[];
  linkedWorkItemId?: string;
  plannerProvider?: string;
  plannerModel?: string;
  createdAt: string;
  updatedAt: string;
}

export const PRODUCTION_MODES: readonly {
  id: VideoProductionMode;
  label: string;
  icon: string;
  description: string;
  defaultDurationSec: number;
  defaultScenes: number;
}[] = [
  {
    id: 'quick',
    label: 'Quick Video',
    icon: 'bolt',
    description: 'Fast 15–30s vertical hook + value + CTA.',
    defaultDurationSec: 5,
    defaultScenes: 3,
  },
  {
    id: 'professional',
    label: 'Professional Video',
    icon: 'movie_creation',
    description: 'Full storyboard, narration, transitions, titles & multi-format exports.',
    defaultDurationSec: 6,
    defaultScenes: 5,
  },
  {
    id: 'image_to_video',
    label: 'Image-to-Video',
    icon: 'animation',
    description: 'Animate uploaded or generated stills into dynamic scenes.',
    defaultDurationSec: 5,
    defaultScenes: 3,
  },
  {
    id: 'product_ad',
    label: 'Product Ad',
    icon: 'campaign',
    description: 'Problem, hero reveal, proof, and conversion CTA ad structure.',
    defaultDurationSec: 5,
    defaultScenes: 4,
  },
  {
    id: 'repurpose',
    label: 'Social Repurposing',
    icon: 'sync_alt',
    description: 'Turn one concept or post into tailored variants for every platform.',
    defaultDurationSec: 5,
    defaultScenes: 3,
  },
  {
    id: 'upload_enhance',
    label: 'Upload & Enhance',
    icon: 'auto_fix_high',
    description: 'Combine uploaded clips with voiceover, subtitles, music, logo & title cards.',
    defaultDurationSec: 5,
    defaultScenes: 3,
  },
] as const;
