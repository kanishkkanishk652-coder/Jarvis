import type { PublishingQueueOverview } from '../../types/publishing';
import { WORK_PLATFORMS } from '../../lib/socialFoundation';
import { SOCIAL_PLATFORM_META } from './socialMeta';

interface SocialSettingsPanelProps {
  workspaceConnected?: boolean;
  liveOverview?: PublishingQueueOverview | null;
  liveConnectedCount?: number | null;
  onOpenApiKeysModal?: () => void;
}

export function SocialSettingsPanel({
  workspaceConnected = false,
  liveOverview,
  liveConnectedCount,
  onOpenApiKeysModal,
}: SocialSettingsPanelProps) {
  const oauthConnected = liveConnectedCount ?? 0;
  const rows = [
    {
      label: 'Firestore data model (Phase 1)',
      value: 'Ready',
      detail: 'Extended WorkItem schema and 5 subcollections configured with security rules.',
      tone: 'text-secondary',
    },
    {
      label: 'Google Workspace (Gmail & Calendar)',
      value: workspaceConnected ? 'Connected' : 'Not Connected',
      detail: 'Used by AI Creator Studio for Gmail drafts.',
      tone: workspaceConnected ? 'text-secondary' : 'text-outline',
    },
    {
      label: 'Social platform OAuth APIs',
      value: oauthConnected > 0 ? `${oauthConnected} Connected` : 'Setup Required',
      detail:
        oauthConnected > 0
          ? `${oauthConnected} platform account(s) authorized via server-encrypted OAuth.`
          : 'Configure OAuth credentials in server secrets to connect Meta, YouTube, LinkedIn, X, Pinterest, and Threads.',
      tone: oauthConnected > 0 ? 'text-secondary' : 'text-primary',
    },
    {
      label: 'Media Library & Storage (Phase 3)',
      value: 'Ready',
      detail: 'Firebase Storage (originals + derivatives separated, storage.rules included) with IndexedDB support in Offline Local Mode. Deploy storage.rules in Firebase Console if uploads return unauthorized.',
      tone: 'text-secondary',
    },
    {
      label: 'Persistent publishing queue',
      value: liveOverview?.workerRunning ? `Active (${liveOverview.storageMode.toUpperCase()})` : 'Checking…',
      detail: liveOverview
        ? `Server background worker polling every ${Math.round(liveOverview.workerPollMs / 1000)}s with approval gate and duplicate prevention (${liveOverview.counts.total} total job(s)).`
        : 'Server-side SQLite publishing queue with atomic JSON fallback and hard approval gate.',
      tone: liveOverview?.workerRunning ? 'text-secondary' : 'text-outline',
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Settings
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Readiness summary for the Social Command Center and supported platform configuration.
          </p>
        </div>
        {onOpenApiKeysModal && (
          <button
            type="button"
            onClick={onOpenApiKeysModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[15px] text-primary" aria-hidden="true">
              vpn_key
            </span>
            <span>API Keys &amp; Providers</span>
          </button>
        )}
      </div>

      <div className="divide-y divide-outline-variant/60 border-t border-b border-outline-variant/60">
        {rows.map((row) => (
          <div
            key={row.label}
            className="py-3.5 flex flex-wrap items-start justify-between gap-3"
          >
            <div>
              <p className="font-label text-[13px] font-semibold text-on-surface">
                {row.label}
              </p>
              <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
                {row.detail}
              </p>
            </div>
            <span className={`font-mono text-[11px] shrink-0 ${row.tone}`}>
              {row.value}
            </span>
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="font-title text-[14px] font-semibold text-on-surface">
          Supported platforms ({WORK_PLATFORMS.length})
        </h4>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {WORK_PLATFORMS.map((p) => {
            const meta = SOCIAL_PLATFORM_META[p];
            return (
              <div
                key={p}
                className="rounded-md bg-surface-container border border-outline-variant px-3 py-2 flex items-center gap-2"
              >
                <span
                  className={`material-symbols-outlined text-[16px] ${meta.tone}`}
                  aria-hidden="true"
                >
                  {meta.icon}
                </span>
                <span className="font-label text-[12px] font-semibold text-on-surface truncate">
                  {meta.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
