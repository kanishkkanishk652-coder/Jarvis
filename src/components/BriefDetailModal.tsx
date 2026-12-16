import { useEffect } from 'react';
import type { ScheduleItem } from '../types/jarvis';

interface BriefDetailModalProps {
  item: ScheduleItem | null;
  onClose: () => void;
  onAskJarvisPrep: (item: ScheduleItem) => void;
}

export function BriefDetailModal({
  item,
  onClose,
  onAskJarvisPrep,
}: BriefDetailModalProps) {
  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="brief-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary tabular-nums">
              {item.time} • {item.location || 'Studio'}
            </span>
            <h3
              id="brief-modal-title"
              className="font-headline text-[20px] leading-[26px] font-semibold text-on-surface mt-1"
            >
              {item.title}
            </h3>
            <p className="font-body text-[14px] text-on-surface-variant mt-0.5">
              {item.attendees ? item.attendees.join(', ') : item.subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close brief"
            className="w-9 h-9 rounded-full bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        {item.agenda && item.agenda.length > 0 && (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-2">
            <span className="font-label text-[13px] font-semibold text-on-surface">
              Pinned Agenda
            </span>
            <ul className="flex flex-col gap-1.5">
              {item.agenda.map((point, idx) => (
                <li
                  key={idx}
                  className="font-body text-[14px] leading-[20px] text-on-surface-variant flex items-start gap-2"
                >
                  <span className="font-mono text-[11px] text-primary mt-1 tabular-nums">
                    0{idx + 1}.
                  </span>
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[13px] font-semibold hover:bg-surface-bright cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => {
              onAskJarvisPrep(item);
              onClose();
            }}
            className="px-4 py-2 rounded-full bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container cursor-pointer"
          >
            Ask Jarvis for talking points
          </button>
        </div>
      </div>
    </div>
  );
}
