import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SocialAccount, SocialAnalytics, SocialPlatform } from '../../types/jarvis';
import type { PublishingEngineJob } from '../../types/publishing';
import type { PostAnalyticsResult, SocialAccountPublicRecord } from '../../types/socialOAuth';
import { fetchSocialAccountsStatus, fetchPostAnalytics } from '../../lib/socialOAuth';
import { fetchPublishingJobs } from '../../lib/publishingApi';
import { formatShortDate, SOCIAL_PLATFORM_META, type SocialSectionId } from './socialMeta';

interface SocialAnalyticsPanelProps {
  accounts: SocialAccount[];
  analytics: SocialAnalytics[];
  onNavigate: (section: SocialSectionId) => void;
}

type ReportTab = 'platforms' | 'posts' | 'trends' | 'campaigns' | 'top';

interface NormalizedSnapshot {
  id: string;
  platform: SocialPlatform;
  externalPostId?: string;
  title: string;
  campaignId?: string;
  capturedAt: string;
  views: number | null;
  impressions: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  clicks: number | null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function fmtMetric(v: number | null): string {
  return v === null ? 'N/A' : v.toLocaleString();
}

function calcEngagementRate(s: {
  views: number | null;
  impressions: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
}): string {
  const interactions = [s.likes, s.comments, s.shares, s.saves].filter((x): x is number => x !== null);
  const denom = s.reach ?? s.impressions ?? s.views;
  if (interactions.length === 0 || denom === null || denom <= 0) return 'N/A';
  const sum = interactions.reduce((a, b) => a + b, 0);
  return `${((sum / denom) * 100).toFixed(2)}%`;
}

function sumNullable(vals: Array<number | null>): number | null {
  const present = vals.filter((x): x is number => x !== null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0);
}

export function SocialAnalyticsPanel({
  analytics,
  onNavigate,
}: SocialAnalyticsPanelProps) {
  const [tab, setTab] = useState<ReportTab>('platforms');
  const [oauthAccounts, setOauthAccounts] = useState<SocialAccountPublicRecord[]>([]);
  const [publishedJobs, setPublishedJobs] = useState<PublishingEngineJob[]>([]);
  const [liveResults, setLiveResults] = useState<Record<string, PostAnalyticsResult>>({});
  const [syncingKey, setSyncingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadContext = useCallback(async () => {
    try {
      const [acctRes, jobRes] = await Promise.all([
        fetchSocialAccountsStatus().catch(() => null),
        fetchPublishingJobs().catch(() => ({ jobs: [] as PublishingEngineJob[] })),
      ]);
      if (acctRes?.accounts) setOauthAccounts(acctRes.accounts);
      setPublishedJobs(jobRes.jobs.filter((j) => j.status === 'published' && Boolean(j.externalPostId)));
    } catch {
      // keep existing empty states honestly
    }
  }, []);

  useEffect(() => {
    void loadContext();
  }, [loadContext]);

  const handleSyncPost = async (job: PublishingEngineJob) => {
    if (!job.externalPostId) return;
    setSyncingKey(job.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchPostAnalytics(job.platform, job.externalPostId);
      setLiveResults((prev) => ({ ...prev, [job.id]: res }));
      if (!res.ok) {
        setError(res.message);
      } else {
        setNotice(`Synced real metrics for ${SOCIAL_PLATFORM_META[job.platform].label} post (${job.externalPostId}).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Analytics sync failed.');
    } finally {
      setSyncingKey(null);
    }
  };

  // Combine only REAL snapshots (Firestore analytics rows + live official API syncs)
  const snapshots: NormalizedSnapshot[] = useMemo(() => {
    const out: NormalizedSnapshot[] = [];

    for (const row of analytics) {
      out.push({
        id: row.id,
        platform: row.platform,
        externalPostId: row.workItemId,
        title: row.period || `${SOCIAL_PLATFORM_META[row.platform].label} snapshot`,
        capturedAt: row.capturedAt,
        views: numOrNull(row.views),
        impressions: numOrNull(row.impressions),
        reach: numOrNull(row.reach),
        likes: numOrNull(row.likes),
        comments: numOrNull(row.comments),
        shares: numOrNull(row.shares),
        saves: null,
        clicks: numOrNull(row.clicks),
      });
    }

    for (const [jobId, res] of Object.entries(liveResults)) {
      if (!res.ok || !res.metrics) continue;
      const job = publishedJobs.find((j) => j.id === jobId);
      const m = res.metrics;
      out.push({
        id: `live-${jobId}`,
        platform: res.platform,
        externalPostId: res.externalPostId,
        title: job?.contentTitle || res.externalPostId,
        campaignId: job?.contentId,
        capturedAt: res.fetchedAt || new Date().toISOString(),
        views: numOrNull(m.views),
        impressions: numOrNull(m.impressions),
        reach: numOrNull(m.reach),
        likes: numOrNull(m.likes),
        comments: numOrNull(m.comments),
        shares: numOrNull(m.shares ?? m.reposts),
        saves: numOrNull(m.saves),
        clicks: numOrNull(m.pinClicks ?? m.clicks),
      });
    }

    return out;
  }, [analytics, liveResults, publishedJobs]);

  const totals = useMemo(
    () => ({
      views: sumNullable(snapshots.map((s) => s.views)),
      impressions: sumNullable(snapshots.map((s) => s.impressions)),
      reach: sumNullable(snapshots.map((s) => s.reach)),
      likes: sumNullable(snapshots.map((s) => s.likes)),
      comments: sumNullable(snapshots.map((s) => s.comments)),
      shares: sumNullable(snapshots.map((s) => s.shares)),
      saves: sumNullable(snapshots.map((s) => s.saves)),
      clicks: sumNullable(snapshots.map((s) => s.clicks)),
    }),
    [snapshots]
  );

  const byPlatform = useMemo(() => {
    const map = new Map<SocialPlatform, NormalizedSnapshot[]>();
    for (const s of snapshots) {
      const arr = map.get(s.platform) ?? [];
      arr.push(s);
      map.set(s.platform, arr);
    }
    return Array.from(map.entries()).map(([platform, rows]) => {
      const agg = {
        views: sumNullable(rows.map((r) => r.views)),
        impressions: sumNullable(rows.map((r) => r.impressions)),
        reach: sumNullable(rows.map((r) => r.reach)),
        likes: sumNullable(rows.map((r) => r.likes)),
        comments: sumNullable(rows.map((r) => r.comments)),
        shares: sumNullable(rows.map((r) => r.shares)),
        saves: sumNullable(rows.map((r) => r.saves)),
        clicks: sumNullable(rows.map((r) => r.clicks)),
      };
      return { platform, count: rows.length, ...agg, engRate: calcEngagementRate(agg) };
    });
  }, [snapshots]);

  const byDate = useMemo(() => {
    const map = new Map<string, NormalizedSnapshot[]>();
    for (const s of snapshots) {
      const day = s.capturedAt.slice(0, 10);
      const arr = map.get(day) ?? [];
      arr.push(s);
      map.set(day, arr);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, rows]) => ({
        date,
        count: rows.length,
        views: sumNullable(rows.map((r) => r.views)),
        impressions: sumNullable(rows.map((r) => r.impressions)),
        likes: sumNullable(rows.map((r) => r.likes)),
        comments: sumNullable(rows.map((r) => r.comments)),
        shares: sumNullable(rows.map((r) => r.shares)),
      }));
  }, [snapshots]);

  const byCampaign = useMemo(() => {
    const map = new Map<string, NormalizedSnapshot[]>();
    for (const s of snapshots) {
      const key = s.campaignId || 'uncategorized';
      const arr = map.get(key) ?? [];
      arr.push(s);
      map.set(key, arr);
    }
    return Array.from(map.entries()).map(([campaignId, rows]) => {
      const agg = {
        views: sumNullable(rows.map((r) => r.views)),
        impressions: sumNullable(rows.map((r) => r.impressions)),
        reach: sumNullable(rows.map((r) => r.reach)),
        likes: sumNullable(rows.map((r) => r.likes)),
        comments: sumNullable(rows.map((r) => r.comments)),
        shares: sumNullable(rows.map((r) => r.shares)),
        saves: sumNullable(rows.map((r) => r.saves)),
        clicks: sumNullable(rows.map((r) => r.clicks)),
      };
      return {
        campaignId,
        label: rows[0]?.title || campaignId,
        postCount: rows.length,
        ...agg,
        engRate: calcEngagementRate(agg),
      };
    });
  }, [snapshots]);

  const topPosts = useMemo(() => {
    return [...snapshots].sort((a, b) => {
      const score = (s: NormalizedSnapshot) =>
        (s.likes ?? 0) + (s.comments ?? 0) * 2 + (s.shares ?? 0) * 3 + (s.saves ?? 0) * 2 + (s.views ?? 0) * 0.01;
      return score(b) - score(a);
    });
  }, [snapshots]);

  const connectedCount = oauthAccounts.filter((a) => a.connected).length;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Analytics
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Official platform API metrics only. Unavailable metrics show <span className="font-mono text-outline">N/A</span> (never substituted with zero).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-outline">
            {connectedCount} connected · {snapshots.length} real snapshots
          </span>
          <button
            type="button"
            onClick={() => void loadContext()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">refresh</span>
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* KPI Strip — distinguishes N/A from 0 explicitly */}
      <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2">
        {[
          { label: 'Views', val: fmtMetric(totals.views) },
          { label: 'Impr.', val: fmtMetric(totals.impressions) },
          { label: 'Reach', val: fmtMetric(totals.reach) },
          { label: 'Likes', val: fmtMetric(totals.likes) },
          { label: 'Comments', val: fmtMetric(totals.comments) },
          { label: 'Shares', val: fmtMetric(totals.shares) },
          { label: 'Saves', val: fmtMetric(totals.saves) },
          { label: 'Clicks', val: fmtMetric(totals.clicks) },
          { label: 'Eng. Rate', val: calcEngagementRate(totals) },
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="rounded-md bg-surface-container border border-outline-variant px-2.5 py-2 flex flex-col"
          >
            <span className="font-mono text-[9px] uppercase text-outline">{kpi.label}</span>
            <span
              className={`font-headline text-[15px] font-semibold tabular-nums mt-0.5 ${
                kpi.val === 'N/A' ? 'text-outline' : 'text-on-surface'
              }`}
            >
              {kpi.val}
            </span>
          </div>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded-lg bg-error/10 border border-error/40 px-4 py-2 text-[12px] text-error font-body">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg bg-secondary/10 border border-secondary/40 px-4 py-2 text-[12px] text-secondary font-body">
          {notice}
        </div>
      )}

      {/* Sync published posts from official APIs */}
      {publishedJobs.length > 0 && (
        <section className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-2">
          <h4 className="font-title text-[13px] font-semibold text-on-surface">
            Sync verified published posts ({publishedJobs.length})
          </h4>
          <div className="divide-y divide-outline-variant/50">
            {publishedJobs.map((job) => {
              const pMeta = SOCIAL_PLATFORM_META[job.platform];
              const isLinkedIn = job.platform === 'linkedin';
              return (
                <div key={job.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className={`font-mono text-[11px] font-semibold ${pMeta.tone}`}>{pMeta.label}</span>{' '}
                    <span className="font-body text-[12px] text-on-surface">{job.contentTitle || job.externalPostId}</span>
                    {isLinkedIn && (
                      <span className="font-mono text-[10px] text-outline ml-2">
                        (personal post analytics restricted by LinkedIn API)
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={isLinkedIn || syncingKey === job.id}
                    onClick={() => void handleSyncPost(job)}
                    className={`px-2.5 py-1 rounded font-label text-[11px] font-semibold border ${
                      isLinkedIn
                        ? 'border-outline-variant text-outline cursor-not-allowed'
                        : 'border-secondary/40 bg-secondary/10 text-secondary hover:bg-secondary/20 cursor-pointer'
                    }`}
                  >
                    {syncingKey === job.id ? 'Syncing…' : isLinkedIn ? 'Unsupported' : 'Sync metrics'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Report Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant w-fit" role="tablist">
        {(
          [
            ['platforms', 'Per-Platform'],
            ['posts', 'Per-Post'],
            ['trends', 'Date Trends'],
            ['campaigns', 'Campaigns'],
            ['top', 'Top Performing'],
          ] as Array<[ReportTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold cursor-pointer ${
              tab === id ? 'bg-surface-container-high text-primary' : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {snapshots.length === 0 ? (
        <div className="rounded-lg bg-surface-container border border-outline-variant p-8 text-center flex flex-col items-center gap-3">
          <span className="material-symbols-outlined text-[30px] text-outline" aria-hidden="true">
            insights
          </span>
          <div>
            <p className="font-label text-[14px] font-semibold text-on-surface">
              No real analytics snapshots collected yet
            </p>
            <p className="font-body text-[12px] text-on-surface-variant mt-1 max-w-lg">
              Jarvis never fabricates analytics data. Connect platform OAuth accounts and sync verified published posts to populate per-platform, per-post, trend, campaign, and top-content reports.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('accounts')}
              className="px-4 py-2 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-secondary cursor-pointer"
            >
              Connected Accounts
            </button>
            <button
              type="button"
              onClick={() => onNavigate('queue')}
              className="px-4 py-2 rounded-md bg-surface-container border border-outline-variant font-label text-[12px] font-semibold text-on-surface-variant hover:border-primary cursor-pointer"
            >
              Publishing Queue
            </button>
          </div>
        </div>
      ) : tab === 'platforms' ? (
        <div className="overflow-x-auto border-t border-b border-outline-variant/60">
          <table className="w-full text-left border-collapse min-w-[680px]">
            <thead>
              <tr className="border-b border-outline-variant/60 font-mono text-[10px] uppercase text-outline">
                <th className="py-2 pr-3">Platform</th>
                <th className="py-2 pr-3 text-right">Posts</th>
                <th className="py-2 pr-3 text-right">Views</th>
                <th className="py-2 pr-3 text-right">Impr.</th>
                <th className="py-2 pr-3 text-right">Reach</th>
                <th className="py-2 pr-3 text-right">Likes</th>
                <th className="py-2 pr-3 text-right">Comments</th>
                <th className="py-2 pr-3 text-right">Shares</th>
                <th className="py-2 pr-3 text-right">Saves</th>
                <th className="py-2 pr-3 text-right">Clicks</th>
                <th className="py-2 text-right">Eng. Rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/40 text-[12px] font-body text-on-surface tabular-nums">
              {byPlatform.map((row) => (
                <tr key={row.platform}>
                  <td className="py-2.5 pr-3 font-label font-semibold">{SOCIAL_PLATFORM_META[row.platform].label}</td>
                  <td className="py-2.5 pr-3 text-right">{row.count}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.views)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.impressions)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.reach)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.likes)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.comments)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.shares)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.saves)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.clicks)}</td>
                  <td className="py-2.5 text-right font-mono">{row.engRate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : tab === 'posts' || tab === 'top' ? (
        <div className="overflow-x-auto border-t border-b border-outline-variant/60">
          <table className="w-full text-left border-collapse min-w-[680px]">
            <thead>
              <tr className="border-b border-outline-variant/60 font-mono text-[10px] uppercase text-outline">
                <th className="py-2 pr-3">Content</th>
                <th className="py-2 pr-3">Platform</th>
                <th className="py-2 pr-3 text-right">Views</th>
                <th className="py-2 pr-3 text-right">Likes</th>
                <th className="py-2 pr-3 text-right">Comments</th>
                <th className="py-2 pr-3 text-right">Shares</th>
                <th className="py-2 pr-3 text-right">Saves</th>
                <th className="py-2 pr-3 text-right">Eng. Rate</th>
                <th className="py-2 text-right">Captured</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/40 text-[12px] font-body text-on-surface tabular-nums">
              {(tab === 'top' ? topPosts : snapshots).map((row) => (
                <tr key={row.id}>
                  <td className="py-2.5 pr-3 font-label font-semibold truncate max-w-[200px]">{row.title}</td>
                  <td className="py-2.5 pr-3 text-on-surface-variant">{SOCIAL_PLATFORM_META[row.platform].label}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.views)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.likes)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.comments)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.shares)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.saves)}</td>
                  <td className="py-2.5 pr-3 text-right font-mono">{calcEngagementRate(row)}</td>
                  <td className="py-2.5 text-right font-mono text-[11px] text-outline">{formatShortDate(row.capturedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : tab === 'trends' ? (
        <div className="overflow-x-auto border-t border-b border-outline-variant/60">
          <table className="w-full text-left border-collapse min-w-[540px]">
            <thead>
              <tr className="border-b border-outline-variant/60 font-mono text-[10px] uppercase text-outline">
                <th className="py-2 pr-3">Date</th>
                <th className="py-2 pr-3 text-right">Snapshots</th>
                <th className="py-2 pr-3 text-right">Views</th>
                <th className="py-2 pr-3 text-right">Impressions</th>
                <th className="py-2 pr-3 text-right">Likes</th>
                <th className="py-2 pr-3 text-right">Comments</th>
                <th className="py-2 text-right">Shares</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/40 text-[12px] font-body text-on-surface tabular-nums">
              {byDate.map((row) => (
                <tr key={row.date}>
                  <td className="py-2.5 pr-3 font-mono">{row.date}</td>
                  <td className="py-2.5 pr-3 text-right">{row.count}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.views)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.impressions)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.likes)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.comments)}</td>
                  <td className="py-2.5 text-right">{fmtMetric(row.shares)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto border-t border-b border-outline-variant/60">
          <table className="w-full text-left border-collapse min-w-[600px]">
            <thead>
              <tr className="border-b border-outline-variant/60 font-mono text-[10px] uppercase text-outline">
                <th className="py-2 pr-3">Campaign</th>
                <th className="py-2 pr-3 text-right">Posts</th>
                <th className="py-2 pr-3 text-right">Views</th>
                <th className="py-2 pr-3 text-right">Reach</th>
                <th className="py-2 pr-3 text-right">Likes</th>
                <th className="py-2 pr-3 text-right">Comments</th>
                <th className="py-2 pr-3 text-right">Shares</th>
                <th className="py-2 text-right">Eng. Rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/40 text-[12px] font-body text-on-surface tabular-nums">
              {byCampaign.map((row) => (
                <tr key={row.campaignId}>
                  <td className="py-2.5 pr-3 font-label font-semibold truncate max-w-[200px]">{row.label}</td>
                  <td className="py-2.5 pr-3 text-right">{row.postCount}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.views)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.reach)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.likes)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.comments)}</td>
                  <td className="py-2.5 pr-3 text-right">{fmtMetric(row.shares)}</td>
                  <td className="py-2.5 text-right font-mono">{row.engRate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Honest Platform Analytics Support Matrix */}
      <div className="rounded-lg bg-surface-container-lowest border border-outline-variant/60 p-3 text-[11px] font-body text-on-surface-variant">
        <span className="font-mono text-[10px] uppercase text-outline block mb-1">
          Official API metric availability
        </span>
        YouTube (views, likes, comments) · X (impressions, likes, replies, reposts, quotes) · Facebook Pages (likes, comments, shares) · Instagram (reach, likes, comments, shares, saved; requires <span className="font-mono">instagram_business_manage_insights</span>) · Threads (views, likes, replies, reposts, quotes; requires <span className="font-mono">threads_manage_insights</span>) · Pinterest (impressions, saves, pin clicks; Business account) · LinkedIn personal profiles (restricted / unsupported).
      </div>
    </div>
  );
}
