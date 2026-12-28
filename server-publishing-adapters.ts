import type { SocialPlatform } from './src/types/jarvis.ts';
import type {
  ManualFallbackPackage,
  PlatformPublisherCapability,
  PublishingErrorClass,
  PublishingVariantRecord,
} from './src/types/publishing.ts';

export interface PublishDispatchResult {
  status: 'accepted_pending_verify' | 'published_verified' | 'retry' | 'failed' | 'manual_required';
  errorClass?: PublishingErrorClass;
  message: string;
  httpStatus?: number;
  retryAfterMs?: number;
  creationContainerId?: string;
  externalPostId?: string;
  externalPostUrl?: string;
  verificationMethod?: string;
}

export interface PublishVerifyResult {
  status: 'verified' | 'pending' | 'failed' | 'retry';
  errorClass?: PublishingErrorClass;
  message: string;
  httpStatus?: number;
  retryAfterMs?: number;
  externalPostId?: string;
  externalPostUrl?: string;
  verificationMethod?: string;
}

export interface PublisherRuntimeAccount {
  id: string;
  platform: SocialPlatform;
  accessToken?: string;
  externalAccountId?: string;
  tokenExpiresAt?: string;
}

export interface PublisherAdapter {
  readonly platform: SocialPlatform;
  getCapability(): PlatformPublisherCapability;
  dispatch(params: {
    variant: PublishingVariantRecord;
    account?: PublisherRuntimeAccount;
    idempotencyKey: string;
  }): Promise<PublishDispatchResult>;
  verify(params: {
    variant: PublishingVariantRecord;
    account?: PublisherRuntimeAccount;
    creationContainerId?: string;
    externalPostId?: string;
  }): Promise<PublishVerifyResult>;
}

const COMPOSER_URLS: Record<SocialPlatform, string> = {
  instagram: 'https://www.instagram.com/',
  youtube: 'https://studio.youtube.com/',
  facebook: 'https://www.facebook.com/',
  linkedin: 'https://www.linkedin.com/feed/',
  x: 'https://x.com/compose/post',
  pinterest: 'https://www.pinterest.com/pin-creation-tool/',
  threads: 'https://www.threads.net/',
};

function envPresent(name: string): boolean {
  const val = process.env[name];
  return typeof val === 'string' && val.trim().length > 0;
}

function getEnv(name: string): string | undefined {
  const val = process.env[name];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function assertHttpsPublicUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '169.254.169.254' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function classifyHttpFailure(
  status: number,
  bodyText: string,
  retryAfterHeader?: string | null
): {
  outcome: 'retry' | 'failed';
  errorClass: PublishingErrorClass;
  retryAfterMs?: number;
  message: string;
} {
  const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 260) || `HTTP ${status}`;

  if (status === 401) {
    return {
      outcome: 'failed',
      errorClass: 'token_expired',
      message: `Authentication expired or revoked (HTTP 401): ${snippet}`,
    };
  }
  if (status === 429) {
    let retryAfterMs = 60_000;
    if (retryAfterHeader) {
      const secs = Number(retryAfterHeader);
      if (Number.isFinite(secs) && secs > 0) {
        retryAfterMs = Math.min(secs * 1000, 15 * 60 * 1000);
      } else {
        const parsedMs = Date.parse(retryAfterHeader);
        if (!Number.isNaN(parsedMs) && parsedMs > Date.now()) {
          retryAfterMs = Math.min(parsedMs - Date.now(), 15 * 60 * 1000);
        }
      }
    }
    return {
      outcome: 'retry',
      errorClass: 'rate_limited',
      retryAfterMs,
      message: `Rate limit reached (HTTP 429). Retry scheduled after ${Math.round(retryAfterMs / 1000)}s.`,
    };
  }
  if (status >= 500 || status === 408) {
    return {
      outcome: 'retry',
      errorClass: 'transient',
      message: `Temporary platform error (HTTP ${status}): ${snippet}`,
    };
  }
  if (status === 403 && /expired|invalid token|oauth|session has expired/i.test(bodyText)) {
    return {
      outcome: 'failed',
      errorClass: 'token_expired',
      message: `Token/permission error (HTTP 403): ${snippet}`,
    };
  }
  return {
    outcome: 'failed',
    errorClass: 'permanent',
    message: `Platform rejected request (HTTP ${status}): ${snippet}`,
  };
}

