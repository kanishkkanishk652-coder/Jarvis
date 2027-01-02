import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

interface PageHeaderProps {
  title: string;
  description: string;
  actions?: ReactNode;
}

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-outline-variant">
      <div className="min-w-0">
        <h2 className="font-headline text-[24px] leading-[30px] font-semibold tracking-tight text-on-surface text-balance">
          {title}
        </h2>
        <p className="mt-1 font-body text-[14px] leading-[20px] text-on-surface-variant max-w-[68ch]">
          {description}
        </p>
      </div>
      {actions && (
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {actions}
        </div>
      )}
    </div>
  );
}

interface SurfaceCardProps {
  children: ReactNode;
  className?: string;
}

export function SurfaceCard({ children, className = '' }: SurfaceCardProps) {
  return (
    <div
      className={`rounded-xl bg-surface-container-low border border-outline-variant ${className}`}
    >
      {children}
    </div>
  );
}

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="py-10 px-6 flex flex-col items-center text-center gap-3">
      <div className="w-10 h-10 rounded-lg bg-surface-container-high border border-outline-variant flex items-center justify-center text-on-surface-variant">
        <Icon className="w-5 h-5" strokeWidth={1.75} aria-hidden="true" />
      </div>
      <div className="max-w-sm">
        <h3 className="font-title text-[15px] font-semibold text-on-surface">
          {title}
        </h3>
        <p className="mt-1 font-body text-[13px] leading-[19px] text-on-surface-variant">
          {description}
        </p>
      </div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

interface StatusBannerProps {
  tone: 'error' | 'info' | 'success';
  message: string;
  action?: ReactNode;
}

export function StatusBanner({ tone, message, action }: StatusBannerProps) {
  const toneClass =
    tone === 'error'
      ? 'bg-error-container/40 border-error/40 text-error'
      : tone === 'success'
        ? 'bg-secondary-container/50 border-secondary/35 text-on-secondary-container'
        : 'bg-primary/15 border-primary/40 text-primary';

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-[13px] ${toneClass}`}
    >
      <span className="min-w-0 leading-[19px]">{message}</span>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

interface MetricBlockProps {
  label: string;
  value: string | number;
  meta: string;
  tone?: 'default' | 'primary' | 'secondary' | 'error';
}

export function MetricBlock({ label, value, meta, tone = 'default' }: MetricBlockProps) {
  const valueClass =
    tone === 'primary'
      ? 'text-primary'
      : tone === 'secondary'
        ? 'text-secondary'
        : tone === 'error'
          ? 'text-error'
          : 'text-on-surface';

  return (
    <div className="p-4 sm:p-5 flex flex-col gap-1 min-w-0">
      <span className="font-label text-[12px] font-medium text-on-surface-variant truncate">
        {label}
      </span>
      <span className={`font-headline text-[24px] leading-[30px] font-semibold tabular-nums truncate ${valueClass}`}>
        {value}
      </span>
      <span className="font-body text-[12px] text-on-surface-variant truncate">
        {meta}
      </span>
    </div>
  );
}

interface SegmentedTabOption<T extends string> {
  id: T;
  label: string;
  count?: number;
}

interface SegmentedTabsProps<T extends string> {
  ariaLabel: string;
  options: readonly SegmentedTabOption<T>[];
  activeId: T;
  onChange: (id: T) => void;
}

export function SegmentedTabs<T extends string>({
  ariaLabel,
  options,
  activeId,
  onChange,
}: SegmentedTabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="inline-flex items-center gap-1 p-1 rounded-lg bg-surface-container border border-outline-variant overflow-x-auto max-w-full"
    >
      {options.map((opt) => {
        const active = opt.id === activeId;
        return (
          <button
            key={opt.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.id)}
            className={`px-3 py-1.5 rounded-md font-label text-[13px] font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
              active
                ? 'bg-surface-container-highest text-on-surface'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span>{opt.label}</span>
            {typeof opt.count === 'number' && (
              <span className="ml-1.5 font-mono text-[11px] tabular-nums text-on-surface-variant">
                {opt.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function LoadingSkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <div className="divide-y divide-outline-variant" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="px-5 py-4 flex items-center justify-between gap-4">
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-40 rounded bg-surface-container-high animate-pulse" />
            <div className="h-3 w-64 max-w-full rounded bg-surface-container animate-pulse" />
          </div>
          <div className="h-3 w-14 rounded bg-surface-container animate-pulse shrink-0" />
        </div>
      ))}
    </div>
  );
}
