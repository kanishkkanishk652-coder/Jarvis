import type { JarvisTaskRecord } from '../types/jarvis';

interface UnifiedTaskStatusBarProps {
  tasks: JarvisTaskRecord[];
  interruptedNoticeCount: number;
  busyTaskIds: ReadonlySet<string>;
  onDismissInterruptedNotice: () => void;
  onCancelTask: (task: JarvisTaskRecord) => void;
  onPauseTask: (task: JarvisTaskRecord) => void;
  onResumeTask: (task: JarvisTaskRecord) => void;
  onStopAll: () => void;
}

function formatElapsed(startedAtMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function formatStartClock(startedAtMs: number): string {
  try {
    return new Date(startedAtMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function stateVisuals(task: JarvisTaskRecord): { label: string; toneClass: string; icon: string } {
  if (task.quarantined) {
    return {
      label: 'Quarantined',
      toneClass: 'text-error border-error/40 bg-error/10',
      icon: 'gpp_maybe',
    };
  }
  if (task.paused) {
    return {
      label: 'Paused',
      toneClass: 'text-tertiary border-tertiary/40 bg-tertiary/10',
      icon: 'pause_circle',
    };
  }
  switch (task.state) {
    case 'cancelling':
      return {
        label: 'Cancelling',
        toneClass: 'text-error border-error/40 bg-error/10',
        icon: 'progress_activity',
      };
    case 'waiting_for_approval':
      return {
        label: 'Awaiting Approval',
        toneClass: 'text-tertiary border-tertiary/40 bg-tertiary/10',
        icon: 'verified_user',
      };
    case 'blocked':
      return {
        label: 'Blocked',
        toneClass: 'text-error border-error/40 bg-error/10',
        icon: 'block',
      };
    case 'queued':
      return {
        label: 'Queued',
        toneClass: 'text-on-surface-variant border-outline-variant bg-surface-container',
        icon: 'schedule',
      };
    case 'starting':
      return {
        label: 'Starting',
        toneClass: 'text-primary border-primary/40 bg-primary/10',
        icon: 'bolt',
      };
    default:
      return {
        label: 'Running',
        toneClass: 'text-primary border-primary/40 bg-primary/10',
        icon: 'sync',
      };
  }
}

export function UnifiedTaskStatusBar({
  tasks,
  interruptedNoticeCount,
  busyTaskIds,
  onDismissInterruptedNotice,
  onCancelTask,
  onPauseTask,
  onResumeTask,
  onStopAll,
}: UnifiedTaskStatusBarProps) {
  if (tasks.length === 0 && interruptedNoticeCount <= 0) {
    return null;
  }

  return (
    <div
      className="px-6 pt-3 flex flex-col gap-2"
      aria-label="Active tasks status"
    >
      {interruptedNoticeCount > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-tertiary/40 bg-tertiary/10 px-3.5 py-2 text-xs text-on-surface">
          <div className="flex items-center gap-2 min-w-0">
            <span className="material-symbols-outlined text-[16px] text-tertiary shrink-0">
              restart_alt
            </span>
            <span className="truncate">
              {interruptedNoticeCount} previous task{interruptedNoticeCount === 1 ? '' : 's'} were
              interrupted by a server restart and were not auto-replayed.
            </span>
          </div>
          <button
            type="button"
            onClick={onDismissInterruptedNotice}
            className="text-on-surface-variant hover:text-on-surface text-[11px] font-medium shrink-0 px-2 py-0.5 rounded border border-outline-variant/60"
          >
            Dismiss
          </button>
        </div>
      )}

      {tasks.length > 0 && (
        <div className="rounded-xl border border-outline-variant/70 bg-surface-container-low px-4 py-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[16px] text-primary">
                monitoring
              </span>
              <span className="font-label text-[11px] uppercase tracking-[0.14em] text-on-surface font-semibold">
                Active Tasks ({tasks.length})
              </span>
            </div>
            {tasks.length >= 2 && (
              <button
                type="button"
                onClick={onStopAll}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md border border-error/50 bg-error/10 text-error hover:bg-error/20 text-[11px] font-semibold transition-colors"
              >
                <span className="material-symbols-outlined text-[14px]">stop_circle</span>
                Stop All
              </button>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            {tasks.map((task) => {
              const vis = stateVisuals(task);
              const busy = busyTaskIds.has(task.id);
              const canPause =
                !task.paused &&
                !task.quarantined &&
                (task.state === 'running' || task.state === 'starting' || task.state === 'queued');
              const canResume = task.paused && !task.quarantined && task.state !== 'cancelling';
              const canCancel = task.cancellable && task.state !== 'cancelling';

              return (
                <div
                  key={task.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-outline-variant/50 bg-surface-container px-3 py-2"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span
                      className={`material-symbols-outlined text-[16px] shrink-0 ${
                        task.state === 'running' && !task.paused
                          ? 'text-primary animate-spin'
                          : task.state === 'cancelling'
                            ? 'text-error animate-spin'
                            : task.paused || task.state === 'waiting_for_approval'
                              ? 'text-tertiary'
                              : 'text-on-surface-variant'
                      }`}
                    >
                      {vis.icon}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-on-surface truncate max-w-[260px]">
                          {task.name}
                        </span>
                        <span className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-surface-container-high text-on-surface-variant border border-outline-variant/40">
                          {task.module}
                        </span>
                        <span
                          className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${vis.toneClass}`}
                        >
                          {vis.label}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 mt-1 text-[11px] text-on-surface-variant">
                        <span className="truncate max-w-[340px]">{task.stage || vis.label}</span>
                        <span className="font-mono text-[10px] opacity-80 shrink-0">
                          Started {formatStartClock(task.startedAtMs)} ({formatElapsed(task.startedAtMs)})
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <div className="w-20 flex flex-col gap-0.5">
                      <div className="h-1.5 w-full rounded-full bg-surface-container-highest overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            task.state === 'cancelling' || task.quarantined
                              ? 'bg-error'
                              : task.paused
                                ? 'bg-tertiary'
                                : 'bg-primary'
                          }`}
                          style={{ width: `${Math.max(4, Math.min(100, task.progressPct))}%` }}
                        />
                      </div>
                      <span className="text-[10px] font-mono text-right text-on-surface-variant">
                        {task.progressPct}%
                      </span>
                    </div>

                    {canPause && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onPauseTask(task)}
                        title="Pause task"
                        className="flex items-center gap-1 px-2 py-1 rounded border border-outline-variant/60 bg-surface-container-high hover:bg-surface-container-highest text-on-surface text-[11px] disabled:opacity-50"
                      >
                        <span className="material-symbols-outlined text-[14px]">pause</span>
                        Pause
                      </button>
                    )}

                    {canResume && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onResumeTask(task)}
                        title="Resume task"
                        className="flex items-center gap-1 px-2 py-1 rounded border border-primary/40 bg-primary/10 hover:bg-primary/20 text-primary text-[11px] disabled:opacity-50"
                      >
                        <span className="material-symbols-outlined text-[14px]">play_arrow</span>
                        Resume
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={busy || !canCancel}
                      onClick={() => onCancelTask(task)}
                      title={
                        task.state === 'cancelling'
                          ? 'Waiting for cancellation confirmation'
                          : 'Cancel task'
                      }
                      className="flex items-center gap-1 px-2 py-1 rounded border border-error/40 bg-error/10 hover:bg-error/20 text-error text-[11px] font-medium disabled:opacity-50"
                    >
                      <span className="material-symbols-outlined text-[14px]">stop</span>
                      {task.state === 'cancelling' ? 'Stopping…' : 'Cancel'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