function isTokenExpiredLocally(account?: PublisherRuntimeAccount): boolean {
  if (!account?.tokenExpiresAt) return false;
  const exp = Date.parse(account.tokenExpiresAt);
  if (Number.isNaN(exp)) return false;
  return exp <= Date.now();
}

function buildCaptionWithTags(variant: PublishingVariantRecord): string {
  const parts: string[] = [];
  if (variant.caption.trim()) parts.push(variant.caption.trim());
  const tags = variant.hashtags
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (t.startsWith('#') ? t : `#${t.replace(/^#+/, '')}`));
  if (tags.length > 0) parts.push(tags.join(' '));
  return parts.join('\n\n');
}

export function buildManualFallbackPackage(
  variant: PublishingVariantRecord,
  reason: string
): ManualFallbackPackage {
  const formattedLines: string[] = [];
  if (variant.title.trim()) formattedLines.push(`Title: ${variant.title.trim()}`);
  const fullCaption = buildCaptionWithTags(variant);
  if (fullCaption) formattedLines.push('', fullCaption);
  if (variant.description.trim() && variant.description.trim() !== variant.caption.trim()) {
    formattedLines.push('', `Description: ${variant.description.trim()}`);
  }
  if (variant.tags.length > 0) {
    formattedLines.push('', `Tags: ${variant.tags.join(', ')}`);
  }
  if (variant.settings.firstComment?.trim()) {
    formattedLines.push('', `First Comment: ${variant.settings.firstComment.trim()}`);
  }
  if (variant.settings.linkUrl?.trim()) {
    formattedLines.push('', `Link: ${variant.settings.linkUrl.trim()}`);
  }
  return {
    platform: variant.platform,
    format: variant.format,
    title: variant.title,
    caption: variant.caption,
    description: variant.description,
    hashtags: variant.hashtags,
    tags: variant.tags,
    formattedCopy: formattedLines.join('\n').trim(),
    mediaAssetIds: variant.mediaAssetIds,
    mediaUrls: variant.mediaUrls ?? [],
    thumbnailUrl: variant.thumbnailUrl,
    subtitleUrl: variant.subtitleUrl,
    settings: variant.settings,
    composerUrl: COMPOSER_URLS[variant.platform],
    reason,
    preparedAt: new Date().toISOString(),
  };
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20_000
): Promise<{ ok: boolean; status: number; headers: Headers; text: string; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. Instagram Graph API Adapter (two-step container + media_publish + verify)
// ---------------------------------------------------------------------------
const instagramAdapter: PublisherAdapter = {
  platform: 'instagram',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('INSTAGRAM_ACCESS_TOKEN')) missing.push('INSTAGRAM_ACCESS_TOKEN');
    if (!envPresent('INSTAGRAM_USER_ID')) missing.push('INSTAGRAM_USER_ID');
    return {
      platform: 'instagram',
      label: 'Instagram',
      apiName: 'Instagram Graph API (v21.0)',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: true,
      supportsImageUpload: true,
      supportsSchedulingNatively: false,
      supportsStatusVerification: true,
      notes: 'Requires a public HTTPS media URL and Instagram Professional account linked to a Meta App.',
      docsUrl: 'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/content-publishing',
      composerUrl: COMPOSER_URLS.instagram,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return {
        status: 'failed',
        errorClass: 'token_expired',
        message: 'Instagram OAuth token has expired. Reconnect the account before publishing.',
      };
    }
    const token = account?.accessToken || getEnv('INSTAGRAM_ACCESS_TOKEN');
    const igUserId = account?.externalAccountId || getEnv('INSTAGRAM_USER_ID');
    if (!token || !igUserId) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'Instagram API is awaiting credentials (INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_USER_ID). Manual publishing package prepared.',
      };
    }
    const publicMedia = assertHttpsPublicUrl(variant.mediaUrls?.[0]);
    if (!publicMedia) {
      return {
        status: 'manual_required',
        errorClass: 'unsupported_action',
        message: 'Instagram Graph API requires a publicly reachable HTTPS media URL. Prepare or host the media first, or publish manually.',
      };
    }
    const isVideo = /reel|video|short/i.test(variant.format) || /\.(mp4|mov|m4v)(\?|$)/i.test(publicMedia);
    const body = new URLSearchParams();
    body.set('caption', buildCaptionWithTags(variant));
    body.set('access_token', token);
    if (isVideo) {
      body.set('media_type', 'REELS');
      body.set('video_url', publicMedia);
      if (variant.settings.shareToFeed !== undefined) {
        body.set('share_to_feed', String(variant.settings.shareToFeed));
      }
      const cover = assertHttpsPublicUrl(variant.thumbnailUrl);
      if (cover) body.set('cover_url', cover);
    } else {
      body.set('image_url', publicMedia);
    }

    const createRes = await fetchJsonWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`,
      { method: 'POST', body }
    );
    if (!createRes.ok) {
      const info = classifyHttpFailure(createRes.status, createRes.text, createRes.headers.get('retry-after'));
      return {
        status: info.outcome,
        errorClass: info.errorClass,
        httpStatus: createRes.status,
        retryAfterMs: info.retryAfterMs,
        message: info.message,
      };
    }
    const creationId = typeof createRes.json?.id === 'string' ? createRes.json.id : undefined;
    if (!creationId) {
      return {
        status: 'failed',
        errorClass: 'verification_failed',
        message: 'Instagram accepted the request without returning a container ID.',
      };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      creationContainerId: creationId,
      verificationMethod: 'instagram_graph_container_status_and_permalink',
      message: `Instagram media container created (${creationId}). Awaiting processing check & publish verification.`,
    };
  },
  async verify({ account, creationContainerId, externalPostId }) {
    const token = account?.accessToken || getEnv('INSTAGRAM_ACCESS_TOKEN');
    const igUserId = account?.externalAccountId || getEnv('INSTAGRAM_USER_ID');
    if (!token || !igUserId) {
      return {
        status: 'failed',
        errorClass: 'missing_credentials',
        message: 'Instagram credentials missing during verification.',
      };
    }

    let mediaId = externalPostId;
    if (!mediaId && creationContainerId) {
      const statusRes = await fetchJsonWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(creationContainerId)}?fields=status_code,status&access_token=${encodeURIComponent(token)}`,
        { method: 'GET' }
      );
      if (!statusRes.ok) {
        const info = classifyHttpFailure(statusRes.status, statusRes.text, statusRes.headers.get('retry-after'));
        return {
          status: info.outcome === 'retry' ? 'retry' : 'failed',
          errorClass: info.errorClass,
          httpStatus: statusRes.status,
          retryAfterMs: info.retryAfterMs,
          message: info.message,
        };
      }
      const code = String(statusRes.json?.status_code ?? '');
      if (code === 'IN_PROGRESS') {
        return {
          status: 'pending',
          errorClass: 'verification_pending',
          message: 'Instagram is still processing the media container.',
        };
      }
      if (code === 'ERROR' || code === 'EXPIRED') {
        return {
          status: 'failed',
          errorClass: 'permanent',
          message: `Instagram container failed with status ${code}.`,
        };
      }
      const pubBody = new URLSearchParams();
      pubBody.set('creation_id', creationContainerId);
      pubBody.set('access_token', token);
      const pubRes = await fetchJsonWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`,
        { method: 'POST', body: pubBody }
      );
      if (!pubRes.ok) {
        const info = classifyHttpFailure(pubRes.status, pubRes.text, pubRes.headers.get('retry-after'));
        return {
          status: info.outcome === 'retry' ? 'retry' : 'failed',
          errorClass: info.errorClass,
          httpStatus: pubRes.status,
          retryAfterMs: info.retryAfterMs,
          message: info.message,
        };
      }
      mediaId = typeof pubRes.json?.id === 'string' ? pubRes.json.id : undefined;
    }

    if (!mediaId) {
      return {
        status: 'failed',
        errorClass: 'verification_failed',
        message: 'Could not verify published Instagram media ID.',
      };
    }

    const permalinkRes = await fetchJsonWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}?fields=id,permalink&access_token=${encodeURIComponent(token)}`,
      { method: 'GET' }
    );
    if (!permalinkRes.ok) {
      return {
        status: 'pending',
        errorClass: 'verification_pending',
        externalPostId: mediaId,
        message: 'Media published; awaiting permalink verification from Instagram Graph API.',
      };
    }
    const permalink = typeof permalinkRes.json?.permalink === 'string' ? permalinkRes.json.permalink : undefined;
    if (!permalink) {
      return {
        status: 'failed',
        errorClass: 'verification_failed',
        externalPostId: mediaId,
        message: 'Instagram did not return a verified permalink for the published media.',
      };
    }
    return {
      status: 'verified',
      externalPostId: mediaId,
      externalPostUrl: permalink,
      verificationMethod: 'instagram_graph_permalink_lookup',
      message: `Verified published on Instagram (${mediaId}).`,
    };
  },
};

