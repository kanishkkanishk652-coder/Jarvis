import { memo, useState, type FormEvent, type RefObject } from 'react';
import type { TaskFilter, TaskItem } from '../types/jarvis';

interface TaskManagerCardProps {
  tasks: TaskItem[];
  filter: TaskFilter;
  onFilterChange: (filter: TaskFilter) => void;
  onAddTask: (title: string) => void;
  onToggleTask: (id: string) => void;
  onDeleteTask: (id: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}

export const TaskManagerCard = memo(function TaskManagerCard({
  tasks,
  filter,
  onFilterChange,
  onAddTask,
  onToggleTask,
  onDeleteTask,
  inputRef,
}: TaskManagerCardProps) {
  const [newTitle, setNewTitle] = useState('');

  const openCount = tasks.filter((t) => t.status === 'open').length;
  const visibleTasks = tasks.filter((t) =>
    filter === 'all' ? true : t.status === filter
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    onAddTask(trimmed);
    setNewTitle('');
  };

  return (
    <div
      id="task-manager"
      className="rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
            Task Manager
          </h2>
          <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary bg-surface-container-high px-2 py-0.5 rounded-full border border-primary/30 tabular-nums whitespace-nowrap shrink-0">
            {openCount} open
          </span>
        </div>

        <div
          className="inline-flex rounded-full bg-surface-container-lowest p-1 border border-outline-variant"
          role="group"
          aria-label="Filter tasks"
        >
          {(['all', 'open', 'done'] as const).map((f) => {
            const active = filter === f;
            return (
              <button
                key={f}
                type="button"
                onClick={() => onFilterChange(f)}
                className={`px-2 py-0.5 rounded-full font-label text-[11px] leading-[16px] tracking-[0.5px] font-semibold capitalize transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-surface-container-high text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {f}
              </button>
            );
          })}
        </div>
      </div>

      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <label className="flex-1">
          <span className="sr-only">New task title</span>
          <input
            ref={inputRef}
            id="new-task-input"
            type="text"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Add a new task..."
            className="w-full rounded-full bg-surface-container-lowest border border-outline-variant px-4 py-1.5 font-body text-[14px] leading-[20px] text-on-surface placeholder:text-outline focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
          />
        </label>
        <button
          type="submit"
          className="inline-flex items-center justify-center px-4 py-1.5 rounded-full bg-primary text-on-primary font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-primary-container cursor-pointer whitespace-nowrap shrink-0"
        >
          Add
        </button>
      </form>

      <div className="flex flex-col gap-2">
        {visibleTasks.length === 0 ? (
          <div className="rounded-lg bg-surface-container p-4 border border-outline-variant text-center">
            <p className="font-body text-[13px] text-on-surface-variant">
              No {filter === 'all' ? '' : filter} tasks right now.
            </p>
          </div>
        ) : (
          visibleTasks.map((task) => {
            const done = task.status === 'done';
            return (
              <div
                key={task.id}
                className="group flex items-center justify-between gap-2 rounded-lg bg-surface-container p-4 border border-outline-variant hover:bg-surface-container-high transition-colors duration-100"
              >
                <label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={done}
                    onChange={() => onToggleTask(task.id)}
                    className="rounded-sm bg-surface-container-lowest border-outline text-primary accent-primary focus:ring-primary cursor-pointer"
                  />
                  <span
                    className={`font-body text-[14px] leading-[20px] truncate ${
                      done
                        ? 'text-on-surface-variant line-through'
                        : 'text-on-surface'
                    }`}
                  >
                    {task.title}
                  </span>
                </label>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums ${
                      done
                        ? 'text-secondary'
                        : task.tag === 'High' || task.tag === 'Today'
                          ? 'text-primary'
                          : 'text-on-surface-variant'
                    }`}
                  >
                    {done ? 'Done' : task.tag}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove task ${task.title}`}
                    onClick={() => onDeleteTask(task.id)}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-on-surface-variant hover:text-error transition-opacity duration-100 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      close
                    </span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
