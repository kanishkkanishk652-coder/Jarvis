import type { SocialPlatform } from '../types/jarvis';
import type {
  CampaignPublishSummary,
  PublishingEngineJob,
  PublishingQueueOverview,
  PublishingVariantRecord,
  VariantPlatformSettings,
} from '../types/publishing';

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
    // Offline / local dev mode uses HttpOnly session cookie
  }
  return headers;
}

export async function fetchPublishingOverview(): Promise<PublishingQueueOverview & { ok: boolean }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/publishing/overview', { headers, credentials: 'include' });
  if (!res.ok) throw new Error(`Failed to load publishing overview (HTTP ${res.status})`);
  return (await res.json()) as PublishingQueueOverview & { ok: boolean };
}

export async function fetchPublishingVariants(): Promise<PublishingVariantRecord[]> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/publishing/variants', { headers, credentials: 'include' });
  if (!res.ok) throw new Error(`Failed to load variants (HTTP ${res.status})`);
  const data = (await res.json()) as { variants: PublishingVariantRecord[] };
  return data.variants || [];
}

export async function fetchPublishingJobs(): Promise<{
  jobs: PublishingEngineJob[];
  campaigns: CampaignPublishSummary[];
}> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/publishing/jobs', { headers, credentials: 'include' });
  if (!res.ok) throw new Error(`Failed to load publishing jobs (HTTP ${res.status})`);
  const data = (await res.json()) as {
    jobs: PublishingEngineJob[];
    campaigns: CampaignPublishSummary[];
  };
  return { jobs: data.jobs || [], campaigns: data.campaigns || [] };
}

export async function createBulkVariants(payload: {
  contentId: string;
  platforms: SocialPlatform[];
  format?: string;
  title: string;
  caption: string;
  description?: string;
  hashtags?: string[];
  tags?: string[];
  mediaUrls?: string[];
  timezone: string;
  settings?: VariantPlatformSettings;
}): Promise<PublishingVariantRecord[]> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch('/api/publishing/variants/bulk', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { ok: boolean; variants?: PublishingVariantRecord[]; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to create variants');
  return data.variants || [];
}

export async function updatePublishingVariant(
  id: string,
  patch: Partial<PublishingVariantRecord>
): Promise<PublishingVariantRecord> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers,
    credentials: 'include',
    body: JSON.stringify(patch),
  });
  const data = (await res.json()) as { ok: boolean; variant?: PublishingVariantRecord; error?: string };
  if (!res.ok || !data.ok || !data.variant) throw new Error(data.error || 'Failed to update variant');
  return data.variant;
}

export async function deletePublishingVariant(id: string): Promise<void> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers,
    credentials: 'include',
  });
  if (!res.ok) throw new Error('Failed to delete variant');
}

export async function approvePublishingVariant(id: string): Promise<PublishingVariantRecord> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  const data = (await res.json()) as { ok: boolean; variant?: PublishingVariantRecord; error?: string };
  if (!res.ok || !data.ok || !data.variant) throw new Error(data.error || 'Failed to approve variant');
  return data.variant;
}

export async function rejectPublishingVariant(id: string, reason?: string): Promise<PublishingVariantRecord> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ reason }),
  });
  const data = (await res.json()) as { ok: boolean; variant?: PublishingVariantRecord; error?: string };
  if (!res.ok || !data.ok || !data.variant) throw new Error(data.error || 'Failed to reject variant');
  return data.variant;
}

export async function schedulePublishingVariant(
  id: string,
  scheduledAtIso: string,
  timezone: string,
  mode: 'api' | 'manual' = 'api'
): Promise<{ job: PublishingEngineJob; duplicatePrevented?: boolean }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}/schedule`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ scheduledAt: scheduledAtIso, timezone, mode }),
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; duplicatePrevented?: boolean; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to schedule variant');
  return { job: data.job, duplicatePrevented: data.duplicatePrevented };
}

export async function publishPublishingVariantNow(
  id: string,
  timezone: string,
  mode: 'api' | 'manual' = 'api'
): Promise<{ job: PublishingEngineJob; duplicatePrevented?: boolean }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/variants/${encodeURIComponent(id)}/publish-now`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ timezone, mode }),
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; duplicatePrevented?: boolean; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to publish variant');
  return { job: data.job, duplicatePrevented: data.duplicatePrevented };
}

export async function cancelPublishingJobApi(id: string, reason?: string): Promise<PublishingEngineJob> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/jobs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ reason }),
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to cancel job');
  return data.job;
}

export async function reschedulePublishingJobApi(
  id: string,
  scheduledAtIso: string,
  timezone: string
): Promise<PublishingEngineJob> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/jobs/${encodeURIComponent(id)}/reschedule`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ scheduledAt: scheduledAtIso, timezone }),
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to reschedule job');
  return data.job;
}

export async function retryPublishingJobApi(id: string): Promise<PublishingEngineJob> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/jobs/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to retry job');
  return data.job;
}

export async function verifyPublishingJobApi(id: string): Promise<PublishingEngineJob> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/jobs/${encodeURIComponent(id)}/verify`, {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to verify job');
  return data.job;
}

export async function markManualJobDoneApi(id: string, externalPostUrl?: string): Promise<PublishingEngineJob> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/publishing/jobs/${encodeURIComponent(id)}/mark-manual-done`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ externalPostUrl }),
  });
  const data = (await res.json()) as { ok: boolean; job?: PublishingEngineJob; error?: string };
  if (!res.ok || !data.ok || !data.job) throw new Error(data.error || 'Failed to confirm manual post');
  return data.job;
}