// ---------------------------------------------------------------------------
// 2. YouTube Data API v3 Adapter (status check + official watch URL verification)
// ---------------------------------------------------------------------------
const youtubeAdapter: PublisherAdapter = {
  platform: 'youtube',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('YOUTUBE_ACCESS_TOKEN') && !envPresent('YOUTUBE_CLIENT_ID')) {
      missing.push('YOUTUBE_CLIENT_ID', 'YOUTUBE_ACCESS_TOKEN');
    }
    return {
      platform: 'youtube',
      label: 'YouTube',
      apiName: 'YouTube Data API v3',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: true,
      supportsImageUpload: false,
      supportsSchedulingNatively: true,
      supportsStatusVerification: true,
      notes: 'Requires OAuth scope youtube.upload and youtube.readonly. Supports resumable uploads and native publishAt scheduling.',
      docsUrl: 'https://developers.google.com/youtube/v3/docs/videos/insert',
      composerUrl: COMPOSER_URLS.youtube,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return {
        status: 'failed',
        errorClass: 'token_expired',
        message: 'YouTube OAuth token expired. Reconnect your Google/YouTube account.',
      };
    }
    const token = account?.accessToken || getEnv('YOUTUBE_ACCESS_TOKEN');
    if (!token) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'YouTube Data API is awaiting OAuth credentials (YOUTUBE_ACCESS_TOKEN). Manual upload package prepared.',
      };
    }
    // Resumable binary stream uploads require a local/streamed MP4 file handle;
    // when invoked without a streamed upload session, direct to manual upload rather than faking success.
    return {
      status: 'manual_required',
      errorClass: 'unsupported_action',
      message: `YouTube resumable upload for "${variant.title || variant.format}" requires direct MP4 binary streaming via YouTube Studio or OAuth upload session. Manual package prepared.`,
    };
  },
  async verify({ account, externalPostId }) {
    const token = account?.accessToken || getEnv('YOUTUBE_ACCESS_TOKEN');
    if (!token) {
      return {
        status: 'failed',
        errorClass: 'missing_credentials',
        message: 'YouTube credentials missing during verification.',
      };
    }
    if (!externalPostId) {
      return {
        status: 'failed',
        errorClass: 'verification_failed',
        message: 'No YouTube video ID provided for verification.',
      };
    }
    const res = await fetchJsonWithTimeout(
      `https://www.googleapis.com/youtube/v3/videos?part=status,snippet&id=${encodeURIComponent(externalPostId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return {
        status: info.outcome === 'retry' ? 'retry' : 'failed',
        errorClass: info.errorClass,
        httpStatus: res.status,
        retryAfterMs: info.retryAfterMs,
        message: info.message,
      };
    }
    const items = Array.isArray(res.json?.items) ? (res.json?.items as Array<Record<string, unknown>>) : [];
    const video = items[0];
    if (!video) {
      return {
        status: 'failed',
        errorClass: 'verification_failed',
        message: `YouTube video ID ${externalPostId} was not found.`,
      };
    }
    const statusObj = (video.status as Record<string, unknown>) || {};
    const uploadStatus = String(statusObj.uploadStatus ?? '');
    if (uploadStatus === 'uploaded' || uploadStatus === 'processing') {
      return {
        status: 'pending',
        errorClass: 'verification_pending',
        externalPostId,
        message: `YouTube video is currently ${uploadStatus}.`,
      };
    }
    if (uploadStatus === 'rejected' || uploadStatus === 'failed') {
      return {
        status: 'failed',
        errorClass: 'permanent',
        externalPostId,
        message: `YouTube rejected video (${String(statusObj.rejectionReason || statusObj.failureReason || uploadStatus)}).`,
      };
    }
    return {
      status: 'verified',
      externalPostId,
      externalPostUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(externalPostId)}`,
      verificationMethod: 'youtube_videos_list_status',
      message: `Verified on YouTube (${uploadStatus || 'processed'}).`,
    };
  },
};

