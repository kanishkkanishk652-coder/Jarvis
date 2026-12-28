import type { SocialPlatform } from './jarvis';

export type SocialConnectionState =
  | 'connected_ready'
  | 'connected_missing_permissions'
  | 'api_setup_required'
  | 'manual_only'
  | 'unsupported_action';

export type AdapterOperationName =
  | 'connectAccount'
  | 'refreshAuthorization'
  | 'validateMedia'
  | 'prepareMedia'
  | 'uploadMedia'
  | 'publishContent'
  | 'getProcessingStatus'
  | 'verifyPublication'
  | 'getPostAnalytics'
  | 'disconnectAccount';

export type AdapterOperationAvailability =
  | 'supported'
  | 'manual_only'
  | 'missing_permissions'
  | 'api_setup_required'
  | 'unsupported';

export interface AdapterOperationStatus {
  operation: AdapterOperationName;
  availability: AdapterOperationAvailability;
  reason?: string;
}

export interface SocialOAuthPlatformSpec {
  platform: SocialPlatform;
  label: string;
  apiName: string;
  authorizeUrl: string;
  tokenUrl: string;
  docsUrl: string;
  developerPortalUrl: string;
  clientIdEnvVar: string;
  clientSecretEnvVar: string;
  requiredScopes: string[];
  optionalScopes: string[];
  supportsRefresh: boolean;
  supportsDirectPublish: boolean;
  supportsVideoUpload: boolean;
  supportsImageUpload: boolean;
  supportsAnalytics: boolean;
  supportsRevoke: boolean;
  usesPkce: boolean;
  usesBasicAuth: boolean;
  scopeSeparator: ' ' | ',';
  accountEligibility: string;
  mediaUploadFlow: string;
  metadataSupport: string;
  rateLimitNote: string;
  reviewRequirements: string;
}

/**
 * Public, token-free social account status returned to the browser.
 * Access tokens and refresh tokens NEVER appear on this interface.
 */
export interface SocialAccountPublicRecord {
  platform: SocialPlatform;
  label: string;
  apiName: string;
  connectionState: SocialConnectionState;
  statusLabel: string;
  apiConfigured: boolean;
  missingEnvVars: string[];
  connected: boolean;
  accountId?: string;
  externalAccountId?: string;
  handle?: string;
  displayName?: string;
  profileUrl?: string;
  avatarUrl?: string;
  requiredScopes: string[];
  optionalScopes: string[];
  grantedScopes: string[];
  missingScopes: string[];
  tokenExpiresAt?: string;
  tokenExpired: boolean;
  hasRefreshToken: boolean;
  supportsRefresh: boolean;
  supportsAnalytics: boolean;
  supportsDirectPublish: boolean;
  connectedAt?: string;
  updatedAt?: string;
  lastError?: string;
  clientIdEnvVar: string;
  clientSecretEnvVar: string;
  docsUrl: string;
  developerPortalUrl: string;
  accountEligibility: string;
  mediaUploadFlow: string;
  metadataSupport: string;
  rateLimitNote: string;
  reviewRequirements: string;
  operations: AdapterOperationStatus[];
}

export interface SocialAccountsApiResponse {
  ok: boolean;
  callbackUrl: string;
  authenticated: boolean;
  ownerKind: 'firebase' | 'session' | 'none';
  encryptionActive: boolean;
  encryptionKeySource: 'env_secret' | 'vault_secret' | 'ephemeral_memory';
  accounts: SocialAccountPublicRecord[];
}

export interface PostAnalyticsResult {
  ok: boolean;
  platform: SocialPlatform;
  externalPostId: string;
  supported: boolean;
  metrics?: Record<string, number | string | null>;
  fetchedAt?: string;
  errorClass?: 'unsupported_action' | 'missing_credentials' | 'missing_permissions' | 'token_expired' | 'rate_limited' | 'permanent';
  message: string;
}

export const CONNECTION_STATE_LABELS: Record<SocialConnectionState, string> = {
  connected_ready: 'Connected and ready',
  connected_missing_permissions: 'Connected but missing permissions',
  api_setup_required: 'API setup required',
  manual_only: 'Manual publishing only',
  unsupported_action: 'Unsupported action',
};

export const ADAPTER_OPERATION_LABELS: Record<AdapterOperationName, string> = {
  connectAccount: 'Connect Account',
  refreshAuthorization: 'Refresh Token',
  validateMedia: 'Validate Media',
  prepareMedia: 'Prepare Media',
  uploadMedia: 'Upload Media',
  publishContent: 'Publish Content',
  getProcessingStatus: 'Processing Status',
  verifyPublication: 'Verify Publication',
  getPostAnalytics: 'Post Analytics',
  disconnectAccount: 'Disconnect',
};
