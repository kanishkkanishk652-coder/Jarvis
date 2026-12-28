import React, { useCallback, useEffect, useState } from 'react';
import type {
  CompiledSkill,
  ExecutionHistoryEntry,
  SavedWorkflow,
  SkillVariableDef,
} from '../types/jarvis';
import {
  deleteCompiledSkill,
  fetchExecutionHistory,
  listCompiledSkills,
  migrateSavedWorkflowsToSkills,
  updateCompiledSkill,
} from '../lib/desktopHands';

interface DesktopHandsSkillsLibraryProps {
  legacyWorkflows: SavedWorkflow[];
  refreshKey?: number;
  onRunSkillGoal: (goal: string, variables?: Record<string, string>, skillId?: string) => void;
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
}

function formatSkillSource(source?: CompiledSkill['source']): string {
  switch (source) {
    case 'ai_compiled':
      return 'AI-created';
    case 'recorded':
      return 'Recorded';
    case 'manual':
      return 'Manual';
    case 'fast_path':
      return 'Fast-path';
    case 'migrated_workflow':
    case 'migrated_json':
      return 'Migrated';
    default:
      return 'AI-created';
  }
}

function formatLastRun(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function DesktopHandsSkillsLibrary({
  legacyWorkflows,
  refreshKey = 0,
  onRunSkillGoal,
  onNotify,
}: DesktopHandsSkillsLibraryProps) {
  const [skills, setSkills] = useState<CompiledSkill[]>([]);
  const [history, setHistory] = useState<ExecutionHistoryEntry[]>([]);
  const [historySkillFilter, setHistorySkillFilter] = useState<{ id: string; name: string } | null>(null);
  const [storageMode, setStorageMode] = useState<string>('sqlite');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<'skills' | 'history'>('skills');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editTriggers, setEditTriggers] = useState('');
  const [editAliases, setEditAliases] = useState('');
  const [editVariables, setEditVariables] = useState<SkillVariableDef[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [varDrafts, setVarDrafts] = useState<Record<string, Record<string, string>>>({});
  const [migrating, setMigrating] = useState(false);
  const [migrationNote, setMigrationNote] = useState<string | null>(null);

  const loadData = useCallback(async (q?: string, histSkillId?: string) => {
    setLoading(true);
    try {
      const [res, hist] = await Promise.all([
        listCompiledSkills(q),
        fetchExecutionHistory(histSkillId, 30),
      ]);
      setSkills(res.skills);
      if (res.storageMode) setStorageMode(res.storageMode);
      setHistory(hist);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(search, historySkillFilter?.id);
  }, [loadData, search, historySkillFilter?.id, refreshKey]);

  const startEdit = (skill: CompiledSkill) => {
    setEditingId(skill.id);
    setEditName(skill.name);
    setEditDesc(skill.description || '');
    setEditTriggers(skill.triggers.join(', '));
    setEditAliases((skill.aliases || []).join(', '));
    setEditVariables((skill.variables || []).map((v) => ({ ...v })));
  };

  const saveEdit = async (id: string) => {
    try {
      const triggers = editTriggers
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const aliases = editAliases
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean);
      const variables = editVariables
        .map((v) => ({
          ...v,
          name: v.name.trim().replace(/[{}]/g, ''),
          defaultValue: v.defaultValue?.trim() || undefined,
          description: v.description?.trim() || undefined,
        }))
        .filter((v) => /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(v.name));
      const updated = await updateCompiledSkill(id, {
        name: editName.trim(),
        description: editDesc.trim(),
        triggers,
        aliases,
        variables,
      });
      setSkills((prev) => prev.map((s) => (s.id === id ? updated : s)));
      setEditingId(null);
      onNotify('Skill updated', `${updated.name} (v${updated.version ?? 1})`, 'primary');
    } catch (err) {
      onNotify('Update failed', err instanceof Error ? err.message : 'Unable to save.', 'tertiary');
    }
  };

  const handleDelete = async (skill: CompiledSkill) => {
    try {
      await deleteCompiledSkill(skill.id);
      setSkills((prev) => prev.filter((s) => s.id !== skill.id));
      setConfirmDeleteId(null);
      onNotify('Skill deleted', skill.name, 'secondary');
    } catch (err) {
      onNotify('Delete failed', err instanceof Error ? err.message : 'Unable to delete.', 'tertiary');
    }
  };

  const handleMigrate = async () => {
    if (!legacyWorkflows.length || migrating) return;
    setMigrating(true);
    setMigrationNote(null);
    try {
      const res = await migrateSavedWorkflowsToSkills(legacyWorkflows);
      setMigrationNote(
        res.skipped.length > 0
          ? `Imported ${res.migrated.length} workflow(s). Preserved ${res.skipped.length} legacy item(s): ${res.skipped[0].reason}`
          : `Imported ${res.migrated.length} workflow(s) into the local Skill Registry.`
      );
      await loadData(search);
    } catch (err) {
      setMigrationNote(err instanceof Error ? err.message : 'Migration failed.');
    } finally {
      setMigrating(false);
    }
  };

  const setSkillVar = (skillId: string, varName: string, value: string) => {
    setVarDrafts((prev) => ({
      ...prev,
      [skillId]: { ...(prev[skillId] || {}), [varName]: value },
    }));
  };

  return (
    <div className="space-y-3 rounded-xl border border-outline-variant bg-surface-container/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px] text-primary">database</span>
          <h4 className="font-label text-[13px] font-semibold text-on-surface">
            Learned Skills Registry
          </h4>
          <span className="font-mono text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-surface-container-high border border-outline-variant text-on-surface-variant">
            {storageMode === 'sqlite' ? 'SQLite' : 'Local JSON'}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="inline-flex rounded-lg bg-surface-container-lowest border border-outline-variant p-0.5">
            <button
              type="button"
              onClick={() => setView('skills')}
              className={`px-2 py-0.5 rounded-md text-[11px] font-label font-semibold cursor-pointer ${
                view === 'skills'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              Skills ({skills.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setHistorySkillFilter(null);
                setView('history');
              }}
              className={`px-2 py-0.5 rounded-md text-[11px] font-label font-semibold cursor-pointer ${
                view === 'history'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              History ({history.length})
            </button>
          </div>

          {legacyWorkflows.length > 0 && (
            <button
              type="button"
              onClick={() => void handleMigrate()}
              disabled={migrating}
              className="px-2 py-1 rounded-md border border-outline-variant bg-surface-container hover:bg-surface-container-high font-label text-[11px] text-on-surface cursor-pointer disabled:opacity-50"
            >
              {migrating ? 'Importing…' : `Import ${legacyWorkflows.length} Workflow(s)`}
            </button>
          )}
        </div>
      </div>

      {migrationNote && (
        <div className="rounded-lg border border-outline-variant bg-surface-container-lowest px-2.5 py-1.5 text-[11px] text-on-surface-variant">
          {migrationNote}
        </div>
      )}

      {view === 'skills' ? (
        <>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search skills by name, trigger, or app…"
              className="flex-1 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 text-[12px] text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none focus:border-primary"
            />
            <button
              type="button"
              onClick={() => void loadData(search)}
              className="px-2.5 py-1.5 rounded-lg border border-outline-variant bg-surface-container hover:bg-surface-container-high text-[11px] font-label text-on-surface cursor-pointer"
            >
              Refresh
            </button>
          </div>

          {loading ? (
            <div className="text-[12px] text-on-surface-variant py-4 text-center">
              Loading skill registry…
            </div>
          ) : skills.length === 0 ? (
            <div className="rounded-lg border border-dashed border-outline-variant bg-surface-container-lowest p-4 text-center text-[12px] text-on-surface-variant">
              No compiled skills yet. Run a task and click <strong className="text-on-surface">Save as Skill</strong>, or import existing workflows.
            </div>
          ) : (
            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {skills.map((skill) => {
                const isEditing = editingId === skill.id;
                const vars = skill.variables || [];
                const runCount = skill.runCount ?? skill.useCount ?? 0;
                const okCount = skill.successCount ?? 0;
                const failCount = skill.failureCount ?? 0;

                return (
                  <div
                    key={skill.id}
                    className="rounded-lg border border-outline-variant bg-surface-container-lowest p-2.5 space-y-2"
                  >
                    {isEditing ? (
                      <div className="space-y-1.5">
                        <input
                          type="text"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          placeholder="Skill name"
                          className="w-full rounded bg-surface-container border border-outline-variant px-2 py-1 text-[12px] text-on-surface"
                        />
                        <input
                          type="text"
                          value={editDesc}
                          onChange={(e) => setEditDesc(e.target.value)}
                          placeholder="Short description"
                          className="w-full rounded bg-surface-container border border-outline-variant px-2 py-1 text-[11px] text-on-surface"
                        />
                        <input
                          type="text"
                          value={editTriggers}
                          onChange={(e) => setEditTriggers(e.target.value)}
                          placeholder="Trigger phrases (comma separated, supports {{topic}})"
                          className="w-full rounded bg-surface-container border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface"
                        />
                        <input
                          type="text"
                          value={editAliases}
                          onChange={(e) => setEditAliases(e.target.value)}
                          placeholder="Aliases (comma separated, optional)"
                          className="w-full rounded bg-surface-container border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface"
                        />
                        <div className="space-y-1 pt-0.5">
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-[10px] text-on-surface-variant">
                              Variables ({editVariables.length})
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setEditVariables((prev) => [
                                  ...prev,
                                  { name: `var${prev.length + 1}`, defaultValue: '', required: true, type: 'text' },
                                ])
                              }
                              className="text-[10px] font-label text-primary hover:underline cursor-pointer"
                            >
                              + Add variable
                            </button>
                          </div>
                          {editVariables.map((v, vIdx) => (
                            <div key={`${skill.id}-var-${vIdx}`} className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={v.name}
                                onChange={(e) =>
                                  setEditVariables((prev) =>
                                    prev.map((item, idx) =>
                                      idx === vIdx ? { ...item, name: e.target.value } : item
                                    )
                                  )
                                }
                                placeholder="name"
                                className="w-28 rounded bg-surface-container border border-outline-variant px-1.5 py-0.5 font-mono text-[10px] text-on-surface"
                              />
                              <input
                                type="text"
                                value={v.defaultValue || ''}
                                onChange={(e) =>
                                  setEditVariables((prev) =>
                                    prev.map((item, idx) =>
                                      idx === vIdx ? { ...item, defaultValue: e.target.value } : item
                                    )
                                  )
                                }
                                placeholder="default value"
                                className="flex-1 rounded bg-surface-container border border-outline-variant px-1.5 py-0.5 font-mono text-[10px] text-on-surface"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  setEditVariables((prev) => prev.filter((_, idx) => idx !== vIdx))
                                }
                                className="px-1.5 py-0.5 text-[10px] text-on-surface-variant hover:text-error cursor-pointer"
                              >
                                ×
                              </button>
                            </div>
                          ))}
                        </div>
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="px-2 py-0.5 rounded text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveEdit(skill.id)}
                            className="px-2.5 py-0.5 rounded bg-primary text-on-primary text-[11px] font-semibold cursor-pointer"
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-label text-[12px] font-semibold text-on-surface truncate">
                                {skill.name}
                              </span>
                              <span className="font-mono text-[10px] text-on-surface-variant">
                                v{skill.version ?? 1}
                              </span>
                              <span className="font-mono text-[10px] px-1 rounded bg-surface-container text-secondary border border-outline-variant">
                                {formatSkillSource(skill.source)}
                              </span>
                              <span className="font-mono text-[10px] px-1 rounded bg-surface-container text-primary">
                                {skill.steps.length} step{skill.steps.length === 1 ? '' : 's'}
                              </span>
                              {skill.coordinateDependent && (
                                <span
                                  className="font-mono text-[10px] px-1 rounded bg-surface-container text-tertiary"
                                  title={
                                    skill.referenceScreen
                                      ? `Recorded at ${skill.referenceScreen.width}×${skill.referenceScreen.height}`
                                      : 'Uses normalized screen coordinates'
                                  }
                                >
                                  {skill.referenceScreen
                                    ? `${skill.referenceScreen.width}×${skill.referenceScreen.height}`
                                    : 'coord'}
                                </span>
                              )}
                            </div>
                            {skill.description && (
                              <p className="text-[11px] text-on-surface-variant truncate mt-0.5">
                                {skill.description}
                              </p>
                            )}
                            <p className="font-mono text-[10px] text-on-surface-variant/80 mt-0.5 truncate">
                              Triggers: {skill.triggers.join(' · ')}
                            </p>
                            {skill.aliases && skill.aliases.length > 0 && (
                              <p className="font-mono text-[10px] text-on-surface-variant/70 truncate">
                                Aliases: {skill.aliases.join(' · ')}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                onRunSkillGoal(skill.triggers[0] || skill.name, varDrafts[skill.id], skill.id)
                              }
                              className="px-2 py-1 rounded-md bg-primary/15 border border-primary/40 text-primary font-label text-[11px] font-semibold hover:bg-primary/25 cursor-pointer"
                            >
                              Run
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setHistorySkillFilter({ id: skill.id, name: skill.name });
                                setView('history');
                              }}
                              className="px-1.5 py-1 rounded-md border border-outline-variant text-on-surface-variant hover:text-on-surface text-[11px] cursor-pointer"
                              title="Inspect execution history"
                            >
                              Log
                            </button>
                            <button
                              type="button"
                              onClick={() => startEdit(skill)}
                              className="px-1.5 py-1 rounded-md border border-outline-variant text-on-surface-variant hover:text-on-surface text-[11px] cursor-pointer"
                            >
                              Edit
                            </button>
                            {confirmDeleteId === skill.id ? (
                              <button
                                type="button"
                                onClick={() => void handleDelete(skill)}
                                className="px-1.5 py-1 rounded-md bg-error/20 border border-error/50 text-error text-[11px] font-semibold cursor-pointer"
                              >
                                Confirm
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(skill.id)}
                                className="px-1.5 py-1 rounded-md border border-outline-variant text-on-surface-variant hover:text-error text-[11px] cursor-pointer"
                              >
                                Del
                              </button>
                            )}
                          </div>
                        </div>

                        {vars.length > 0 && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                            {vars.map((v) => (
                              <input
                                key={v.name}
                                type="text"
                                value={varDrafts[skill.id]?.[v.name] ?? v.defaultValue ?? ''}
                                onChange={(e) => setSkillVar(skill.id, v.name, e.target.value)}
                                placeholder={`{{${v.name}}}${v.description ? ` — ${v.description}` : ''}`}
                                className="rounded bg-surface-container border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface placeholder:text-on-surface-variant/60"
                              />
                            ))}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-on-surface-variant">
                          <span>Runs: {runCount}</span>
                          <span className="text-secondary">OK: {okCount}</span>
                          <span className={failCount > 0 ? 'text-error' : ''}>Fail: {failCount}</span>
                          <span>Avg: {skill.avgDurationMs ? `${Math.round(skill.avgDurationMs)}ms` : '—'}</span>
                          <span>Last: {formatLastRun(skill.lastRunAtMs)}</span>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <div className="space-y-2">
          {historySkillFilter && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-outline-variant bg-surface-container-lowest px-2.5 py-1.5 text-[11px]">
              <span className="text-on-surface-variant">
                History for <strong className="text-on-surface">{historySkillFilter.name}</strong>
              </span>
              <button
                type="button"
                onClick={() => setHistorySkillFilter(null)}
                className="text-primary font-label hover:underline cursor-pointer"
              >
                Show all
              </button>
            </div>
          )}
          {history.length === 0 ? (
            <div className="rounded-lg border border-dashed border-outline-variant bg-surface-container-lowest p-4 text-center text-[12px] text-on-surface-variant">
              No executions recorded yet.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
          {history.map((h) => (
            <div
              key={h.id}
              className="rounded-lg border border-outline-variant bg-surface-container-lowest px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`font-mono text-[10px] uppercase font-semibold ${
                      h.status === 'completed'
                        ? 'text-secondary'
                        : h.status === 'failed'
                          ? 'text-error'
                          : 'text-tertiary'
                    }`}
                  >
                    {h.status}
                  </span>
                  <span className="truncate text-on-surface font-medium">
                    {h.skillName || h.goal}
                  </span>
                </div>
                <div className="font-mono text-[10px] text-on-surface-variant flex flex-wrap gap-2">
                  <span>{h.planSource}</span>
                  <span>{h.aiCalls} AI call{h.aiCalls === 1 ? '' : 's'}</span>
                  <span>{h.stepsCompleted}/{h.stepsTotal} steps</span>
                  {h.recoveryAttempts > 0 && <span>{h.recoveryAttempts} retry</span>}
                </div>
              </div>
              <span className="font-mono text-[10px] text-on-surface-variant shrink-0">
                {Math.round(h.totalMs)}ms
              </span>
            </div>
          ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