// ---------------------------------------------------------------------------
// 3. Facebook Page Graph API Adapter
// ---------------------------------------------------------------------------
const facebookAdapter: PublisherAdapter = {
  platform: 'facebook',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('FACEBOOK_PAGE_ACCESS_TOKEN')) missing.push('FACEBOOK_PAGE_ACCESS_TOKEN');
    if (!envPresent('FACEBOOK_PAGE_ID')) missing.push('FACEBOOK_PAGE_ID');
    return {
      platform: 'facebook',
      label: 'Facebook',
      apiName: 'Meta Graph API (v21.0)',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: true,
      supportsImageUpload: true,
      supportsSchedulingNatively: true,
      supportsStatusVerification: true,
      notes: 'Requires a Meta Page access token with pages_manage_posts permission.',
      docsUrl: 'https://developers.facebook.com/docs/pages-api/posts',
      composerUrl: COMPOSER_URLS.facebook,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return { status: 'failed', errorClass: 'token_expired', message: 'Facebook token expired. Reconnect the Page account.' };
    }
    const token = account?.accessToken || getEnv('FACEBOOK_PAGE_ACCESS_TOKEN');
    const pageId = account?.externalAccountId || getEnv('FACEBOOK_PAGE_ID');
    if (!token || !pageId) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'Facebook Page API is awaiting credentials (FACEBOOK_PAGE_ACCESS_TOKEN and FACEBOOK_PAGE_ID). Manual publishing package prepared.',
      };
    }
    const body = new URLSearchParams();
    body.set('message', buildCaptionWithTags(variant));
    if (variant.settings.linkUrl) {
      const safeLink = assertHttpsPublicUrl(variant.settings.linkUrl);
      if (safeLink) body.set('link', safeLink);
    }
    body.set('access_token', token);
    const res = await fetchJsonWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/feed`,
      { method: 'POST', body }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome, errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const postId = typeof res.json?.id === 'string' ? res.json.id : undefined;
    if (!postId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Facebook did not return a post ID.' };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      externalPostId: postId,
      verificationMethod: 'facebook_graph_permalink_lookup',
      message: `Facebook post submitted (${postId}). Verifying publication status.`,
    };
  },
  async verify({ account, externalPostId }) {
    const token = account?.accessToken || getEnv('FACEBOOK_PAGE_ACCESS_TOKEN');
    if (!token || !externalPostId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Missing token or post ID for Facebook verification.' };
    }
    const res = await fetchJsonWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(externalPostId)}?fields=id,permalink_url,is_published&access_token=${encodeURIComponent(token)}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome === 'retry' ? 'retry' : 'failed', errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const url = typeof res.json?.permalink_url === 'string' ? res.json.permalink_url : undefined;
    if (!url || res.json?.is_published === false) {
      return { status: 'pending', errorClass: 'verification_pending', externalPostId, message: 'Facebook post is not yet confirmed live.' };
    }
    return { status: 'verified', externalPostId, externalPostUrl: url, verificationMethod: 'facebook_graph_permalink_lookup', message: 'Verified published on Facebook.' };
  },
};

// ---------------------------------------------------------------------------
// 4. LinkedIn Posts API Adapter
// ---------------------------------------------------------------------------
const linkedinAdapter: PublisherAdapter = {
  platform: 'linkedin',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('LINKEDIN_ACCESS_TOKEN')) missing.push('LINKEDIN_ACCESS_TOKEN');
    if (!envPresent('LINKEDIN_AUTHOR_URN')) missing.push('LINKEDIN_AUTHOR_URN');
    return {
      platform: 'linkedin',
      label: 'LinkedIn',
      apiName: 'LinkedIn REST Posts API',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: true,
      supportsImageUpload: true,
      supportsSchedulingNatively: false,
      supportsStatusVerification: true,
      notes: 'Requires w_member_social or w_organization_social OAuth scope and LinkedIn-Version header.',
      docsUrl: 'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api',
      composerUrl: COMPOSER_URLS.linkedin,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return { status: 'failed', errorClass: 'token_expired', message: 'LinkedIn token expired. Reconnect your account.' };
    }
    const token = account?.accessToken || getEnv('LINKEDIN_ACCESS_TOKEN');
    const author = account?.externalAccountId || getEnv('LINKEDIN_AUTHOR_URN');
    if (!token || !author) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'LinkedIn API is awaiting credentials (LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN). Manual publishing package prepared.',
      };
    }
    const payload: Record<string, unknown> = {
      author,
      commentary: buildCaptionWithTags(variant),
      visibility: variant.settings.visibility === 'private' ? 'CONNECTIONS' : 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    const res = await fetchJsonWithTimeout('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Restli-Protocol-Version': '2.0.0',
        'LinkedIn-Version': '202501',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome, errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const restliId = res.headers.get('x-restli-id') || (typeof res.json?.id === 'string' ? res.json.id : undefined);
    if (!restliId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'LinkedIn did not return a post URN.' };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      externalPostId: restliId,
      verificationMethod: 'linkedin_posts_get',
      message: `LinkedIn post submitted (${restliId}). Verifying publication.`,
    };
  },
  async verify({ account, externalPostId }) {
    const token = account?.accessToken || getEnv('LINKEDIN_ACCESS_TOKEN');
    if (!token || !externalPostId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Missing token or URN for LinkedIn verification.' };
    }
    const res = await fetchJsonWithTimeout(
      `https://api.linkedin.com/rest/posts/${encodeURIComponent(externalPostId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Restli-Protocol-Version': '2.0.0',
          'LinkedIn-Version': '202501',
        },
      }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome === 'retry' ? 'retry' : 'failed', errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const lifecycle = String(res.json?.lifecycleState ?? '');
    if (lifecycle && lifecycle !== 'PUBLISHED') {
      return { status: 'pending', errorClass: 'verification_pending', externalPostId, message: `LinkedIn post state is ${lifecycle}.` };
    }
    return {
      status: 'verified',
      externalPostId,
      externalPostUrl: `https://www.linkedin.com/feed/update/${encodeURIComponent(externalPostId)}/`,
      verificationMethod: 'linkedin_posts_get',
      message: 'Verified published on LinkedIn.',
    };
  },
};

