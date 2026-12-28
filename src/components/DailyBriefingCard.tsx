import { memo, useState } from 'react';
import type { BriefingTab, CommItem, GmailDraftItem, ScheduleItem } from '../types/jarvis';

interface DailyBriefingCardProps {
  activeTab: BriefingTab;
  onTabChange: (tab: BriefingTab) => void;
  schedule: ScheduleItem[];
  comms: CommItem[];
  drafts: GmailDraftItem[];
  loadingSchedule: boolean;
  loadingComms: boolean;
  loadingDrafts: boolean;
  scheduleError: string | null;
  commsError: string | null;
  onRefresh: () => void;
  onReconnect: () => void;
  onSelectScheduleItem: (item: ScheduleItem) => void;
  onDraftReplyWithJarvis: (comm: CommItem) => void;
  onComposeReplyModal: (comm: CommItem) => void;
  onComposeNewEmail: () => void;
  onOpenDraftModal: (draft: GmailDraftItem) => void;
  onDeleteDraft: (draftId: string) => void;
}

export const DailyBriefingCard = memo(function DailyBriefingCard({
  activeTab,
  onTabChange,
  schedule,
  comms,
  drafts,
  loadingSchedule,
  loadingComms,
  loadingDrafts,
  scheduleError,
  commsError,
  onRefresh,
  onReconnect,
  onSelectScheduleItem,
  onDraftReplyWithJarvis,
  onComposeReplyModal,
  onComposeNewEmail,
  onOpenDraftModal,
  onDeleteDraft,
}: DailyBriefingCardProps) {
  const [commsSubTab, setCommsSubTab] = useState<'inbox' | 'drafts'>('inbox');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const isLoading =
    activeTab === 'schedule' ? loadingSchedule : loadingComms || loadingDrafts;

  return (
    <div className="rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
            Daily Briefing
          </h2>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            aria-label="Refresh Calendar and Gmail"
            title="Sync Calendar & Gmail"
            className="w-7 h-7 rounded-full text-on-surface-variant hover:text-primary hover:bg-surface-container-high flex items-center justify-center transition-colors duration-100 cursor-pointer disabled:opacity-50"
          >
            <span
              className={`material-symbols-outlined text-[16px] ${isLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            >
              sync
            </span>
          </button>
        </div>

        <div
          className="inline-flex rounded-full bg-surface-container-lowest p-1 border border-outline-variant"
          role="tablist"
          aria-label="Briefing sections"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'schedule'}
            onClick={() => onTabChange('schedule')}
            className={`px-2.5 py-1 rounded-full font-label text-[11px] leading-[16px] tracking-[0.5px] font-semibold transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'schedule'
                ? 'bg-surface-container-high text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Schedule
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'comms'}
            onClick={() => onTabChange('comms')}
            className={`px-2.5 py-1 rounded-full font-label text-[11px] leading-[16px] tracking-[0.5px] font-semibold transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'comms'
                ? 'bg-surface-container-high text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Gmail ({drafts.length})
          </button>
        </div>
      </div>

      {activeTab === 'schedule' ? (
        <div role="tabpanel" className="flex flex-col gap-2">
          {loadingSchedule ? (
            <BriefingSkeletonRows count={3} />
          ) : scheduleError ? (
            <ErrorRetryBanner
              message={scheduleError}
              onRetry={onRefresh}
              onReconnect={onReconnect}
            />
          ) : schedule.length === 0 ? (
            <div className="rounded-lg bg-surface-container p-4 border border-outline-variant text-center">
              <p className="font-body text-[13px] text-on-surface-variant">
                No upcoming Google Calendar events found for today or tomorrow.
              </p>
            </div>
          ) : (
            schedule.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectScheduleItem(item)}
                className={`text-left rounded-lg bg-surface-container p-4 border flex items-center justify-between gap-2 cursor-pointer hover:bg-surface-container-high transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-primary ${
                  item.highlighted ? 'border-primary/40' : 'border-outline-variant'
                }`}
              >
                <div className="flex flex-col min-w-0">
                  <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface truncate">
                    {item.title}
                  </span>
                  <span className="font-body text-[14px] leading-[20px] text-on-surface-variant truncate">
                    {item.subtitle}
                  </span>
                </div>
                <span
                  className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums shrink-0 ${
                    item.highlighted ? 'text-primary' : 'text-secondary'
                  }`}
                >
                  {item.time}
                </span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div role="tabpanel" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg bg-surface-container p-1 border border-outline-variant">
              <button
                type="button"
                onClick={() => setCommsSubTab('inbox')}
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer ${
                  commsSubTab === 'inbox'
                    ? 'bg-surface-container-high text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                Inbox ({comms.length})
              </button>
              <button
                type="button"
                onClick={() => setCommsSubTab('drafts')}
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer ${
                  commsSubTab === 'drafts'
                    ? 'bg-surface-container-high text-secondary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                Gmail Drafts ({drafts.length})
              </button>
            </div>

            <button
              type="button"
              onClick={onComposeNewEmail}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
            >
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                edit_square
              </span>
              <span>New Draft</span>
            </button>
          </div>

          {commsSubTab === 'inbox' ? (
            <div className="flex flex-col gap-2 max-h-96 overflow-y-auto pr-1">
              {loadingComms ? (
                <BriefingSkeletonRows count={2} />
              ) : commsError ? (
                <ErrorRetryBanner
                  message={commsError}
                  onRetry={onRefresh}
                  onReconnect={onReconnect}
                />
              ) : comms.length === 0 ? (
                <div className="rounded-lg bg-surface-container p-4 border border-outline-variant text-center">
                  <p className="font-body text-[13px] text-on-surface-variant">
                    Your Gmail inbox has no recent messages.
                  </p>
                </div>
              ) : (
                comms.map((comm) => (
                  <div
                    key={comm.id}
                    className={`rounded-lg bg-surface-container p-4 border flex flex-col gap-1.5 ${
                      comm.unread ? 'border-primary/35' : 'border-outline-variant'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface truncate">
                        {comm.sender}
                      </span>
                      <span
                        className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums shrink-0 ${
                          comm.unread ? 'text-tertiary' : 'text-on-surface-variant'
                        }`}
                      >
                        {comm.unread ? `Unread · ${comm.timestamp}` : comm.timestamp}
                      </span>
                    </div>
                    <p className="font-body text-[13px] leading-[19px] text-on-surface-variant line-clamp-2">
                      {comm.message}
                    </p>
                    <div className="flex items-center gap-3 pt-1">
                      <button
                        type="button"
                        onClick={() => onDraftReplyWithJarvis(comm)}
                        className="text-primary font-label text-[12px] font-semibold hover:underline cursor-pointer"
                      >
                        Draft in Gmail with Jarvis
                      </button>
                      {comm.senderEmail && (
                        <button
                          type="button"
                          onClick={() => onComposeReplyModal(comm)}
                          className="text-secondary font-label text-[12px] font-semibold hover:underline cursor-pointer"
                        >
                          Write Reply
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2 max-h-96 overflow-y-auto pr-1">
              {loadingDrafts ? (
                <BriefingSkeletonRows count={2} />
              ) : drafts.length === 0 ? (
                <div className="rounded-lg bg-surface-container p-4 border border-outline-variant text-center">
                  <p className="font-body text-[13px] text-on-surface-variant">
                    No drafts saved in Gmail yet. Ask Jarvis to write an email or click New Draft.
                  </p>
                </div>
              ) : (
                drafts.map((draft) => (
                  <div
                    key={draft.draftId}
                    className="rounded-lg bg-surface-container p-4 border border-secondary/35 flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-label text-[13px] font-semibold text-on-surface truncate">
                        {draft.subject}
                      </span>
                      <span className="font-mono text-[11px] text-secondary shrink-0 tabular-nums">
                        {draft.updatedLabel}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-on-surface-variant truncate">
                      To: {draft.to || '(recipient pending)'}
                    </span>
                    <p className="font-body text-[13px] text-on-surface-variant line-clamp-2">
                      {draft.snippet || draft.body}
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => onOpenDraftModal(draft)}
                        className="text-primary font-label text-[12px] font-semibold hover:underline cursor-pointer"
                      >
                        Review &amp; Send
                      </button>

                      {confirmDeleteId === draft.draftId ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              onDeleteDraft(draft.draftId);
                            }}
                            className="font-label text-[11px] font-semibold text-error hover:underline cursor-pointer"
                          >
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="font-label text-[11px] text-on-surface-variant cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(draft.draftId)}
                          className="font-label text-[11px] text-on-surface-variant hover:text-error cursor-pointer"
                        >
                          Discard
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

function BriefingSkeletonRows({ count }: { count: number }) {
  return (
    <div className="flex flex-col gap-2" aria-label="Loading Workspace data">
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="rounded-lg bg-surface-container p-4 border border-outline-variant animate-pulse flex items-center justify-between gap-4"
        >
          <div className="flex flex-col gap-2 flex-1">
            <div className="h-3.5 w-2/3 rounded bg-surface-container-highest" />
            <div className="h-3 w-1/2 rounded bg-surface-container-high" />
          </div>
          <div className="h-3 w-10 rounded bg-surface-container-highest" />
        </div>
      ))}
    </div>
  );
}

function ErrorRetryBanner({
  message,
  onRetry,
  onReconnect,
}: {
  message: string;
  onRetry: () => void;
  onReconnect: () => void;
}) {
  return (
    <div className="rounded-lg bg-error-container/40 border border-error/40 p-4 flex flex-col gap-2">
      <p className="font-body text-[13px] text-on-error-container">{message}</p>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onRetry}
          className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
        >
          Retry
        </button>
        <button
          type="button"
          onClick={onReconnect}
          className="font-label text-[12px] font-semibold text-secondary hover:underline cursor-pointer"
        >
          Reconnect Google
        </button>
      </div>
    </div>
  );
}
