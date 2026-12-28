import { Fragment, useEffect, useMemo, useState } from 'react';
import type { PublishingJob, SocialPlatform, WorkItem } from '../../types/jarvis';
import {
  PUBLISHING_ERROR_CLASS_LABELS,
  PUBLISHING_STATUS_LABELS,
  type PublishingEngineJob,
} from '../../types/publishing';
import { fetchPublishingJobs } from '../../lib/publishingApi';
import {
  CONNECTABLE_PLATFORMS,
  formatShortDate,
  SOCIAL_PLATFORM_META,
} from './socialMeta';

interface SocialPublishingHistoryProps {
  items: WorkItem[];
  jobs: PublishingJob[];
}

function safeExternalUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function SocialPublishingHistory({
  items,
}: SocialPublishingHistoryProps) {
  const [engineJobs, setEngineJobs] = useState<PublishingEngineJob[]>([]);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [platformFilter, setPlatformFilter] = useState<'all' | SocialPlatform>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'published' | 'failed' | 'cancelled' | 'manual_required'>('all');

  useEffect(() => {
    let active = true;
    void fetchPublishingJobs()
      .then((res) => {
        if (active) setEngineJobs(res.jobs);
      })
      .catch(() => {
        // Ignore transient read error
      });
    return () => {
      active = false;
    };
  }, []);

  const q = search.trim().toLowerCase();

  const finishedJobs = useMemo(() => {
    return engineJobs
      .filter((j) => ['published', 'failed', 'cancelled', 'manual_required'].includes(j.status))
      .filter((j) => (platformFilter === 'all' ? true : j.platform === platformFilter))
      .filter((j) => (statusFilter === 'all' ? true : j.status === statusFilter))
      .filter((j) => {
        if (!q) return true;
        return [
          j.contentTitle || '',
          j.platform,
          j.accountId || '',
          j.externalPostId || '',
          j.error || '',
          j.variantId,
        ].some((f) => f.toLowerCase().includes(q));
      });
  }, [engineJobs, platformFilter, statusFilter, q]);

  const publishedItems = useMemo(() => {
    return items
      .filter((i) => i.status === 'published')
      .filter((i) => (platformFilter === 'all' ? true : i.platform === platformFilter))
      .filter((i) => (statusFilter === 'all' || statusFilter === 'published'))
      .filter((i) => {
        if (!q) return true;
        return [i.title, i.platform, i.format, i.externalPostId || ''].some((f) =>
          f.toLowerCase().includes(q)
        );
      });
  }, [items, platformFilter, statusFilter, q]);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
          Publishing History
        </h3>
        <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
          Search and filter verified publications, failures, manual fallbacks, destination accounts, and external links.
        </p>
      </div>

      {/* Search & Filter bar */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search title, account, post ID, or error…"
          aria-label="Search publishing history"
          className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
        />
        <select
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value as 'all' | SocialPlatform)}
          aria-label="Filter by platform"
          className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
        >
          <option value="all">All platforms</option>
          {CONNECTABLE_PLATFORMS.map((p) => (
            <option key={p} value={p}>
              {SOCIAL_PLATFORM_META[p].label}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(e.target.value as 'all' | 'published' | 'failed' | 'cancelled' | 'manual_required')
          }
          aria-label="Filter by status"
          className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
        >
          <option value="all">All statuses</option>
          <option value="published">Published</option>
          <option value="failed">Failed</option>
          <option value="manual_required">Manual Required</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>

      <section className="flex flex-col gap-2.5">
        <h4 className="font-title text-[14px] font-semibold text-on-surface">
          Backend job logs ({finishedJobs.length})
        </h4>
        {finishedJobs.length === 0 ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-5 text-center">
            <p className="font-body text-[12px] text-on-surface-variant">
              No publishing job records match the current filter.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto border-t border-b border-outline-variant/60">
            <table className="w-full text-left border-collapse min-w-[740px]">
              <thead>
                <tr className="border-b border-outline-variant/60 font-mono text-[10px] uppercase text-outline">
                  <th className="py-2 pr-3">Platform</th>
                  <th className="py-2 pr-3">Account</th>
                  <th className="py-2 pr-3">Content Title</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Failure / Note</th>
                  <th className="py-2 text-right">Link / Logs</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/40 text-[12px] font-body text-on-surface">
                {finishedJobs.map((job) => {
                  const meta = SOCIAL_PLATFORM_META[job.platform];
                  const isExpanded = expandedJobId === job.id;
                  const safeUrl = safeExternalUrl(job.externalPostUrl);
                  return (
                    <Fragment key={job.id}>
                      <tr>
                        <td className={`py-2.5 pr-3 font-mono text-[11px] font-semibold ${meta.tone}`}>
                          {meta.label}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-on-surface-variant">
                          {job.accountId || 'Default / unconnected'}
                        </td>
                        <td className="py-2.5 pr-3 font-label font-semibold truncate max-w-[180px]">
                          {job.contentTitle || job.variantId}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px]">
                          {PUBLISHING_STATUS_LABELS[job.status]}
                          {job.errorClass !== 'none' ? ` · ${PUBLISHING_ERROR_CLASS_LABELS[job.errorClass]}` : ''}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-on-surface-variant whitespace-nowrap">
                          {formatShortDate(job.completedAt ?? job.updatedAt)}
                        </td>
                        <td className="py-2.5 pr-3 text-[11px] text-error/90 max-w-[200px] truncate" title={job.error || ''}>
                          {job.error || (job.verificationMethod ? `Verified (${job.verificationMethod})` : '—')}
                        </td>
                        <td className="py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            {safeUrl ? (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-label text-[11px] font-semibold text-secondary hover:underline"
                              >
                                Open post
                              </a>
                            ) : (
                              <span className="font-mono text-[10px] text-outline">—</span>
                            )}
                            {job.attemptLogs.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setExpandedJobId(isExpanded ? null : job.id)}
                                className="font-label text-[11px] text-on-surface-variant hover:text-primary cursor-pointer"
                              >
                                {isExpanded ? 'Hide' : `Logs (${job.attemptLogs.length})`}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr>
                          <td colSpan={7} className="pb-3 pt-1">
                            <div className="rounded bg-surface-container-lowest border border-outline-variant/60 p-2.5 flex flex-col gap-1">
                              {job.externalPostId && (
                                <p className="font-mono text-[10px] text-outline">
                                  External Post ID: {job.externalPostId}
                                </p>
                              )}
                              {job.attemptLogs.map((log, i) => (
                                <p key={i} className="font-mono text-[10px] text-on-surface-variant">
                                  [{new Date(log.at).toLocaleString()}] {log.stage.toUpperCase()} → {log.outcome}: {log.message}
                                </p>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2.5">
        <h4 className="font-title text-[14px] font-semibold text-on-surface">
          Creator Hub items marked published ({publishedItems.length})
        </h4>
        {publishedItems.length === 0 ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-5 text-center">
            <p className="font-body text-[12px] text-on-surface-variant">
              No published Creator Hub items match the current filter.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-outline-variant/60 border-t border-b border-outline-variant/60">
            {publishedItems.map((item) => {
              const meta = SOCIAL_PLATFORM_META[item.platform];
              return (
                <div key={item.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-label text-[13px] font-semibold text-on-surface truncate">
                      {item.title}
                    </p>
                    <p className="font-mono text-[11px] text-on-surface-variant">
                      {meta.label} · {item.format}
                      {item.publishedAt ? ` · ${formatShortDate(item.publishedAt)}` : ''}
                    </p>
                  </div>
                  {safeExternalUrl(item.externalPostUrl) ? (
                    <a
                      href={safeExternalUrl(item.externalPostUrl)!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-label text-[12px] font-semibold text-secondary hover:underline shrink-0"
                    >
                      Open post
                    </a>
                  ) : (
                    <span className="font-mono text-[11px] text-outline shrink-0">
                      No external link
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