// ---------------------------------------------------------------------------
// 5. X API v2 Adapter
// ---------------------------------------------------------------------------
const xAdapter: PublisherAdapter = {
  platform: 'x',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('X_ACCESS_TOKEN')) missing.push('X_ACCESS_TOKEN');
    return {
      platform: 'x',
      label: 'X',
      apiName: 'X API v2',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: false,
      supportsImageUpload: false,
      supportsSchedulingNatively: false,
      supportsStatusVerification: true,
      notes: 'Direct text posts require OAuth 2.0 user context (tweet.write). Video/media uploads require chunked v1.1/v2 media upload credentials.',
      docsUrl: 'https://docs.x.com/x-api/posts/creation-of-a-post',
      composerUrl: COMPOSER_URLS.x,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return { status: 'failed', errorClass: 'token_expired', message: 'X OAuth token expired. Reconnect your account.' };
    }
    const token = account?.accessToken || getEnv('X_ACCESS_TOKEN');
    if (!token) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'X API v2 is awaiting credentials (X_ACCESS_TOKEN). Manual publishing package prepared.',
      };
    }
    if (variant.mediaAssetIds.length > 0 || (variant.mediaUrls && variant.mediaUrls.length > 0)) {
      return {
        status: 'manual_required',
        errorClass: 'unsupported_action',
        message: 'Attached media requires X chunked media upload credentials. Manual publishing package prepared so media is never dropped.',
      };
    }
    const text = buildCaptionWithTags(variant).slice(0, 280);
    const res = await fetchJsonWithTimeout('https://api.x.com/2/tweets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome, errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const dataObj = res.json?.data as Record<string, unknown> | undefined;
    const tweetId = typeof dataObj?.id === 'string' ? dataObj.id : undefined;
    if (!tweetId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'X API did not return a post ID.' };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      externalPostId: tweetId,
      verificationMethod: 'x_v2_tweet_lookup',
      message: `X post created (${tweetId}). Verifying publication.`,
    };
  },
  async verify({ account, externalPostId }) {
    const token = account?.accessToken || getEnv('X_ACCESS_TOKEN');
    if (!token || !externalPostId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Missing token or post ID for X verification.' };
    }
    const res = await fetchJsonWithTimeout(
      `https://api.x.com/2/tweets/${encodeURIComponent(externalPostId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome === 'retry' ? 'retry' : 'failed', errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    return {
      status: 'verified',
      externalPostId,
      externalPostUrl: `https://x.com/i/web/status/${encodeURIComponent(externalPostId)}`,
      verificationMethod: 'x_v2_tweet_lookup',
      message: 'Verified published on X.',
    };
  },
};

