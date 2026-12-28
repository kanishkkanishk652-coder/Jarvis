import { memo } from 'react';

interface TaskShortcutsCardProps {
  disabled: boolean;
  onNewTaskShortcut: () => void;
  onStart25mTimer: () => void;
  onStandupNote: () => void;
  onDeferTasks: () => void;
}

export const TaskShortcutsCard = memo(function TaskShortcutsCard({
  disabled,
  onNewTaskShortcut,
  onStart25mTimer,
  onStandupNote,
  onDeferTasks,
}: TaskShortcutsCardProps) {
  return (
    <div className="rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
          Task Shortcuts
        </h2>
        <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary">
          1-Tap
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={onNewTaskShortcut}
          className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold hover:border-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
            add_task
          </span>
          <span>New task</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onStart25mTimer}
          className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold hover:border-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[18px] text-secondary" aria-hidden="true">
            timer
          </span>
          <span>25m timer</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onStandupNote}
          className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold hover:border-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[18px] text-tertiary" aria-hidden="true">
            edit_note
          </span>
          <span>Standup note</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onDeferTasks}
          className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold hover:border-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <span
            className="material-symbols-outlined text-[18px] text-on-surface-variant"
            aria-hidden="true"
          >
            event_repeat
          </span>
          <span>Defer tasks</span>
        </button>
      </div>
    </div>
  );
});
