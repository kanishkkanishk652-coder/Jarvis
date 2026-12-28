import { useEffect, useMemo, useState } from 'react';
import type { WorkItem, WorkPlatform } from '../../types/jarvis';
import type { PublishingEngineJob, PublishingVariantRecord } from '../../types/publishing';
import { fetchPublishingJobs, fetchPublishingVariants } from '../../lib/publishingApi';
import {
  SOCIAL_PLATFORM_META,
  type SocialSectionId,
} from './socialMeta';

interface SocialContentCalendarProps {
  items: WorkItem[];
  onNavigate: (section: SocialSectionId) => void;
}

type CalendarCategory = 'idea' | 'draft' | 'approval' | 'scheduled' | 'published' | 'failed';
type CalendarView = 'month' | 'week';

interface CalendarEntry {
  id: string;
  dateIso: string;
  title: string;
  platform: WorkPlatform;
  category: CalendarCategory;
  targetSection: SocialSectionId;
  detail?: string;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const CATEGORY_META: Record<CalendarCategory, { label: string; style: string }> = {
  idea: { label: 'Idea', style: 'text-outline border-outline-variant/60' },
  draft: { label: 'Draft', style: 'text-on-surface-variant border-outline-variant' },
  approval: { label: 'Approval', style: 'text-primary border-primary/50 bg-primary/10' },
  scheduled: { label: 'Scheduled', style: 'text-on-surface border-outline bg-surface-container-high' },
  published: { label: 'Published', style: 'text-secondary border-secondary/50 bg-secondary/10' },
  failed: { label: 'Failed', style: 'text-error border-error/50 bg-error/10' },
};

function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startOfWeek(d: Date): Date {
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  out.setDate(out.getDate() - out.getDay());
  return out;
}

export function SocialContentCalendar({
  items,
  onNavigate,
}: SocialContentCalendarProps) {
  const timezone = useMemo(() => getLocalTimezone(), []);
  const [view, setView] = useState<CalendarView>('month');
  const [filter, setFilter] = useState<'all' | CalendarCategory>('all');
  const [anchor, setAnchor] = useState(() => new Date());
  const [variants, setVariants] = useState<PublishingVariantRecord[]>([]);
  const [jobs, setJobs] = useState<PublishingEngineJob[]>([]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetchPublishingVariants().catch(() => [] as PublishingVariantRecord[]),
      fetchPublishingJobs().catch(() => ({ jobs: [] as PublishingEngineJob[] })),
    ]).then(([vars, jobsRes]) => {
      if (!active) return;
      setVariants(vars);
      setJobs(jobsRes.jobs);
    });
    return () => {
      active = false;
    };
  }, []);

  const allEntries = useMemo(() => {
    const dated: CalendarEntry[] = [];
    const unscheduled: CalendarEntry[] = [];

    // 1. Existing Creator Hub WorkItems
    for (const item of items) {
      const category: CalendarCategory =
        item.status === 'published'
          ? 'published'
          : item.status === 'ready'
            ? 'approval'
            : item.status === 'drafted'
              ? 'draft'
              : 'idea';
      const iso = item.scheduledAt || item.publishedAt;
      const entry: CalendarEntry = {
        id: `item-${item.id}`,
        dateIso: iso || '',
        title: item.title,
        platform: item.platform,
        category,
        targetSection: item.status === 'ready' ? 'queue' : 'studio',
        detail: `${SOCIAL_PLATFORM_META[item.platform].label} · ${item.format}`,
      };
      if (iso && !Number.isNaN(Date.parse(iso))) dated.push(entry);
      else unscheduled.push(entry);
    }

    // 2. Persistent Publishing Variants (needs approval / scheduled / drafts)
    for (const v of variants) {
      const hasJob = jobs.some((j) => j.variantId === v.id && j.status !== 'cancelled');
      if (hasJob) continue; // Represented by job entry below
      const category: CalendarCategory =
        v.status === 'published'
          ? 'published'
          : v.status === 'failed'
            ? 'failed'
            : v.approvalStatus === 'pending'
              ? 'approval'
              : v.scheduledAt
                ? 'scheduled'
                : 'draft';
      const iso = v.scheduledAt || v.updatedAt;
      const entry: CalendarEntry = {
        id: `var-${v.id}`,
        dateIso: iso,
        title: v.title || `(${v.format})`,
        platform: v.platform,
        category,
        targetSection: 'queue',
        detail: `${SOCIAL_PLATFORM_META[v.platform].label} · ${v.approvalStatus}`,
      };
      if (v.scheduledAt && !Number.isNaN(Date.parse(v.scheduledAt))) dated.push(entry);
      else if (!Number.isNaN(Date.parse(v.updatedAt)) && category === 'approval') dated.push(entry);
      else unscheduled.push(entry);
    }

    // 3. Persistent Publishing Engine Jobs
    for (const j of jobs) {
      if (j.status === 'cancelled') continue;
      const category: CalendarCategory =
        j.status === 'published'
          ? 'published'
          : j.status === 'failed'
            ? 'failed'
            : j.status === 'manual_required'
              ? 'approval'
              : 'scheduled';
      const iso = j.scheduledAt || j.completedAt || j.createdAt;
      if (!iso || Number.isNaN(Date.parse(iso))) continue;
      dated.push({
        id: `job-${j.id}`,
        dateIso: iso,
        title: j.contentTitle || j.variantId,
        platform: j.platform,
        category,
        targetSection: j.status === 'published' || j.status === 'failed' ? 'history' : 'queue',
        detail: `${SOCIAL_PLATFORM_META[j.platform].label} · ${j.status} (${timezone})`,
      });
    }

    const filteredDated = filter === 'all' ? dated : dated.filter((e) => e.category === filter);
    const byDay = new Map<string, CalendarEntry[]>();
    for (const e of filteredDated) {
      const k = localDateKey(new Date(e.dateIso));
      const arr = byDay.get(k) ?? [];
      arr.push(e);
      byDay.set(k, arr);
    }

    const filteredUnscheduled =
      filter === 'all' ? unscheduled : unscheduled.filter((e) => e.category === filter);

    return { byDay, unscheduled: filteredUnscheduled };
  }, [items, variants, jobs, filter, timezone]);

  const todayKey = localDateKey(new Date());

  const goPrev = () => {
    setAnchor((prev) =>
      view === 'month'
        ? new Date(prev.getFullYear(), prev.getMonth() - 1, 1)
        : new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() - 7)
    );
  };
  const goNext = () => {
    setAnchor((prev) =>
      view === 'month'
        ? new Date(prev.getFullYear(), prev.getMonth() + 1, 1)
        : new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 7)
    );
  };

  const monthCells = useMemo(() => {
    const start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    const startWeekday = start.getDay();
    const daysInMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
    return [
      ...Array.from({ length: startWeekday }, () => null as Date | null),
      ...Array.from({ length: daysInMonth }, (_, i) => new Date(anchor.getFullYear(), anchor.getMonth(), i + 1)),
    ];
  }, [anchor]);

  const weekDays = useMemo(() => {
    const start = startOfWeek(anchor);
    return Array.from({ length: 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }, [anchor]);

  const headerLabel =
    view === 'month'
      ? anchor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      : `${weekDays[0].toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${weekDays[6].toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Content Calendar
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Local timezone: <span className="font-mono text-on-surface">{timezone}</span> · Shows ideas, drafts, approvals, scheduled, published, and failed posts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-0.5 rounded-md bg-surface-container-lowest border border-outline-variant" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'month'}
              onClick={() => setView('month')}
              className={`px-2.5 py-1 rounded font-label text-[11px] font-semibold cursor-pointer ${
                view === 'month' ? 'bg-surface-container-high text-primary' : 'text-on-surface-variant'
              }`}
            >
              Month
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'week'}
              onClick={() => setView('week')}
              className={`px-2.5 py-1 rounded font-label text-[11px] font-semibold cursor-pointer ${
                view === 'week' ? 'bg-surface-container-high text-primary' : 'text-on-surface-variant'
              }`}
            >
              Week
            </button>
          </div>

          <button
            type="button"
            onClick={() => setAnchor(new Date())}
            className="px-2.5 py-1.5 rounded-md bg-surface-container border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            Today
          </button>

          <button
            type="button"
            onClick={goPrev}
            aria-label={view === 'month' ? 'Previous month' : 'Previous week'}
            className="inline-flex items-center justify-center w-8 h-8 rounded-md bg-surface-container border border-outline-variant text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">chevron_left</span>
          </button>
          <span className="font-title text-[13px] font-semibold text-on-surface min-w-[140px] text-center">
            {headerLabel}
          </span>
          <button
            type="button"
            onClick={goNext}
            aria-label={view === 'month' ? 'Next month' : 'Next week'}
            className="inline-flex items-center justify-center w-8 h-8 rounded-md bg-surface-container border border-outline-variant text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">chevron_right</span>
          </button>
        </div>
      </div>

      {/* Category Filter Strip */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['all', 'idea', 'draft', 'approval', 'scheduled', 'published', 'failed'] as const).map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setFilter(cat)}
            className={`px-2.5 py-1 rounded-md border font-mono text-[10px] cursor-pointer ${
              filter === cat
                ? 'border-primary text-primary bg-primary/10'
                : 'border-outline-variant text-on-surface-variant hover:text-on-surface'
            }`}
          >
            {cat === 'all' ? 'All' : CATEGORY_META[cat].label}
          </button>
        ))}
      </div>

      {/* Calendar Grid */}
      <div className="overflow-x-auto">
        <div className="min-w-[600px]">
          <div className="grid grid-cols-7 gap-1 mb-1">
            {WEEKDAYS.map((day) => (
              <div key={day} className="px-2 py-1 font-mono text-[11px] text-outline text-center">
                {day}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {(view === 'month' ? monthCells : weekDays).map((dayDate, idx) => {
              if (!dayDate) {
                return (
                  <div
                    key={`empty-${idx}`}
                    className="min-h-[82px] rounded-md bg-surface-container-lowest/40 border border-outline-variant/30"
                  />
                );
              }
              const key = localDateKey(dayDate);
              const entries = allEntries.byDay.get(key) ?? [];
              const isToday = key === todayKey;
              const maxShow = view === 'week' ? 8 : 3;

              return (
                <div
                  key={key}
                  className={`${view === 'week' ? 'min-h-[200px]' : 'min-h-[82px]'} rounded-md p-2 border flex flex-col gap-1 ${
                    isToday
                      ? 'bg-surface-container-high border-primary/50'
                      : 'bg-surface-container border-outline-variant/60'
                  }`}
                >
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      isToday ? 'text-primary font-semibold' : 'text-on-surface-variant'
                    }`}
                  >
                    {view === 'week'
                      ? dayDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                      : dayDate.getDate()}
                  </span>
                  {entries.slice(0, maxShow).map((entry) => {
                    const pMeta = SOCIAL_PLATFORM_META[entry.platform];
                    const cMeta = CATEGORY_META[entry.category];
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => onNavigate(entry.targetSection)}
                        title={`${cMeta.label} · ${entry.detail || pMeta.label}: ${entry.title}`}
                        className={`text-left px-1.5 py-0.5 rounded border text-[10px] leading-[13px] font-label truncate hover:brightness-125 cursor-pointer ${cMeta.style}`}
                      >
                        <span className={pMeta.tone}>{pMeta.shortLabel}</span> · {entry.title}
                      </button>
                    );
                  })}
                  {entries.length > maxShow && (
                    <span className="font-mono text-[10px] text-outline">
                      +{entries.length - maxShow} more
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Unscheduled Backlog */}
      <div className="flex flex-col gap-2 pt-2 border-t border-outline-variant/60">
        <div className="flex items-center justify-between">
          <h4 className="font-title text-[14px] font-semibold text-on-surface">
            Unscheduled ideas &amp; drafts ({allEntries.unscheduled.length})
          </h4>
          <button
            type="button"
            onClick={() => onNavigate('queue')}
            className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
          >
            Schedule in queue
          </button>
        </div>
        {allEntries.unscheduled.length === 0 ? (
          <p className="font-body text-[12px] text-on-surface-variant">
            No unscheduled items match this filter.
          </p>
        ) : (
          <div className="divide-y divide-outline-variant/50">
            {allEntries.unscheduled.slice(0, 8).map((entry) => {
              const pMeta = SOCIAL_PLATFORM_META[entry.platform];
              const cMeta = CATEGORY_META[entry.category];
              return (
                <div key={entry.id} className="py-2 flex items-center justify-between gap-2">
                  <p className="font-body text-[13px] text-on-surface truncate">
                    <span className={`font-mono text-[11px] ${pMeta.tone}`}>{pMeta.label}</span> · {entry.title}
                  </p>
                  <span className={`px-2 py-0.5 rounded border font-mono text-[10px] shrink-0 ${cMeta.style}`}>
                    {cMeta.label}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