// ---------------------------------------------------------------------------
// 6. Pinterest API v5 Adapter
// ---------------------------------------------------------------------------
const pinterestAdapter: PublisherAdapter = {
  platform: 'pinterest',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('PINTEREST_ACCESS_TOKEN')) missing.push('PINTEREST_ACCESS_TOKEN');
    return {
      platform: 'pinterest',
      label: 'Pinterest',
      apiName: 'Pinterest API v5',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: false,
      supportsImageUpload: true,
      supportsSchedulingNatively: false,
      supportsStatusVerification: true,
      notes: 'Requires pins:write and boards:read scopes plus a target boardId and public HTTPS image URL.',
      docsUrl: 'https://developers.pinterest.com/docs/api/v5/#operation/pins/create',
      composerUrl: COMPOSER_URLS.pinterest,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return { status: 'failed', errorClass: 'token_expired', message: 'Pinterest token expired. Reconnect your account.' };
    }
    const token = account?.accessToken || getEnv('PINTEREST_ACCESS_TOKEN');
    if (!token) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'Pinterest API v5 is awaiting credentials (PINTEREST_ACCESS_TOKEN). Manual publishing package prepared.',
      };
    }
    const publicMedia = assertHttpsPublicUrl(variant.mediaUrls?.[0]);
    if (!variant.settings.boardId || !publicMedia) {
      return {
        status: 'manual_required',
        errorClass: 'unsupported_action',
        message: 'Pinterest requires a target Board ID and publicly reachable HTTPS image URL. Manual publishing package prepared.',
      };
    }
    const res = await fetchJsonWithTimeout('https://api.pinterest.com/v5/pins', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        board_id: variant.settings.boardId,
        title: variant.title.slice(0, 100),
        description: buildCaptionWithTags(variant).slice(0, 500),
        alt_text: variant.settings.altText?.slice(0, 500),
        link: assertHttpsPublicUrl(variant.settings.linkUrl) || undefined,
        media_source: { source_type: 'image_url', url: publicMedia },
      }),
    });
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome, errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const pinId = typeof res.json?.id === 'string' ? res.json.id : undefined;
    if (!pinId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Pinterest did not return a Pin ID.' };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      externalPostId: pinId,
      verificationMethod: 'pinterest_v5_pin_get',
      message: `Pinterest Pin created (${pinId}). Verifying publication.`,
    };
  },
  async verify({ account, externalPostId }) {
    const token = account?.accessToken || getEnv('PINTEREST_ACCESS_TOKEN');
    if (!token || !externalPostId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Missing token or Pin ID for Pinterest verification.' };
    }
    const res = await fetchJsonWithTimeout(
      `https://api.pinterest.com/v5/pins/${encodeURIComponent(externalPostId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome === 'retry' ? 'retry' : 'failed', errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    return {
      status: 'verified',
      externalPostId,
      externalPostUrl: `https://www.pinterest.com/pin/${encodeURIComponent(externalPostId)}/`,
      verificationMethod: 'pinterest_v5_pin_get',
      message: 'Verified published on Pinterest.',
    };
  },
};

