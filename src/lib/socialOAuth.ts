import type { SocialPlatform } from '../types/jarvis';
import type {
  PostAnalyticsResult,
  SocialAccountPublicRecord,
  SocialAccountsApiResponse,
} from '../types/socialOAuth';

async function getAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  try {
    const { auth } = await import('./firebase');
    const user = auth?.currentUser;
    if (user) {
      const token = await user.getIdToken();
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }
  } catch {
    // Unauthenticated / offline local mode — rely on HttpOnly session cookie
  }
  return headers;
}

export async function fetchSocialAccountsStatus(): Promise<SocialAccountsApiResponse> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/social/accounts', {
    method: 'GET',
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    throw new Error(`Could not load social account statuses (HTTP ${res.status}).`);
  }
  return (await res.json()) as SocialAccountsApiResponse;
}

export async function requestSocialOAuthUrl(platform: SocialPlatform): Promise<{
  ok: boolean;
  url?: string;
  redirectUri?: string;
  scopes?: string[];
  error?: string;
  missingEnvVars?: string[];
}> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/social/oauth/${encodeURIComponent(platform)}/url`, {
    method: 'GET',
    headers,
    credentials: 'include',
  });
  const data = (await res.json()) as {
    ok: boolean;
    url?: string;
    redirectUri?: string;
    scopes?: string[];
    error?: string;
    missingEnvVars?: string[];
  };
  return data;
}

export async function refreshSocialAccount(platform: SocialPlatform): Promise<{
  ok: boolean;
  account?: SocialAccountPublicRecord;
  error?: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/social/accounts/${encodeURIComponent(platform)}/refresh`, {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  return (await res.json()) as {
    ok: boolean;
    account?: SocialAccountPublicRecord;
    error?: string;
  };
}

export async function disconnectSocialAccount(platform: SocialPlatform): Promise<{
  ok: boolean;
  account?: SocialAccountPublicRecord;
  error?: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/social/accounts/${encodeURIComponent(platform)}/disconnect`, {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  return (await res.json()) as {
    ok: boolean;
    account?: SocialAccountPublicRecord;
    error?: string;
  };
}

export async function fetchPostAnalytics(
  platform: SocialPlatform,
  externalPostId: string
): Promise<PostAnalyticsResult> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/social/accounts/${encodeURIComponent(platform)}/analytics`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ externalPostId }),
  });
  return (await res.json()) as PostAnalyticsResult;
}

export function isTrustedOAuthOrigin(origin: string): boolean {
  return origin === window.location.origin;
}
