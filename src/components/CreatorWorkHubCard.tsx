import { useState, type FormEvent } from 'react';
import { WORK_PLATFORMS } from '../lib/socialFoundation';
import type { WorkItem, WorkPlatform, WorkStatus } from '../types/jarvis';
import { SOCIAL_PLATFORM_META } from './social/socialMeta';

interface CreatorWorkHubCardProps {
  items: WorkItem[];
  busy: boolean;
  embedded?: boolean;
  initialFilterPlatform?: 'all' | WorkPlatform;
  onCreateBlank: (payload: {
    platform: WorkPlatform;
    format: string;
    title: string;
    content: string;
    tags: string;
  }) => void;
  onAskJarvisCreate: (payload: {
    platform: WorkPlatform;
    format: string;
    topic: string;
  }) => void;
  onUpdateItem: (
    id: string,
    patch: Partial<Pick<WorkItem, 'title' | 'content' | 'tags' | 'status' | 'format' | 'platform'>>
  ) => void;
  onDeleteItem: (id: string) => void;
  onPushToTasks: (item: WorkItem) => void;
  onDraftEmailFromWork: (item: WorkItem) => void;
}

const STATUS_OPTIONS: Array<{ value: WorkStatus; label: string }> = [
  { value: 'idea', label: 'Idea' },
  { value: 'drafted', label: 'Drafted' },
  { value: 'ready', label: 'Ready' },
  { value: 'published', label: 'Published' },
];