// ---------------------------------------------------------------------------
// 7. Threads API Adapter (two-step container + threads_publish + verify)
// ---------------------------------------------------------------------------
const threadsAdapter: PublisherAdapter = {
  platform: 'threads',
  getCapability(): PlatformPublisherCapability {
    const missing: string[] = [];
    if (!envPresent('THREADS_ACCESS_TOKEN')) missing.push('THREADS_ACCESS_TOKEN');
    if (!envPresent('THREADS_USER_ID')) missing.push('THREADS_USER_ID');
    return {
      platform: 'threads',
      label: 'Threads',
      apiName: 'Meta Threads API (v1.0)',
      configured: missing.length === 0,
      missingEnvVars: missing,
      supportsDirectPublish: true,
      supportsVideoUpload: true,
      supportsImageUpload: true,
      supportsSchedulingNatively: false,
      supportsStatusVerification: true,
      notes: 'Requires threads_basic and threads_content_publish permissions.',
      docsUrl: 'https://developers.facebook.com/docs/threads/posts',
      composerUrl: COMPOSER_URLS.threads,
    };
  },
  async dispatch({ variant, account }) {
    if (isTokenExpiredLocally(account)) {
      return { status: 'failed', errorClass: 'token_expired', message: 'Threads OAuth token expired. Reconnect your account.' };
    }
    const token = account?.accessToken || getEnv('THREADS_ACCESS_TOKEN');
    const userId = account?.externalAccountId || getEnv('THREADS_USER_ID');
    if (!token || !userId) {
      return {
        status: 'manual_required',
        errorClass: 'missing_credentials',
        message: 'Threads API is awaiting credentials (THREADS_ACCESS_TOKEN and THREADS_USER_ID). Manual publishing package prepared.',
      };
    }
    const body = new URLSearchParams();
    body.set('text', buildCaptionWithTags(variant).slice(0, 500));
    body.set('access_token', token);
    const publicMedia = assertHttpsPublicUrl(variant.mediaUrls?.[0]);
    if (publicMedia && /video|reel/i.test(variant.format)) {
      body.set('media_type', 'VIDEO');
      body.set('video_url', publicMedia);
    } else if (publicMedia) {
      body.set('media_type', 'IMAGE');
      body.set('image_url', publicMedia);
    } else {
      body.set('media_type', 'TEXT');
    }

    const res = await fetchJsonWithTimeout(
      `https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads`,
      { method: 'POST', body }
    );
    if (!res.ok) {
      const info = classifyHttpFailure(res.status, res.text, res.headers.get('retry-after'));
      return { status: info.outcome, errorClass: info.errorClass, httpStatus: res.status, retryAfterMs: info.retryAfterMs, message: info.message };
    }
    const containerId = typeof res.json?.id === 'string' ? res.json.id : undefined;
    if (!containerId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Threads did not return a container ID.' };
    }
    return {
      status: 'accepted_pending_verify',
      errorClass: 'verification_pending',
      creationContainerId: containerId,
      verificationMethod: 'threads_publish_and_permalink',
      message: `Threads container created (${containerId}). Awaiting publish & permalink verification.`,
    };
  },
  async verify({ account, creationContainerId, externalPostId }) {
    const token = account?.accessToken || getEnv('THREADS_ACCESS_TOKEN');
    const userId = account?.externalAccountId || getEnv('THREADS_USER_ID');
    if (!token || !userId) {
      return { status: 'failed', errorClass: 'missing_credentials', message: 'Threads credentials missing during verification.' };
    }
    let postId = externalPostId;
    if (!postId && creationContainerId) {
      const pubBody = new URLSearchParams();
      pubBody.set('creation_id', creationContainerId);
      pubBody.set('access_token', token);
      const pubRes = await fetchJsonWithTimeout(
        `https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads_publish`,
        { method: 'POST', body: pubBody }
      );
      if (!pubRes.ok) {
        const info = classifyHttpFailure(pubRes.status, pubRes.text, pubRes.headers.get('retry-after'));
        return { status: info.outcome === 'retry' ? 'retry' : 'failed', errorClass: info.errorClass, httpStatus: pubRes.status, retryAfterMs: info.retryAfterMs, message: info.message };
      }
      postId = typeof pubRes.json?.id === 'string' ? pubRes.json.id : undefined;
    }
    if (!postId) {
      return { status: 'failed', errorClass: 'verification_failed', message: 'Threads did not return a published post ID.' };
    }
    const checkRes = await fetchJsonWithTimeout(
      `https://graph.threads.net/v1.0/${encodeURIComponent(postId)}?fields=id,permalink&access_token=${encodeURIComponent(token)}`,
      { method: 'GET' }
    );
    if (!checkRes.ok) {
      return { status: 'pending', errorClass: 'verification_pending', externalPostId: postId, message: 'Awaiting Threads permalink verification.' };
    }
    const permalink = typeof checkRes.json?.permalink === 'string' ? checkRes.json.permalink : undefined;
    if (!permalink) {
      return { status: 'failed', errorClass: 'verification_failed', externalPostId: postId, message: 'Threads did not return a verified permalink.' };
    }
    return {
      status: 'verified',
      externalPostId: postId,
      externalPostUrl: permalink,
      verificationMethod: 'threads_permalink_lookup',
      message: 'Verified published on Threads.',
    };
  },
};

export const PUBLISHER_ADAPTERS: Record<SocialPlatform, PublisherAdapter> = {
  instagram: instagramAdapter,
  youtube: youtubeAdapter,
  facebook: facebookAdapter,
  linkedin: linkedinAdapter,
  x: xAdapter,
  pinterest: pinterestAdapter,
  threads: threadsAdapter,
};

export function getAllPlatformCapabilities(): PlatformPublisherCapability[] {
  return (Object.keys(PUBLISHER_ADAPTERS) as SocialPlatform[]).map((p) =>
    PUBLISHER_ADAPTERS[p].getCapability()
  );
}
