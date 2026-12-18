import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  MEMORY_CATEGORIES,
  getMemoryCategoryLabel,
  sortMemories,
} from '../lib/memory';
import type { MemoryCategory, UserMemory } from '../types/jarvis';

interface MemoryManagerDrawerProps {
  open: boolean;
  onClose: () => void;
  assistantName: string;
  memories: UserMemory[];
  learningPaused: boolean;
  extracting: boolean;
  extractStatus: string | null;
  isLocalDev?: boolean;
  onToggleLearningPaused: () => void;
  onAddMemory: (
    category: MemoryCategory,
    content: string,
    pinned: boolean
  ) => Promise<string | null>;
  onUpdateMemory: (
    id: string,
    patch: Partial<Pick<UserMemory, 'category' | 'content' | 'pinned'>>
  ) => Promise<string | null>;
  onDeleteMemory: (id: string) => Promise<void>;
  onExtractFromChat: () => Promise<void>;
}

type MemoryFilter = 'all' | 'pinned' | MemoryCategory;

function formatSourceLabel(source: UserMemory['source']): string {
  if (source === 'auto') return 'Auto';
  if (source === 'task') return 'Task';
  return 'Manual';
}

export function MemoryManagerDrawer({
  open,
  onClose,
  assistantName,
  memories,
  learningPaused,
  extracting,
  extractStatus,
  isLocalDev = false,
  onToggleLearningPaused,
  onAddMemory,
  onUpdateMemory,
  onDeleteMemory,
  onExtractFromChat,
}: MemoryManagerDrawerProps) {
  const [filter, setFilter] = useState<MemoryFilter>('all');
  const [search, setSearch] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference');
  const [newContent, setNewContent] = useState('');
  const [newPinned, setNewPinned] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [savingAdd, setSavingAdd] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCategory, setEditCategory] = useState<MemoryCategory>('general');
  const [editContent, setEditContent] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => closeBtnRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingId) {
          setEditingId(null);
          setEditError(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, editingId]);

  const sortedMemories = useMemo(() => sortMemories(memories), [memories]);
  const pinnedCount = useMemo(
    () => memories.reduce((acc, m) => acc + (m.pinned ? 1 : 0), 0),
    [memories]
  );

  const filteredMemories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedMemories.filter((m) => {
      if (filter === 'pinned' && !m.pinned) return false;
      if (filter !== 'all' && filter !== 'pinned' && m.category !== filter) return false;
      if (!q) return true;
      const catLabel = getMemoryCategoryLabel(m.category).toLowerCase();
      return m.content.toLowerCase().includes(q) || catLabel.includes(q);
    });
  }, [sortedMemories, filter, search]);

  if (!open || typeof document === 'undefined') return null;

  const activePlaceholder =
    MEMORY_CATEGORIES.find((c) => c.id === newCategory)?.placeholder ??
    'Add a fact to remember';

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingAdd) return;
    setAddError(null);
    const trimmed = newContent.trim();
    if (!trimmed) {
      setAddError('Enter a short fact to save.');
      return;
    }
    setSavingAdd(true);
    try {
      const err = await onAddMemory(newCategory, trimmed, newPinned);
      if (err) {
        setAddError(err);
      } else {
        setNewContent('');
        setNewPinned(false);
      }
    } finally {
      setSavingAdd(false);
    }
  };

  const startEdit = (m: UserMemory) => {
    setEditingId(m.id);
    setEditCategory(m.category);
    setEditContent(m.content);
    setEditError(null);
  };

  const handleSaveEdit = async (id: string) => {
    if (savingEdit) return;
    setEditError(null);
    const trimmed = editContent.trim();
    if (!trimmed) {
      setEditError('Memory text cannot be empty.');
      return;
    }
    setSavingEdit(true);
    try {
      const err = await onUpdateMemory(id, {
        category: editCategory,
        content: trimmed,
      });
      if (err) {
        setEditError(err);
      } else {
        setEditingId(null);
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const filterOptions: Array<{ id: MemoryFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'pinned', label: `Pinned (${pinnedCount})` },
    ...MEMORY_CATEGORIES.map((c) => ({ id: c.id as MemoryFilter, label: c.label })),
  ];

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="memory-drawer-title"
        className="w-full max-w-lg h-full bg-surface-container border-l border-outline-variant flex flex-col shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-outline-variant">
          <div className="min-w-0">
            <h2
              id="memory-drawer-title"
              className="font-title text-[18px] leading-[24px] font-semibold text-on-surface"
            >
              Memory &amp; Personalization
            </h2>
            <p className="mt-0.5 text-[12px] leading-[18px] text-on-surface-variant tabular-nums">
              {memories.length} saved · {pinnedCount} pinned ·{' '}
              {isLocalDev ? 'Saved locally' : 'Synced with local cache'}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-medium text-on-surface-variant whitespace-nowrap">
                {learningPaused ? 'Paused' : 'Learning'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={!learningPaused}
                aria-label="Automatic memory learning"
                onClick={onToggleLearningPaused}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary ${
                  !learningPaused ? 'bg-secondary' : 'bg-surface-container-highest'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 rounded-full transition-transform duration-100 ${
                    !learningPaused
                      ? 'translate-x-4 bg-on-secondary'
                      : 'translate-x-0 bg-outline'
                  }`}
                />
              </button>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close Memory Manager"
              className="inline-flex items-center justify-center w-8 h-8 rounded-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer shrink-0"
            >
              <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        </div>

        {/* Intro & Quick Add */}
        <div className="px-5 py-3.5 border-b border-outline-variant bg-surface-container-low/60 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-[12px] leading-[17px] text-on-surface-variant">
              {assistantName} uses pinned and recent facts in chat and live voice. Passwords, OTPs, and card numbers are never saved.
            </p>
            <button
              type="button"
              onClick={() => void onExtractFromChat()}
              disabled={extracting}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-outline-variant bg-surface-container hover:bg-surface-container-high text-[12px] font-medium text-on-surface disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[16px] text-primary" aria-hidden="true">
                auto_awesome
              </span>
              {extracting ? 'Scanning…' : 'Scan recent chat'}
            </button>
          </div>

          {extractStatus && (
            <p className="text-[12px] leading-[16px] text-tertiary">{extractStatus}</p>
          )}

          <form onSubmit={(e) => void handleAddSubmit(e)} className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <select
                aria-label="Memory category"
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                className="h-9 px-2.5 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface focus:outline-none focus:border-primary shrink-0"
              >
                {MEMORY_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={newContent}
                onChange={(e) => {
                  setNewContent(e.target.value);
                  if (addError) setAddError(null);
                }}
                maxLength={320}
                placeholder={activePlaceholder}
                aria-label="New memory fact"
                className="flex-1 min-w-0 h-9 px-3 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none focus:border-primary"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 text-[12px] text-on-surface-variant cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={newPinned}
                  onChange={(e) => setNewPinned(e.target.checked)}
                  className="rounded border-outline-variant accent-primary cursor-pointer"
                />
                Pin so it is always prioritized
              </label>
              <button
                type="submit"
                disabled={savingAdd || !newContent.trim()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-primary text-on-primary text-[12px] font-semibold hover:opacity-90 disabled:opacity-45 transition-opacity cursor-pointer whitespace-nowrap shrink-0"
              >
                {savingAdd ? 'Saving…' : 'Add fact'}
              </button>
            </div>
            {addError && (
              <p className="text-[12px] leading-[16px] text-error">{addError}</p>
            )}
          </form>
        </div>

        {/* Search & Filter */}
        <div className="px-5 py-3 border-b border-outline-variant flex flex-col gap-2.5">
          <div className="relative">
            <span
              className="material-symbols-outlined text-[17px] text-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            >
              search
            </span>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search saved memories"
              aria-label="Search saved memories"
              className="w-full h-8 pl-8 pr-3 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none focus:border-primary"
            />
          </div>
          <div
            role="tablist"
            aria-label="Filter memories by category"
            className="flex items-center gap-3 overflow-x-auto pb-0.5 text-[12px]"
          >
            {filterOptions.map((opt) => {
              const active = filter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(opt.id)}
                  className={`pb-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                    active
                      ? 'border-primary text-primary font-semibold'
                      : 'border-transparent text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* List */}
        <div className="flex-1 overflow-y-auto px-5">
          {filteredMemories.length === 0 ? (
            <div className="py-14 text-center flex flex-col items-center gap-2">
              <span
                className="material-symbols-outlined text-[28px] text-on-surface-variant/60"
                aria-hidden="true"
              >
                psychology
              </span>
              <p className="text-[13px] font-medium text-on-surface">
                {memories.length === 0
                  ? 'No saved memories yet'
                  : 'No memories match this filter'}
              </p>
              <p className="text-[12px] text-on-surface-variant max-w-xs">
                {memories.length === 0
                  ? learningPaused
                    ? 'Automatic learning is paused. Add a fact above or resume learning to save preferences from chats.'
                    : `Tell ${assistantName} your name, preferences, routines, or projects — or say "remember that…" anytime.`
                  : 'Try another search term or switch back to All.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-outline-variant/60">
              {filteredMemories.map((m) => {
                const isEditing = editingId === m.id;
                return (
                  <li key={m.id} className="py-3">
                    {isEditing ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center gap-2">
                          <select
                            aria-label="Edit category"
                            value={editCategory}
                            onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                            className="h-8 px-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface focus:outline-none focus:border-primary shrink-0"
                          >
                            {MEMORY_CATEGORIES.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={editContent}
                            onChange={(e) => {
                              setEditContent(e.target.value);
                              if (editError) setEditError(null);
                            }}
                            maxLength={320}
                            aria-label="Edit memory fact"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleSaveEdit(m.id);
                              }
                            }}
                            className="flex-1 min-w-0 h-8 px-2.5 rounded-md bg-surface-container-lowest border border-outline-variant text-[13px] text-on-surface focus:outline-none focus:border-primary"
                          />
                        </div>
                        {editError && (
                          <p className="text-[12px] text-error">{editError}</p>
                        )}
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(null);
                              setEditError(null);
                            }}
                            className="px-2.5 py-1 rounded-md text-[12px] text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high cursor-pointer whitespace-nowrap"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={savingEdit || !editContent.trim()}
                            onClick={() => void handleSaveEdit(m.id)}
                            className="px-2.5 py-1 rounded-md bg-primary text-on-primary text-[12px] font-semibold hover:opacity-90 disabled:opacity-45 cursor-pointer whitespace-nowrap"
                          >
                            {savingEdit ? 'Saving…' : 'Save'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-[13px] leading-[19px] text-on-surface break-words">
                            {m.content}
                          </p>
                          <p className="mt-1 text-[11px] leading-[16px] text-on-surface-variant">
                            {getMemoryCategoryLabel(m.category)} · {formatSourceLabel(m.source)}
                            {m.pinned ? (
                              <span className="text-primary font-medium"> · Pinned</span>
                            ) : null}
                          </p>
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void onUpdateMemory(m.id, { pinned: !m.pinned })}
                            aria-label={m.pinned ? 'Unpin memory' : 'Pin memory'}
                            title={m.pinned ? 'Unpin' : 'Pin'}
                            className={`inline-flex items-center justify-center w-7 h-7 rounded-md transition-colors cursor-pointer ${
                              m.pinned
                                ? 'text-primary hover:bg-surface-container-high'
                                : 'text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high'
                            }`}
                          >
                            <span
                              className="material-symbols-outlined text-[16px]"
                              style={m.pinned ? { fontVariationSettings: "'FILL' 1" } : undefined}
                              aria-hidden="true"
                            >
                              keep
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => startEdit(m)}
                            aria-label="Edit memory"
                            title="Edit"
                            className="inline-flex items-center justify-center w-7 h-7 rounded-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                              edit
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDeleteMemory(m.id)}
                            aria-label="Delete memory"
                            title="Delete"
                            className="inline-flex items-center justify-center w-7 h-7 rounded-md text-on-surface-variant hover:text-error hover:bg-surface-container-high transition-colors cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                              delete
                            </span>
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