export function CreatorWorkHubCard({
  items,
  busy,
  embedded = false,
  initialFilterPlatform = 'all',
  onCreateBlank,
  onAskJarvisCreate,
  onUpdateItem,
  onDeleteItem,
  onPushToTasks,
  onDraftEmailFromWork,
}: CreatorWorkHubCardProps) {
  const [filterPlatform, setFilterPlatform] = useState<'all' | WorkPlatform>(
    initialFilterPlatform
  );
  const [platform, setPlatform] = useState<WorkPlatform>('instagram');
  const [format, setFormat] = useState<string>(SOCIAL_PLATFORM_META.instagram.formats[0]);
  const [topic, setTopic] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTags, setEditTags] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handlePlatformSelect = (next: WorkPlatform) => {
    setPlatform(next);
    setFormat(SOCIAL_PLATFORM_META[next].formats[0]);
  };

  const handleAskSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = topic.trim();
    if (!clean || busy) return;
    onAskJarvisCreate({ platform, format, topic: clean });
    setTopic('');
  };

  const handleSaveManual = () => {
    const clean = topic.trim();
    if (!clean) return;
    onCreateBlank({
      platform,
      format,
      title: clean.slice(0, 160),
      content: '',
      tags: '',
    });
    setTopic('');
  };

  const startEditing = (item: WorkItem) => {
    setEditingId(item.id);
    setExpandedId(item.id);
    setEditTitle(item.title);
    setEditContent(item.content);
    setEditTags(item.tags);
  };

  const saveEdit = (itemId: string) => {
    if (!editTitle.trim()) return;
    onUpdateItem(itemId, {
      title: editTitle.trim().slice(0, 160),
      content: editContent.slice(0, 8000),
      tags: editTags.slice(0, 300),
    });
    setEditingId(null);
  };

  const handleCopy = async (item: WorkItem) => {
    const combined = [item.title, item.content, item.tags].filter(Boolean).join('\n\n');
    try {
      await navigator.clipboard.writeText(combined);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const visibleItems =
    filterPlatform === 'all'
      ? items
      : items.filter((item) => item.platform === filterPlatform);

  return (
    <div
      {...(!embedded ? { id: 'work-hub' } : {})}
      className={
        embedded
          ? 'flex flex-col gap-4'
          : 'rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!embedded && (
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">
              rocket_launch
            </span>
            <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
              Creator &amp; Work Hub
            </h2>
            <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
              {items.length}
            </span>
          </div>
        )}

        <div
          className="flex items-center gap-1 rounded-lg bg-surface-container-lowest p-1 border border-outline-variant overflow-x-auto max-w-full"
          role="tablist"
          aria-label="Filter projects by platform"
        >
          <button
            type="button"
            role="tab"
            aria-selected={filterPlatform === 'all'}
            onClick={() => setFilterPlatform('all')}
            className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              filterPlatform === 'all'
                ? 'bg-surface-container-high text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            All
          </button>
          {WORK_PLATFORMS.map((platId) => {
            const meta = SOCIAL_PLATFORM_META[platId];
            const active = filterPlatform === platId;
            return (
              <button
                key={platId}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilterPlatform(platId)}
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-surface-container-high text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {meta.shortLabel === meta.label ? meta.label : meta.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Platform & Jarvis Draft Composer */}
      <form
        onSubmit={handleAskSubmit}
        className="rounded-lg bg-surface-container border border-outline-variant p-3.5 flex flex-col gap-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            {WORK_PLATFORMS.map((p) => {
              const meta = SOCIAL_PLATFORM_META[p];
              const selected = platform === p;
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => handlePlatformSelect(p)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border font-label text-[11px] font-semibold cursor-pointer transition-colors ${
                    selected
                      ? 'bg-surface-container-high border-primary/50 text-primary'
                      : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  <span className={`material-symbols-outlined text-[14px] ${meta.tone}`} aria-hidden="true">
                    {meta.icon}
                  </span>
                  <span>{meta.label}</span>
                </button>
              );
            })}
          </div>

          <select
            aria-label="Content or project format"
            value={format}
            onChange={(e) => setFormat(e.target.value)}
            className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-1 font-mono text-[11px] text-secondary focus:border-primary focus:outline-none cursor-pointer"
          >
            {SOCIAL_PLATFORM_META[platform].formats.map((fmt) => (
              <option key={fmt} value={fmt}>
                {fmt}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex-1 min-w-[200px]">
            <span className="sr-only">Describe what you are working on</span>
            <input
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder={`Describe your ${SOCIAL_PLATFORM_META[platform].label} ${format.toLowerCase()} or project...`}
              className="w-full rounded-md bg-surface-container-lowest border border-outline-variant px-3.5 py-1.5 font-body text-[13px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
            />
          </label>

          <button
            type="submit"
            disabled={busy || !topic.trim()}
            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              auto_awesome
            </span>
            <span>{busy ? 'Writing...' : 'Draft with Jarvis'}</span>
          </button>

          <button
            type="button"
            disabled={busy || !topic.trim()}
            onClick={handleSaveManual}
            className="px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-secondary disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            + Add Blank
          </button>
        </div>
      </form>

      {/* Synced Items */}
      {visibleItems.length === 0 ? (
        <div className="rounded-lg bg-surface-container border border-outline-variant p-5 text-center">
          <p className="font-body text-[13px] text-on-surface-variant">
            No {filterPlatform === 'all' ? 'content or work' : SOCIAL_PLATFORM_META[filterPlatform].label} drafts yet. Describe what you are working on above or tell Jarvis by voice.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5 max-h-[420px] overflow-y-auto pr-1">
          {visibleItems.map((item) => {
            const meta = SOCIAL_PLATFORM_META[item.platform];
            const isExpanded = expandedId === item.id;
            const isEditing = editingId === item.id;

            return (
              <div
                key={item.id}
                className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className={`material-symbols-outlined text-[18px] mt-0.5 shrink-0 ${meta.tone}`}
                      aria-hidden="true"
                    >
                      {meta.icon}
                    </span>
                    <div className="flex flex-col min-w-0">
                      <span className="font-mono text-[11px] text-on-surface-variant">
                        {meta.label} · {item.format}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedId((prev) => (prev === item.id ? null : item.id))
                        }
                        className="text-left font-label text-[14px] font-semibold text-on-surface hover:text-primary cursor-pointer truncate"
                      >
                        {item.title}
                      </button>
                    </div>
                  </div>

                  <select
                    aria-label={`Status for ${item.title}`}
                    value={item.status}
                    onChange={(e) =>
                      onUpdateItem(item.id, { status: e.target.value as WorkStatus })
                    }
                    className="rounded-full bg-surface-container-lowest border border-outline-variant px-2.5 py-0.5 font-mono text-[11px] text-primary focus:border-primary focus:outline-none cursor-pointer shrink-0"
                  >
                    {STATUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {isEditing ? (
                  <div className="flex flex-col gap-2 pt-1">
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-1.5 font-body text-[13px] text-on-surface focus:border-primary focus:outline-none"
                    />
                    <textarea
                      rows={5}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      placeholder="Script, caption, hook, outline, or project notes..."
                      className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:border-primary focus:outline-none resize-y"
                    />
                    <input
                      type="text"
                      value={editTags}
                      onChange={(e) => setEditTags(e.target.value)}
                      placeholder="#hashtags, YouTube tags, or labels"
                      className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-1.5 font-mono text-[12px] text-secondary focus:border-primary focus:outline-none"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="px-3 py-1 rounded-full font-label text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => saveEdit(item.id)}
                        className="px-3.5 py-1 rounded-full bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer"
                      >
                        Save Changes
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {item.content && (
                      <p
                        className={`font-body text-[13px] leading-[19px] text-on-surface-variant whitespace-pre-wrap ${
                          isExpanded ? '' : 'line-clamp-3'
                        }`}
                      >
                        {item.content}
                      </p>
                    )}

                    {item.tags && (
                      <p className="font-mono text-[11px] text-secondary truncate">
                        {item.tags}
                      </p>
                    )}
                  </>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-outline-variant/60">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => startEditing(item)}
                      className="font-label text-[11px] font-semibold text-on-surface hover:text-primary cursor-pointer"
                    >
                      Edit
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleCopy(item)}
                      className="font-label text-[11px] font-semibold text-secondary hover:underline cursor-pointer"
                    >
                      {copiedId === item.id ? 'Copied' : 'Copy All'}
                    </button>

                    <button
                      type="button"
                      onClick={() => onDraftEmailFromWork(item)}
                      className="font-label text-[11px] font-semibold text-primary hover:underline cursor-pointer"
                    >
                      Draft Gmail
                    </button>

                    <button
                      type="button"
                      onClick={() => onPushToTasks(item)}
                      className="font-label text-[11px] font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
                    >
                      + Task
                    </button>

                    {meta.launchUrl && (
                      <a
                        href={meta.launchUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-0.5 font-label text-[11px] font-semibold text-on-surface-variant hover:text-primary"
                      >
                        <span>{meta.launchLabel}</span>
                        <span className="material-symbols-outlined text-[12px]" aria-hidden="true">
                          open_in_new
                        </span>
                      </a>
                    )}
                  </div>

                  {confirmDeleteId === item.id ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          onDeleteItem(item.id);
                        }}
                        className="font-label text-[11px] font-semibold text-error hover:underline cursor-pointer"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="font-label text-[11px] text-on-surface-variant cursor-pointer"
                      >
                        Keep
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(item.id)}
                      className="font-mono text-[11px] text-on-surface-variant hover:text-error cursor-pointer"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
