import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PublishingJob, SocialPlatform, WorkItem } from '../../types/jarvis';
import {
  PUBLISHING_ERROR_CLASS_LABELS,
  PUBLISHING_STATUS_LABELS,
  type CampaignPublishSummary,
  type ManualFallbackPackage,
  type PublishingEngineJob,
  type PublishingQueueOverview,
  type PublishingVariantRecord,
} from '../../types/publishing';
import {
  approvePublishingVariant,
  cancelPublishingJobApi,
  createBulkVariants,
  deletePublishingVariant,
  fetchPublishingJobs,
  fetchPublishingOverview,
  fetchPublishingVariants,
  markManualJobDoneApi,
  publishPublishingVariantNow,
  rejectPublishingVariant,
  reschedulePublishingJobApi,
  retryPublishingJobApi,
  schedulePublishingVariant,
  updatePublishingVariant,
  verifyPublishingJobApi,
} from '../../lib/publishingApi';
import {
  CONNECTABLE_PLATFORMS,
  SOCIAL_PLATFORM_META,
  type SocialSectionId,
} from './socialMeta';

interface SocialPublishingQueueProps {
  items: WorkItem[];
  jobs: PublishingJob[];
  onNavigate: (section: SocialSectionId) => void;
}

function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function defaultLocalDatetimeValue(offsetHours = 2): string {
  const d = new Date(Date.now() + offsetHours * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SocialPublishingQueue({
  items,
  onNavigate,
}: SocialPublishingQueueProps) {
  const timezone = useMemo(() => getLocalTimezone(), []);
  const [overview, setOverview] = useState<(PublishingQueueOverview & { ok: boolean }) | null>(null);
  const [variants, setVariants] = useState<PublishingVariantRecord[]>([]);
  const [engineJobs, setEngineJobs] = useState<PublishingEngineJob[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignPublishSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create multi-platform variants form
  const [showCreate, setShowCreate] = useState(false);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newCaption, setNewCaption] = useState('');
  const [newHashtags, setNewHashtags] = useState('');
  const [newMediaUrl, setNewMediaUrl] = useState('');
  const [selectedPlatforms, setSelectedPlatforms] = useState<SocialPlatform[]>(['instagram', 'youtube']);

  // Independent variant inline edit
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    title: string;
    caption: string;
    description: string;
    hashtags: string;
    tags: string;
    mediaUrl: string;
    boardId: string;
    linkUrl: string;
    visibility: 'public' | 'unlisted' | 'private';
  }>({
    title: '',
    caption: '',
    description: '',
    hashtags: '',
    tags: '',
    mediaUrl: '',
    boardId: '',
    linkUrl: '',
    visibility: 'public',
  });

  // Schedule & reschedule state
  const [scheduleTargetId, setScheduleTargetId] = useState<string | null>(null);
  const [scheduleValue, setScheduleValue] = useState(() => defaultLocalDatetimeValue(2));
  const [rescheduleJobId, setRescheduleJobId] = useState<string | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState(() => defaultLocalDatetimeValue(4));
  const [rejectTargetId, setRejectTargetId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  // Manual fallback package drawer
  const [manualPkgModal, setManualPkgModal] = useState<{
    jobId: string;
    pkg: ManualFallbackPackage;
  } | null>(null);
  const [manualDoneUrl, setManualDoneUrl] = useState('');
  const [copiedPkg, setCopiedPkg] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      setError(null);
      const [ov, vars, jobsData] = await Promise.all([
        fetchPublishingOverview(),
        fetchPublishingVariants(),
        fetchPublishingJobs(),
      ]);
      setOverview(ov);
      setVariants(vars);
      setEngineJobs(jobsData.jobs);
      setCampaigns(jobsData.campaigns);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load publishing engine.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSelectSourceItem = (itemId: string) => {
    setSelectedSourceId(itemId);
    const found = items.find((i) => i.id === itemId);
    if (found) {
      setNewTitle(found.title);
      setNewCaption(found.content);
      setNewHashtags(found.tags || '');
    }
  };

  const togglePlatform = (p: SocialPlatform) => {
    setSelectedPlatforms((prev) =>
      prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]
    );
  };

  const handleCreateVariants = async () => {
    if (selectedPlatforms.length === 0) {
      setError('Select at least one platform destination.');
      return;
    }
    if (!newTitle.trim() && !newCaption.trim()) {
      setError('Provide a title or caption for the content.');
      return;
    }
    setBusyId('create');
    setError(null);
    setNotice(null);
    try {
      const created = await createBulkVariants({
        contentId: selectedSourceId || `cnt-${Date.now()}`,
        platforms: selectedPlatforms,
        title: newTitle.trim(),
        caption: newCaption.trim(),
        hashtags: newHashtags.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        mediaUrls: newMediaUrl.trim() ? [newMediaUrl.trim()] : [],
        timezone,
      });
      setNotice(`Created ${created.length} independent platform destination(s) awaiting approval.`);
      setShowCreate(false);
      setNewTitle('');
      setNewCaption('');
      setNewHashtags('');
      setNewMediaUrl('');
      setSelectedSourceId('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create variants.');
    } finally {
      setBusyId(null);
    }
  };

  const startEditVariant = (v: PublishingVariantRecord) => {
    setEditingVariantId(v.id);
    setEditDraft({
      title: v.title,
      caption: v.caption,
      description: v.description,
      hashtags: v.hashtags.join(' '),
      tags: v.tags.join(', '),
      mediaUrl: v.mediaUrls?.[0] || '',
      boardId: v.settings.boardId || '',
      linkUrl: v.settings.linkUrl || '',
      visibility: v.settings.visibility || 'public',
    });
  };

  const saveEditVariant = async (id: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await updatePublishingVariant(id, {
        title: editDraft.title,
        caption: editDraft.caption,
        description: editDraft.description,
        hashtags: editDraft.hashtags.split(/[,\s]+/).filter(Boolean),
        tags: editDraft.tags.split(',').map((t) => t.trim()).filter(Boolean),
        mediaUrls: editDraft.mediaUrl.trim() ? [editDraft.mediaUrl.trim()] : [],
        settings: {
          boardId: editDraft.boardId.trim() || undefined,
          linkUrl: editDraft.linkUrl.trim() || undefined,
          visibility: editDraft.visibility,
        },
      });
      setEditingVariantId(null);
      setNotice('Updated this platform variant independently (other platforms untouched). Re-approval required if content changed.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setBusyId(null);
    }
  };

  const runAction = async (id: string, fn: () => Promise<string>) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      setNotice(msg);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusyId(null);
    }
  };

  const activeJobs = engineJobs.filter((j) =>
    ['scheduled', 'queued', 'publishing', 'verifying', 'retry_wait', 'manual_required', 'failed'].includes(j.status)
  );
  const readyItems = items.filter((i) => i.status === 'ready');

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Publishing Queue &amp; Approvals
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Persistent backend queue ({timezone}). Nothing publishes without explicit per-platform approval.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">refresh</span>
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:brightness-110 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">add</span>
            <span>New multi-platform batch</span>
          </button>
        </div>
      </div>

      {/* Persistent Backend Queue KPI Strip */}
      {overview && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {[
            { label: 'Needs Approval', val: overview.counts.needs_approval, tone: 'text-primary' },
            { label: 'Scheduled', val: overview.counts.scheduled, tone: 'text-on-surface' },
            { label: 'Verifying', val: overview.counts.verifying, tone: 'text-secondary' },
            { label: 'Manual Req.', val: overview.counts.manual_required, tone: 'text-primary' },
            { label: 'Published', val: overview.counts.published, tone: 'text-secondary' },
            { label: 'Failed', val: overview.counts.failed, tone: 'text-error' },
          ].map((stat) => (
            <div
              key={stat.label}
              className="rounded-md bg-surface-container border border-outline-variant px-3 py-2 flex flex-col"
            >
              <span className="font-mono text-[10px] text-outline uppercase">{stat.label}</span>
              <span className={`font-headline text-[18px] font-semibold tabular-nums ${stat.tone}`}>
                {stat.val}
              </span>
            </div>
          ))}
        </div>
      )}

      {overview && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant/60 font-mono text-[11px] text-outline">
          <span>
            Server worker: {overview.workerRunning ? 'Running' : 'Stopped'} · Storage: {overview.storageMode} · Timezone: {timezone}
          </span>
          {overview.lastTickAt && (
            <span>Last tick: {new Date(overview.lastTickAt).toLocaleTimeString()}</span>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-lg bg-error/10 border border-error/40 px-4 py-2.5 text-[12px] text-error font-body flex justify-between gap-2">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="cursor-pointer">Dismiss</button>
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg bg-secondary/10 border border-secondary/40 px-4 py-2.5 text-[12px] text-secondary font-body flex justify-between gap-2">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="cursor-pointer">Dismiss</button>
        </div>
      )}

      {/* Multi-platform variant composer */}
      {showCreate && (
        <div className="rounded-lg bg-surface-container border border-primary/40 p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h4 className="font-title text-[14px] font-semibold text-on-surface">
              Create Independent Platform Destinations
            </h4>
            <button type="button" onClick={() => setShowCreate(false)} className="font-label text-[11px] text-outline hover:text-on-surface cursor-pointer">
              Cancel
            </button>
          </div>

          {items.length > 0 && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase text-outline">Seed from existing Creator Hub item (optional)</span>
              <select
                value={selectedSourceId}
                onChange={(e) => handleSelectSourceItem(e.target.value)}
                className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
              >
                <option value="">Start blank</option>
                {items.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title} ({SOCIAL_PLATFORM_META[item.platform].label} · {item.format})
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase text-outline">Title</span>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Campaign or post title"
                className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase text-outline">Public HTTPS media URL (optional)</span>
              <input
                type="url"
                value={newMediaUrl}
                onChange={(e) => setNewMediaUrl(e.target.value)}
                placeholder="https://..."
                className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
              />
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] uppercase text-outline">Base caption (each platform gets its own editable copy)</span>
            <textarea
              rows={3}
              value={newCaption}
              onChange={(e) => setNewCaption(e.target.value)}
              placeholder="Write your message..."
              className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] uppercase text-outline">Hashtags (space or comma separated)</span>
            <input
              type="text"
              value={newHashtags}
              onChange={(e) => setNewHashtags(e.target.value)}
              placeholder="#launch #creator"
              className="px-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface"
            />
          </label>

          <div>
            <span className="font-mono text-[10px] uppercase text-outline block mb-1.5">Select target platforms</span>
            <div className="flex flex-wrap gap-2">
              {CONNECTABLE_PLATFORMS.map((p) => {
                const active = selectedPlatforms.includes(p);
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => togglePlatform(p)}
                    className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold border cursor-pointer ${
                      active
                        ? 'bg-primary/15 border-primary text-primary'
                        : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant'
                    }`}
                  >
                    {SOCIAL_PLATFORM_META[p].label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void handleCreateVariants()}
              disabled={busyId === 'create'}
              className="px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:brightness-110 cursor-pointer"
            >
              {busyId === 'create' ? 'Creating…' : `Create ${selectedPlatforms.length} independent destination(s)`}
            </button>
          </div>
        </div>
      )}

      {/* Campaign Partial Success Summary */}
      {campaigns.some((c) => c.partialSuccess) && (
        <section className="flex flex-col gap-2">
          <h4 className="font-title text-[14px] font-semibold text-on-surface">
            Partial campaign outcomes
          </h4>
          {campaigns
            .filter((c) => c.partialSuccess)
            .map((c) => (
              <div
                key={c.contentId}
                className="rounded-md bg-surface-container border border-primary/40 p-3 flex flex-wrap items-center justify-between gap-2"
              >
                <span className="font-label text-[13px] font-semibold text-on-surface">
                  {c.contentTitle}
                </span>
                <span className="font-mono text-[11px] text-on-surface-variant">
                  {c.published} published · {c.manualRequired} manual · {c.failed} failed · {c.inProgress} in progress
                </span>
              </div>
            ))}
        </section>
      )}

      {/* Independent Platform Variants (Approval Gate) */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <h4 className="font-title text-[14px] font-semibold text-on-surface">
            Platform destinations &amp; approvals ({variants.length})
          </h4>
          <button
            type="button"
            onClick={() => onNavigate('accounts')}
            className="font-label text-[12px] font-semibold text-secondary hover:underline cursor-pointer"
          >
            Manage connected accounts
          </button>
        </div>

        {loading ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-6 text-center text-[13px] text-on-surface-variant">
            Loading persistent publishing queue…
          </div>
        ) : variants.length === 0 ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-6 text-center flex flex-col items-center gap-2">
            <p className="font-body text-[13px] text-on-surface-variant">
              No platform destinations queued yet. Create a multi-platform batch above to review, approve, schedule, or prepare manual publishing packages.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {variants.map((v) => {
              const meta = SOCIAL_PLATFORM_META[v.platform];
              const isEditing = editingVariantId === v.id;
              const isBusy = busyId === v.id;
              const approved = v.approvalStatus === 'approved';

              return (
                <div
                  key={v.id}
                  className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`font-mono text-[11px] font-semibold ${meta.tone}`}>
                          {meta.label}
                        </span>
                        <span className="font-mono text-[10px] text-outline">
                          {v.format} · {PUBLISHING_STATUS_LABELS[v.status]}
                        </span>
                      </div>
                      <h5 className="font-title text-[14px] font-semibold text-on-surface mt-0.5 truncate">
                        {v.title || '(Untitled destination)'}
                      </h5>
                    </div>

                    <span
                      className={`px-2 py-0.5 rounded border font-mono text-[10px] ${
                        approved
                          ? 'border-secondary/40 text-secondary bg-secondary/10'
                          : v.approvalStatus === 'rejected'
                            ? 'border-error/40 text-error bg-error/10'
                            : 'border-primary/40 text-primary bg-primary/10'
                      }`}
                    >
                      {approved ? 'Approved' : v.approvalStatus === 'rejected' ? 'Rejected' : 'Pending approval'}
                    </span>
                  </div>

                  {isEditing ? (
                    <div className="flex flex-col gap-2.5 p-3 rounded-md bg-surface-container-lowest border border-outline-variant">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={editDraft.title}
                          onChange={(e) => setEditDraft((d) => ({ ...d, title: e.target.value }))}
                          placeholder="Platform-specific title"
                          className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                        />
                        <input
                          type="url"
                          value={editDraft.mediaUrl}
                          onChange={(e) => setEditDraft((d) => ({ ...d, mediaUrl: e.target.value }))}
                          placeholder="Media URL (https://...)"
                          className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                        />
                      </div>
                      <textarea
                        rows={3}
                        value={editDraft.caption}
                        onChange={(e) => setEditDraft((d) => ({ ...d, caption: e.target.value }))}
                        placeholder="Platform-specific caption"
                        className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                      />
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={editDraft.hashtags}
                          onChange={(e) => setEditDraft((d) => ({ ...d, hashtags: e.target.value }))}
                          placeholder="#hashtags"
                          className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                        />
                        <input
                          type="text"
                          value={editDraft.boardId}
                          onChange={(e) => setEditDraft((d) => ({ ...d, boardId: e.target.value }))}
                          placeholder="Board ID (Pinterest)"
                          className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                        />
                        <select
                          value={editDraft.visibility}
                          onChange={(e) => setEditDraft((d) => ({ ...d, visibility: e.target.value as 'public' | 'unlisted' | 'private' }))}
                          className="px-2.5 py-1.5 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                        >
                          <option value="public">Public</option>
                          <option value="unlisted">Unlisted</option>
                          <option value="private">Private</option>
                        </select>
                      </div>
                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setEditingVariantId(null)} className="px-3 py-1 font-label text-[11px] text-outline cursor-pointer">
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => void saveEditVariant(v.id)}
                          disabled={isBusy}
                          className="px-3 py-1 rounded bg-primary text-on-primary font-label text-[11px] font-semibold cursor-pointer"
                        >
                          Save {meta.label} only
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="font-body text-[12px] text-on-surface-variant whitespace-pre-line line-clamp-3">
                        {v.caption || 'No caption yet.'}
                      </p>
                      {(v.hashtags.length > 0 || v.scheduledAt) && (
                        <p className="font-mono text-[11px] text-outline">
                          {v.hashtags.join(' ')}
                          {v.scheduledAt ? ` · Scheduled: ${new Date(v.scheduledAt).toLocaleString()} (${v.timezone})` : ''}
                        </p>
                      )}
                      {v.rejectedReason && (
                        <p className="font-mono text-[11px] text-error">
                          Rejected: {v.rejectedReason}
                        </p>
                      )}
                    </>
                  )}

                  {/* Inline schedule picker */}
                  {scheduleTargetId === v.id && (
                    <div className="flex flex-wrap items-center gap-2 p-2.5 rounded bg-surface-container-lowest border border-outline-variant">
                      <input
                        type="datetime-local"
                        value={scheduleValue}
                        onChange={(e) => setScheduleValue(e.target.value)}
                        className="px-2 py-1 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                      />
                      <span className="font-mono text-[10px] text-outline">{timezone}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(v.id, async () => {
                            const iso = new Date(scheduleValue).toISOString();
                            const res = await schedulePublishingVariant(v.id, iso, timezone);
                            setScheduleTargetId(null);
                            return res.duplicatePrevented
                              ? `Duplicate prevented — existing ${meta.label} job reused.`
                              : `Scheduled ${meta.label} for ${new Date(iso).toLocaleString()} (${timezone}).`;
                          })
                        }
                        className="px-2.5 py-1 rounded bg-primary text-on-primary font-label text-[11px] font-semibold cursor-pointer"
                      >
                        Confirm schedule
                      </button>
                      <button type="button" onClick={() => setScheduleTargetId(null)} className="font-label text-[11px] text-outline cursor-pointer">
                        Cancel
                      </button>
                    </div>
                  )}

                  {/* Inline reject reason */}
                  {rejectTargetId === v.id && (
                    <div className="flex flex-wrap items-center gap-2 p-2.5 rounded bg-surface-container-lowest border border-error/40">
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        placeholder="Reason for rejection (optional)"
                        className="flex-1 min-w-[180px] px-2 py-1 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(v.id, async () => {
                            await rejectPublishingVariant(v.id, rejectReason);
                            setRejectTargetId(null);
                            setRejectReason('');
                            return `Rejected ${meta.label} destination and cancelled any active queued jobs.`;
                          })
                        }
                        className="px-2.5 py-1 rounded bg-error/20 border border-error/50 text-error font-label text-[11px] font-semibold cursor-pointer"
                      >
                        Confirm reject
                      </button>
                      <button type="button" onClick={() => setRejectTargetId(null)} className="font-label text-[11px] text-outline cursor-pointer">
                        Cancel
                      </button>
                    </div>
                  )}

                  {/* Action row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-outline-variant/60">
                    <div className="flex flex-wrap items-center gap-2">
                      {!approved && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(v.id, async () => {
                              await approvePublishingVariant(v.id);
                              return `Approved ${meta.label} destination.`;
                            })
                          }
                          className="px-2.5 py-1 rounded bg-secondary/15 border border-secondary/40 text-secondary font-label text-[11px] font-semibold hover:bg-secondary/25 cursor-pointer"
                        >
                          Approve
                        </button>
                      )}
                      {v.approvalStatus !== 'rejected' && v.status !== 'published' && (
                        <button
                          type="button"
                          onClick={() => setRejectTargetId(v.id)}
                          className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant text-error font-label text-[11px] font-semibold cursor-pointer"
                        >
                          Reject
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => startEditVariant(v)}
                        className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant text-on-surface font-label text-[11px] font-semibold cursor-pointer"
                      >
                        Edit
                      </button>
                      {approved && v.status !== 'published' && (
                        <>
                          <button
                            type="button"
                            onClick={() => setScheduleTargetId(v.id)}
                            className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant text-on-surface font-label text-[11px] font-semibold cursor-pointer"
                          >
                            Schedule
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(v.id, async () => {
                                const res = await publishPublishingVariantNow(v.id, timezone);
                                return res.duplicatePrevented
                                  ? `Duplicate prevented — job ${res.job.id} already active.`
                                  : `${meta.label} job status: ${PUBLISHING_STATUS_LABELS[res.job.status]}.`;
                              })
                            }
                            className="px-2.5 py-1 rounded bg-primary text-on-primary font-label text-[11px] font-semibold cursor-pointer"
                          >
                            Publish now
                          </button>
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        void runAction(v.id, async () => {
                          await deletePublishingVariant(v.id);
                          return `Deleted ${meta.label} destination.`;
                        })
                      }
                      className="font-label text-[11px] text-outline hover:text-error cursor-pointer"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Active Persistent Jobs */}
      <section className="flex flex-col gap-2.5 pt-2 border-t border-outline-variant/60">
        <h4 className="font-title text-[14px] font-semibold text-on-surface">
          Active &amp; actionable jobs ({activeJobs.length})
        </h4>
        {activeJobs.length === 0 ? (
          <p className="font-body text-[12px] text-on-surface-variant">
            No active jobs in the backend queue.
          </p>
        ) : (
          <div className="divide-y divide-outline-variant/60 border-t border-b border-outline-variant/60">
            {activeJobs.map((job) => {
              const meta = SOCIAL_PLATFORM_META[job.platform];
              const isBusy = busyId === job.id;
              return (
                <div key={job.id} className="py-3 flex flex-col gap-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-label text-[13px] font-semibold text-on-surface">
                        <span className={meta.tone}>{meta.label}</span> · {job.contentTitle || job.variantId}
                      </p>
                      <p className="font-mono text-[11px] text-on-surface-variant">
                        {PUBLISHING_STATUS_LABELS[job.status]}
                        {job.errorClass !== 'none' ? ` · ${PUBLISHING_ERROR_CLASS_LABELS[job.errorClass]}` : ''}
                        {` · Retries: ${job.retryCount}/${job.maxRetries}`}
                        {job.scheduledAt ? ` · ${new Date(job.scheduledAt).toLocaleString()} (${job.timezone})` : ''}
                      </p>
                      {job.error && (
                        <p className="font-body text-[11px] text-error mt-0.5">{job.error}</p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {job.manualPackage && (
                        <button
                          type="button"
                          onClick={() => {
                            setManualPkgModal({ jobId: job.id, pkg: job.manualPackage! });
                            setManualDoneUrl('');
                            setCopiedPkg(false);
                          }}
                          className="px-2.5 py-1 rounded bg-primary/15 border border-primary/40 text-primary font-label text-[11px] font-semibold cursor-pointer"
                        >
                          Manual package
                        </button>
                      )}
                      {(job.status === 'verifying' || job.externalPostId || job.creationContainerId) && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(job.id, async () => {
                              const j = await verifyPublishingJobApi(job.id);
                              return `Verification status: ${PUBLISHING_STATUS_LABELS[j.status]}.`;
                            })
                          }
                          className="px-2.5 py-1 rounded bg-secondary/15 border border-secondary/40 text-secondary font-label text-[11px] font-semibold cursor-pointer"
                        >
                          Verify status
                        </button>
                      )}
                      {(job.status === 'failed' || job.status === 'manual_required') && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(job.id, async () => {
                              const j = await retryPublishingJobApi(job.id);
                              return `Retried ${meta.label} job: ${PUBLISHING_STATUS_LABELS[j.status]}.`;
                            })
                          }
                          className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant text-on-surface font-label text-[11px] font-semibold cursor-pointer"
                        >
                          Retry
                        </button>
                      )}
                      {(job.status === 'scheduled' || job.status === 'queued' || job.status === 'retry_wait') && (
                        <>
                          <button
                            type="button"
                            onClick={() => setRescheduleJobId(job.id)}
                            className="px-2.5 py-1 rounded bg-surface-container-high border border-outline-variant text-on-surface font-label text-[11px] font-semibold cursor-pointer"
                          >
                            Reschedule
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(job.id, async () => {
                                await cancelPublishingJobApi(job.id);
                                return `Cancelled ${meta.label} job.`;
                              })
                            }
                            className="px-2.5 py-1 rounded font-label text-[11px] font-semibold text-error cursor-pointer"
                          >
                            Cancel
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {rescheduleJobId === job.id && (
                    <div className="flex flex-wrap items-center gap-2 p-2 rounded bg-surface-container-lowest border border-outline-variant">
                      <input
                        type="datetime-local"
                        value={rescheduleValue}
                        onChange={(e) => setRescheduleValue(e.target.value)}
                        className="px-2 py-1 rounded bg-surface-container border border-outline-variant text-[12px] text-on-surface"
                      />
                      <span className="font-mono text-[10px] text-outline">{timezone}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(job.id, async () => {
                            const iso = new Date(rescheduleValue).toISOString();
                            await reschedulePublishingJobApi(job.id, iso, timezone);
                            setRescheduleJobId(null);
                            return `Rescheduled job to ${new Date(iso).toLocaleString()}.`;
                          })
                        }
                        className="px-2.5 py-1 rounded bg-primary text-on-primary font-label text-[11px] font-semibold cursor-pointer"
                      >
                        Save new time
                      </button>
                      <button type="button" onClick={() => setRescheduleJobId(null)} className="font-label text-[11px] text-outline cursor-pointer">
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Legacy ready-for-approval items shortcut */}
      {readyItems.length > 0 && (
        <section className="flex flex-col gap-2 pt-2 border-t border-outline-variant/60">
          <h4 className="font-title text-[13px] font-semibold text-on-surface-variant">
            Creator Hub items marked Ready ({readyItems.length})
          </h4>
          <div className="divide-y divide-outline-variant/40">
            {readyItems.map((item) => (
              <div key={item.id} className="py-2 flex items-center justify-between gap-2">
                <span className="font-body text-[12px] text-on-surface truncate">
                  {item.title} ({SOCIAL_PLATFORM_META[item.platform].label})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    handleSelectSourceItem(item.id);
                    setSelectedPlatforms(item.platform === 'work' ? ['linkedin'] : [item.platform]);
                    setShowCreate(true);
                  }}
                  className="font-label text-[11px] font-semibold text-primary hover:underline cursor-pointer shrink-0"
                >
                  Queue for approval
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Manual Publishing Fallback Package Modal */}
      {manualPkgModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Manual Publishing Package"
        >
          <div className="w-full max-w-lg rounded-xl bg-surface-container-low border border-outline-variant p-5 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="font-headline text-[16px] font-semibold text-on-surface">
                  Manual Publishing Required — {SOCIAL_PLATFORM_META[manualPkgModal.pkg.platform].label}
                </h4>
                <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
                  {manualPkgModal.pkg.reason}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManualPkgModal(null)}
                className="text-on-surface-variant hover:text-on-surface cursor-pointer"
                aria-label="Close"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <pre className="p-3 rounded-md bg-surface-container-lowest border border-outline-variant font-body text-[12px] text-on-surface whitespace-pre-wrap max-h-56 overflow-y-auto">
              {manualPkgModal.pkg.formattedCopy || 'No copy prepared.'}
            </pre>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(manualPkgModal.pkg.formattedCopy);
                  setCopiedPkg(true);
                }}
                className="px-3 py-1.5 rounded bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface cursor-pointer"
              >
                {copiedPkg ? 'Copied copy' : 'Copy formatted text'}
              </button>
              {manualPkgModal.pkg.composerUrl && (
                <a
                  href={manualPkgModal.pkg.composerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-on-primary font-label text-[12px] font-semibold"
                >
                  <span>Open composer</span>
                  <span className="material-symbols-outlined text-[14px]">open_in_new</span>
                </a>
              )}
            </div>

            <div className="pt-2 border-t border-outline-variant/60 flex flex-col gap-2">
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] uppercase text-outline">
                  After posting manually, optionally paste the live HTTPS post URL:
                </span>
                <input
                  type="url"
                  value={manualDoneUrl}
                  onChange={(e) => setManualDoneUrl(e.target.value)}
                  placeholder="https://..."
                  className="px-3 py-1.5 rounded bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface"
                />
              </label>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setManualPkgModal(null)}
                  className="px-3 py-1.5 font-label text-[12px] text-outline cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void runAction(manualPkgModal.jobId, async () => {
                      await markManualJobDoneApi(manualPkgModal.jobId, manualDoneUrl || undefined);
                      setManualPkgModal(null);
                      return 'Marked as manually posted by user.';
                    })
                  }
                  className="px-3 py-1.5 rounded bg-secondary/20 border border-secondary/40 text-secondary font-label text-[12px] font-semibold cursor-pointer"
                >
                  Mark manually posted
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
