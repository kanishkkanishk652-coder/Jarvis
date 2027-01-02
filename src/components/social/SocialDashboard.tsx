import type {
  PublishingJob,
  SocialAccount,
  WorkItem,
} from '../../types/jarvis';
import type { PublishingQueueOverview } from '../../types/publishing';
import {
  SOCIAL_PLATFORM_META,
  WORK_STATUS_LABELS,
  type SocialSectionId,
} from './socialMeta';
import { SocialAutopilotCard } from './SocialAutopilotCard';
import type { WorkPlatform } from '../../types/jarvis';

interface SocialDashboardProps {
  items: WorkItem[];
  accounts: SocialAccount[];
  jobs: PublishingJob[];
  liveOverview?: PublishingQueueOverview | null;
  liveConnectedCount?: number | null;
  onNavigate: (section: SocialSectionId) => void;
  onOpenApiKeysModal?: () => void;
  onAskJarvisCreate?: (payload: {
    platform: WorkPlatform;
    format: string;
    topic: string;
  }) => void;
}

export function SocialDashboard({
  items,
  accounts,
  jobs,
  liveOverview,
  liveConnectedCount,
  onNavigate,
  onOpenApiKeysModal,
  onAskJarvisCreate,
}: SocialDashboardProps) {
  const draftsCount = items.filter(
    (i) => i.status === 'idea' || i.status === 'drafted'
  ).length;
  const readyItemsCount = items.filter((i) => i.status === 'ready').length;
  const readyCount = Math.max(readyItemsCount, liveOverview?.counts.needs_approval ?? 0);
  const publishedItemsCount = items.filter((i) => i.status === 'published').length;
  const publishedCount = Math.max(publishedItemsCount, liveOverview?.counts.published ?? 0);

  const scheduledJobsCount = Math.max(
    jobs.filter((j) => j.status === 'scheduled').length,
    liveOverview?.counts.scheduled ?? 0
  );
  const scheduledItemsCount = items.filter(
    (i) => Boolean(i.scheduledAt) && i.status !== 'published'
  ).length;
  const scheduledCount = Math.max(scheduledJobsCount, scheduledItemsCount);

  const failedJobsCount = Math.max(
    jobs.filter((j) => j.status === 'failed').length,
    liveOverview?.counts.failed ?? 0
  );
  const connectedAccountsCount =
    liveConnectedCount ?? accounts.filter((a) => a.status === 'connected').length;

  const metrics: Array<{
    label: string;
    value: number;
    note: string;
    accent: string;
    target: SocialSectionId;
  }> = [
    {
      label: 'Total content items',
      value: items.length,
      note: items.length === 0 ? 'No items saved yet' : 'Across all platforms',
      accent: 'text-on-surface',
      target: 'studio',
    },
    {
      label: 'Drafts',
      value: draftsCount,
      note: 'Ideas & drafted copy',
      accent: 'text-on-surface-variant',
      target: 'studio',
    },
    {
      label: 'Ready for approval',
      value: readyCount,
      note: 'Awaiting review',
      accent: 'text-primary',
      target: 'queue',
    },
    {
      label: 'Scheduled posts',
      value: scheduledCount,
      note: scheduledCount === 0 ? 'None scheduled' : 'Queued with dates',
      accent: 'text-tertiary',
      target: 'calendar',
    },
    {
      label: 'Published posts',
      value: publishedCount,
      note: 'Marked or verified published',
      accent: 'text-secondary',
      target: 'history',
    },
    {
      label: 'Failed posts',
      value: failedJobsCount,
      note: failedJobsCount === 0 ? 'No failed jobs' : 'Needs attention',
      accent: failedJobsCount > 0 ? 'text-error' : 'text-on-surface-variant',
      target: 'history',
    },
    {
      label: 'Connected accounts',
      value: connectedAccountsCount,
      note:
        connectedAccountsCount === 0 ? 'Setup required' : 'Active OAuth links',
      accent: connectedAccountsCount > 0 ? 'text-secondary' : 'text-primary',
      target: 'accounts',
    },
  ];

  const recentItems = items.slice(0, 6);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Overview
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            {liveOverview?.workerRunning
              ? `Live workspace and persistent publishing queue (${liveOverview.storageMode.toUpperCase()}). ${connectedAccountsCount > 0 ? `${connectedAccountsCount} account(s) connected.` : 'Connect social OAuth accounts to enable automated publishing.'}`
              : 'Live counts from your saved workspace items.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('studio')}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-primary"
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            add
          </span>
          <span>Create content</span>
        </button>
      </div>

      {/* Metrics grid */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
        {metrics.map((metric) => (
          <button
            key={metric.label}
            type="button"
            onClick={() => onNavigate(metric.target)}
            className="text-left rounded-lg bg-surface-container border border-outline-variant p-4 hover:border-primary/40 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
          >
            <span className="block font-label text-[12px] font-medium text-on-surface-variant">
              {metric.label}
            </span>
            <span
              className={`block font-headline text-[24px] leading-[30px] font-semibold tabular-nums mt-1 ${metric.accent}`}
            >
              {metric.value}
            </span>
            <span className="block font-mono text-[11px] text-outline mt-1">
              {metric.note}
            </span>
          </button>
        ))}
      </div>

      <SocialAutopilotCard
        connectedAccountsCount={connectedAccountsCount}
        onNavigate={onNavigate}
        onOpenApiKeysModal={onOpenApiKeysModal}
        onAskJarvisCreate={onAskJarvisCreate}
      />

      {/* Setup Banner */}
      <div className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className="material-symbols-outlined text-[20px] text-primary mt-0.5 shrink-0"
            aria-hidden="true"
          >
            info
          </span>
          <div className="min-w-0">
            <p className="font-label text-[13px] font-semibold text-on-surface">
              Approval-first social publishing
            </p>
            <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
              Connect your official platform OAuth accounts and register your AI video/voice keys to generate videos, thumbnails, captions, and upload directly from the Publishing Queue after your approval.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('accounts')}
          className="px-3.5 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-secondary cursor-pointer whitespace-nowrap"
        >
          Manage accounts
        </button>
      </div>

      {/* Recent Activity */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h4 className="font-title text-[14px] font-semibold text-on-surface">
            Recent activity
          </h4>
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => onNavigate('studio')}
              className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
            >
              Open studio
            </button>
          )}
        </div>

        {recentItems.length === 0 ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-6 text-center">
            <p className="font-body text-[13px] text-on-surface-variant">
              No content activity yet. Create your first draft in AI Creator Studio or ask Jarvis by voice.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-outline-variant/60 border-t border-b border-outline-variant/60">
            {recentItems.map((item) => {
              const meta = SOCIAL_PLATFORM_META[item.platform];
              return (
                <div
                  key={item.id}
                  className="py-3 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`material-symbols-outlined text-[18px] shrink-0 ${meta.tone}`}
                      aria-hidden="true"
                    >
                      {meta.icon}
                    </span>
                    <div className="min-w-0">
                      <p className="font-label text-[13px] font-semibold text-on-surface truncate">
                        {item.title}
                      </p>
                      <p className="font-mono text-[11px] text-on-surface-variant truncate">
                        {meta.label} · {item.format} · {WORK_STATUS_LABELS[item.status]}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('studio')}
                    className="font-label text-[12px] font-semibold text-secondary hover:underline cursor-pointer shrink-0"
                  >
                    Open
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
