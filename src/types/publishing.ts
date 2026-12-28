import type { SocialPlatform } from './jarvis';

export type PublishingApprovalStatus = 'pending' | 'approved' | 'rejected';

export type PublishingEngineStatus =
  | 'draft'
  | 'needs_approval'
  | 'scheduled'
  | 'queued'
  | 'publishing'
  | 'verifying'
  | 'retry_wait'
  | 'published'
  | 'failed'
  | 'cancelled'
  | 'manual_required';

export type PublishingErrorClass =
  | 'none'
  | 'transient'
  | 'rate_limited'
  | 'permanent'
  | 'token_expired'
  | 'unsupported_action'
  | 'missing_credentials'
  | 'verification_pending'
  | 'verification_failed';

export interface VariantPlatformSettings {
  visibility?: 'public' | 'unlisted' | 'private';
  category?: string;
  boardId?: string;
  firstComment?: string;
  callToAction?: string;
  linkUrl?: string;
  altText?: string;
  disableComments?: boolean;
  madeForKids?: boolean;
  shareToFeed?: boolean;
  allowRemix?: boolean;
}

export interface PublishingVariantRecord {
  id: string;
  contentId: string;
  campaignId?: string;
  platform: SocialPlatform;
  format: string;
  accountId?: string;
  mediaAssetIds: string[];
  mediaUrls?: string[];
  title: string;
  caption: string;
  description: string;
  tags: string[];
  hashtags: string[];
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  subtitleAssetId?: string;
  subtitleUrl?: string;
  settings: VariantPlatformSettings;
  scheduledAt?: string;
  timezone: string;
  approvalStatus: PublishingApprovalStatus;
  approvedAt?: string;
  approvedBy?: string;
  rejectedAt?: string;
  rejectedReason?: string;
  status: PublishingEngineStatus;
  externalPostId?: string;
  externalPostUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishAttemptLog {
  attempt: number;
  at: string;
  stage: 'dispatch' | 'upload' | 'verify' | 'cancel' | 'manual_fallback';
  outcome: 'ok' | 'retry' | 'failed' | 'manual_required' | 'verification_pending';
  errorClass?: PublishingErrorClass;
  httpStatus?: number;
  message: string;
  retryDelayMs?: number;
}

export interface ManualFallbackPackage {
  platform: SocialPlatform;
  format: string;
  title: string;
  caption: string;
  description: string;
  hashtags: string[];
  tags: string[];
  formattedCopy: string;
  mediaAssetIds: string[];
  mediaUrls: string[];
  thumbnailUrl?: string;
  subtitleUrl?: string;
  settings: VariantPlatformSettings;
  composerUrl?: string;
  reason: string;
  preparedAt: string;
}

export interface PublishingEngineJob {
  id: string;
  ownerId: string;
  contentId: string;
  contentTitle?: string;
  variantId: string;
  platform: SocialPlatform;
  accountId?: string;
  mode: 'api' | 'manual';
  scheduledAt?: string;
  timezone: string;
  nextRunAt?: string;
  status: PublishingEngineStatus;
  approvalStatus: PublishingApprovalStatus;
  approvedAt?: string;
  retryCount: number;
  maxRetries: number;
  errorClass: PublishingErrorClass;
  error?: string;
  externalPostId?: string;
  externalPostUrl?: string;
  creationContainerId?: string;
  verifiedAt?: string;
  verificationMethod?: string;
  idempotencyKey: string;
  manualPackage?: ManualFallbackPackage;
  attemptLogs: PublishAttemptLog[];
  startedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformPublisherCapability {
  platform: SocialPlatform;
  label: string;
  apiName: string;
  configured: boolean;
  missingEnvVars: string[];
  supportsDirectPublish: boolean;
  supportsVideoUpload: boolean;
  supportsImageUpload: boolean;
  supportsSchedulingNatively: boolean;
  supportsStatusVerification: boolean;
  notes: string;
  docsUrl: string;
  composerUrl: string;
}

export interface PublishingQueueOverview {
  storageMode: 'sqlite' | 'json-fallback';
  workerRunning: boolean;
  workerPollMs: number;
  lastTickAt?: string;
  serverTime: string;
  counts: {
    total: number;
    needs_approval: number;
    scheduled: number;
    queued: number;
    publishing: number;
    verifying: number;
    retry_wait: number;
    published: number;
    failed: number;
    cancelled: number;
    manual_required: number;
  };
  providers: PlatformPublisherCapability[];
}

export interface CampaignPublishSummary {
  contentId: string;
  contentTitle: string;
  total: number;
  published: number;
  failed: number;
  manualRequired: number;
  inProgress: number;
  cancelled: number;
  needsApproval: number;
  partialSuccess: boolean;
  jobs: PublishingEngineJob[];
}

export const PUBLISHING_STATUS_LABELS: Record<PublishingEngineStatus, string> = {
  draft: 'Draft',
  needs_approval: 'Needs Approval',
  scheduled: 'Scheduled',
  queued: 'Queued',
  publishing: 'Publishing',
  verifying: 'Verifying',
  retry_wait: 'Retrying',
  published: 'Verified Published',
  failed: 'Failed',
  cancelled: 'Cancelled',
  manual_required: 'Manual Required',
};

export const PUBLISHING_ERROR_CLASS_LABELS: Record<PublishingErrorClass, string> = {
  none: '',
  transient: 'Transient Error',
  rate_limited: 'Rate Limited',
  permanent: 'Permanent Error',
  token_expired: 'Token Expired',
  unsupported_action: 'Unsupported Action',
  missing_credentials: 'Awaiting Credentials',
  verification_pending: 'Verification Pending',
  verification_failed: 'Verification Failed',
};
