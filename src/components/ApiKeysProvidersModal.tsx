import { useCallback, useEffect, useState } from 'react';
import type {
  KeySlotId,
  OpenRouterCatalogEntry,
  ProviderHealthState,
  ProviderSlotPublicStatus,
  PublicProvidersStatus,
  SearchProviderId,
  TelemetrySummary,
  TextProviderId,
} from '../types/jarvis';
import { getWebAuthHeaders } from '../lib/firebase';
import { CredentialSetupGuide } from './ui/CredentialSetupGuide';

interface ApiKeysProvidersModalProps {
  open: boolean;
  onClose: () => void;
  status: PublicProvidersStatus | null;
  onStatusUpdated: (next: PublicProvidersStatus) => void;
}

const TEXT_PROVIDER_OPTIONS: Array<{ value: TextProviderId | 'auto'; label: string }> = [
  { value: 'auto', label: 'Auto (first healthy)' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'groq', label: 'Groq' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic Claude' },
  { value: 'ollama', label: 'Ollama / Local' },
];

const FALLBACK_PROVIDER_OPTIONS: Array<{ value: TextProviderId | 'none'; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'groq', label: 'Groq' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic Claude' },
  { value: 'ollama', label: 'Ollama / Local' },
];

const SEARCH_LABEL: Record<SearchProviderId, string> = {
  google_search: 'Google Search',
  tavily: 'Tavily',
  serper: 'Serper',
  openrouter_online: 'OpenRouter Web',
};

function StatusBadge({ status }: { status: ProviderHealthState }) {
  if (status === 'connected') {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-secondary whitespace-nowrap shrink-0">
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          check_circle
        </span>
        <span>Verified</span>
      </span>
    );
  }
  if (status === 'unverified') {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-primary whitespace-nowrap shrink-0">
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          help
        </span>
        <span>Untested</span>
      </span>
    );
  }
  if (status === 'rate-limited') {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-tertiary whitespace-nowrap shrink-0">
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          schedule
        </span>
        <span>Rate-limited</span>
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-error whitespace-nowrap shrink-0">
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          error
        </span>
        <span>Error</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-on-surface-variant whitespace-nowrap shrink-0">
      <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
        radio_button_unchecked
      </span>
      <span>Missing</span>
    </span>
  );
}

function formatTs(ts: number | null | undefined): string {
  if (!ts) return 'Never';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ApiKeysProvidersModal({
  open,
  onClose,
  status,
  onStatusUpdated,
}: ApiKeysProvidersModalProps) {
  const [activeTab, setActiveTab] = useState<'providers' | 'diagnostics'>('providers');
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({});
  const [ollamaUrlDraft, setOllamaUrlDraft] = useState('http://localhost:11434/v1');
  const [openRouterModels, setOpenRouterModels] = useState<OpenRouterCatalogEntry[]>([]);
  const [telemetry, setTelemetry] = useState<TelemetrySummary | null>(null);
  const [busySlot, setBusySlot] = useState<string | null>(null);
  const [slotFeedback, setSlotFeedback] = useState<
    Record<string, { tone: 'ok' | 'warn' | 'err'; text: string }>
  >({});
  const [globalNotice, setGlobalNotice] = useState<{
    tone: 'ok' | 'warn' | 'err';
    text: string;
  } | null>(null);

  const refreshDiagnostics = useCallback(async () => {
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch('/api/providers/diagnostics', {
        cache: 'no-store',
        credentials: 'include',
        headers,
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.status) {
        const nextStatus = data.status as PublicProvidersStatus;
        onStatusUpdated(nextStatus);
        const nextModels: Record<string, string> = {};
        for (const p of nextStatus.providers) {
          if (p.model) nextModels[p.slot] = p.model;
          if (p.slot === 'ollama' && p.baseUrl) setOllamaUrlDraft(p.baseUrl);
        }
        setModelDrafts((prev) => ({ ...nextModels, ...prev }));
      }
      if (data.telemetry) setTelemetry(data.telemetry as TelemetrySummary);
      if (Array.isArray(data.openRouterModels)) {
        setOpenRouterModels(data.openRouterModels as OpenRouterCatalogEntry[]);
      }
    } catch {
      setGlobalNotice({ tone: 'err', text: 'Unable to load provider diagnostics from server.' });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!open) {
      setKeyDrafts({});
      return;
    }
    setGlobalNotice(null);
    setSlotFeedback({});
    void refreshDiagnostics();
  }, [open, refreshDiagnostics]);

  if (!open) return null;

  const setFeedback = (slot: string, tone: 'ok' | 'warn' | 'err', text: string) => {
    setSlotFeedback((prev) => ({ ...prev, [slot]: { tone, text } }));
  };

  const handleUpdateRouting = async (patch: {
    primary?: TextProviderId | 'auto';
    secondary?: TextProviderId | 'none';
    tertiary?: TextProviderId | 'none';
    freeOnlyMode?: boolean;
  }) => {
    setGlobalNotice(null);
    setBusySlot('routing');
    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/providers/routing', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGlobalNotice({ tone: 'err', text: data.error || 'Could not update routing preferences.' });
        return;
      }
      if (data.status) onStatusUpdated(data.status as PublicProvidersStatus);
      setGlobalNotice({
        tone: 'ok',
        text: 'Routing preferences saved. Live Voice remains strictly locked to Gemini.',
      });
    } catch {
      setGlobalNotice({ tone: 'err', text: 'Failed to reach server.' });
    } finally {
      setBusySlot(null);
    }
  };

  const handleResetSessionTelemetry = async () => {
    setBusySlot('reset-telemetry');
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch('/api/ai/telemetry/reset-session', {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.telemetry) {
        setTelemetry(data.telemetry as TelemetrySummary);
      }
    } finally {
      setBusySlot(null);
    }
  };

  const handleToggleOpenRouterOnline = async (enabled: boolean) => {
    setBusySlot('openrouter-online');
    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/providers/select', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ openRouterOnlineEnabled: enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback('openrouter', 'err', data.error || 'Could not toggle OpenRouter web mode.');
        return;
      }
      if (data.status) onStatusUpdated(data.status as PublicProvidersStatus);
      setFeedback(
        'openrouter',
        data.warning ? 'warn' : 'ok',
        data.warning ||
          (enabled
            ? 'OpenRouter :online web routing enabled for compatible non-free models.'
            : 'OpenRouter :online web routing turned off.')
      );
    } catch {
      setFeedback('openrouter', 'err', 'Network error.');
    } finally {
      setBusySlot(null);
    }
  };

  const handleSaveSlot = async (entry: ProviderSlotPublicStatus) => {
    const slot = entry.slot;
    setBusySlot(`save-${slot}`);
    setSlotFeedback((prev) => {
      const next = { ...prev };
      delete next[slot];
      return next;
    });

    try {
      const payload =
        slot === 'ollama'
          ? {
              slot,
              baseUrl: ollamaUrlDraft.trim(),
              model: modelDrafts[slot]?.trim() || entry.defaultModel,
            }
          : {
              slot,
              apiKey: keyDrafts[slot]?.trim() || undefined,
              model: entry.defaultModel ? modelDrafts[slot]?.trim() || undefined : undefined,
            };

      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/providers/key', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback(slot, 'err', data.error || 'Could not save settings.');
        return;
      }

      setKeyDrafts((prev) => ({ ...prev, [slot]: '' }));
      if (data.status) {
        const nextStatus = data.status as PublicProvidersStatus;
        onStatusUpdated(nextStatus);
        const updatedSlot = nextStatus.providers.find((p) => p.slot === slot);
        if (updatedSlot?.model) {
          setModelDrafts((prev) => ({ ...prev, [slot]: updatedSlot.model }));
        }
      }
      setFeedback(
        slot,
        data.warning ? 'warn' : 'ok',
        data.warning || 'Saved to encrypted vault. Click Test to verify the model responds.'
      );
    } catch {
      setFeedback(slot, 'err', 'Network error while saving.');
    } finally {
      setBusySlot(null);
    }
  };

  const handleTestSlot = async (entry: ProviderSlotPublicStatus) => {
    const slot = entry.slot;
    setBusySlot(`test-${slot}`);
    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/providers/test', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          slot,
          apiKey: slot !== 'ollama' ? keyDrafts[slot]?.trim() || undefined : undefined,
          model: entry.defaultModel ? modelDrafts[slot]?.trim() || undefined : undefined,
          baseUrl: slot === 'ollama' ? ollamaUrlDraft.trim() || undefined : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.providerStatus) onStatusUpdated(data.providerStatus as PublicProvidersStatus);
      setFeedback(
        slot,
        data.ok ? 'ok' : data.status === 'rate-limited' ? 'warn' : 'err',
        data.message || data.error || (data.ok ? 'Key verified.' : 'Verification failed.')
      );
      void refreshDiagnostics();
    } catch {
      setFeedback(slot, 'err', 'Could not reach test endpoint.');
    } finally {
      setBusySlot(null);
    }
  };

  const handleClearSlot = async (slot: KeySlotId | 'ollama') => {
    setBusySlot(`clear-${slot}`);
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch(`/api/providers/key/${slot}`, {
        method: 'DELETE',
        credentials: 'include',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback(slot, 'err', data.error || 'Could not clear key.');
        return;
      }
      setKeyDrafts((prev) => ({ ...prev, [slot]: '' }));
      if (data.status) onStatusUpdated(data.status as PublicProvidersStatus);
      setFeedback(slot, 'ok', 'Cleared.');
    } catch {
      setFeedback(slot, 'err', 'Network error while clearing.');
    } finally {
      setBusySlot(null);
    }
  };

  const providers = status?.providers ?? [];
  const textProviders = providers.filter((p) => p.slot !== 'tavily' && p.slot !== 'serper');
  const searchFallbacks = providers.filter((p) => p.slot === 'tavily' || p.slot === 'serper');
  const isAccountVault = status?.vaultMode === 'account-encrypted';
  const isLocalVault = status?.vaultMode === 'local-encrypted';
  const searchList = status?.webSearchProviders ?? [];

  const renderCapabilityTags = (entry: ProviderSlotPublicStatus) => {
    const caps = entry.capabilities;
    if (!caps) return null;
    const tags: Array<{ label: string; active: boolean }> = [
      { label: 'Tools', active: caps.supportsTools },
      { label: 'JSON', active: caps.supportsJsonMode },
      { label: 'Vision', active: caps.supportsVision },
      { label: 'Stream', active: caps.supportsStreaming },
      { label: caps.isFree ? 'Free' : 'Paid', active: caps.isFree },
    ];
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {tags.map((t) => (
          <span
            key={t.label}
            className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
              t.active
                ? 'border-secondary/30 bg-secondary/10 text-secondary'
                : 'border-outline-variant bg-surface-container text-on-surface-variant/70'
            }`}
          >
            {t.label}
          </span>
        ))}
        {caps.isAutoRouter && (
          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-tertiary/40 bg-tertiary/10 text-tertiary">
            Auto-Router
          </span>
        )}
      </div>
    );
  };

  const renderSlotCard = (entry: ProviderSlotPublicStatus) => {
    const slot = entry.slot;
    const isOllama = slot === 'ollama';
    const isGemini = slot === 'gemini';
    const isOpenRouter = slot === 'openrouter';
    const fb = slotFeedback[slot];
    const hasDraftKey = Boolean(keyDrafts[slot]?.trim());
    const canSave = isOllama
      ? Boolean(ollamaUrlDraft.trim())
      : hasDraftKey || Boolean(entry.defaultModel && (modelDrafts[slot]?.trim() || '') !== entry.model);
    const canTest = isOllama ? Boolean(ollamaUrlDraft.trim()) : hasDraftKey || entry.configured;

    return (
      <div
        key={slot}
        className={`rounded-xl border p-4 flex flex-col gap-3 ${
          isGemini && !entry.configured
            ? 'bg-tertiary/8 border-tertiary/40'
            : 'bg-surface-container-low border-outline-variant'
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-title text-[14px] font-semibold text-on-surface">
                {entry.label}
              </span>
              {isGemini && (
                <span className="font-mono text-[10px] font-semibold text-primary uppercase tracking-wider">
                  Live Voice Key
                </span>
              )}
              {typeof entry.avgResponseMs === 'number' && entry.avgResponseMs > 0 && (
                <span className="font-mono text-[10px] text-on-surface-variant tabular-nums">
                  {entry.avgResponseMs}ms avg
                </span>
              )}
            </div>
            <div className="font-mono text-[11px] text-on-surface-variant mt-0.5 truncate">
              {entry.configured
                ? `Active: ${entry.maskedKey}${
                    entry.source === 'account'
                      ? ' (account vault)'
                      : entry.source === 'vault'
                        ? ' (local vault)'
                        : entry.source === 'session'
                          ? ' (session)'
                          : entry.source === 'env'
                            ? ' (server .env)'
                            : ''
                  }`
                : 'No key saved'}
            </div>
          </div>
          <StatusBadge status={entry.status} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {isOllama ? (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] text-on-surface-variant">Endpoint URL</span>
              <input
                type="url"
                value={ollamaUrlDraft}
                onChange={(e) => setOllamaUrlDraft(e.target.value)}
                placeholder="http://localhost:11434/v1"
                autoComplete="off"
                className="rounded-lg bg-surface-container border border-outline-variant px-3 py-1.5 font-mono text-[12px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
              />
            </label>
          ) : (
            <label className={`flex flex-col gap-1 ${!entry.defaultModel ? 'sm:col-span-2' : ''}`}>
              <span className="font-mono text-[11px] text-on-surface-variant">API Key</span>
              <input
                type="password"
                value={keyDrafts[slot] ?? ''}
                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [slot]: e.target.value }))}
                placeholder={
                  entry.configured ? 'Enter new key to replace...' : `Paste ${entry.label} key`
                }
                autoComplete="new-password"
                spellCheck={false}
                className="rounded-lg bg-surface-container border border-outline-variant px-3 py-1.5 font-mono text-[12px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
              />
            </label>
          )}

          {entry.defaultModel && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] text-on-surface-variant">Model Override</span>
              <input
                type="text"
                value={modelDrafts[slot] ?? entry.model}
                onChange={(e) => setModelDrafts((prev) => ({ ...prev, [slot]: e.target.value }))}
                placeholder={entry.defaultModel}
                autoComplete="off"
                spellCheck={false}
                className="rounded-lg bg-surface-container border border-outline-variant px-3 py-1.5 font-mono text-[12px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
              />
            </label>
          )}
        </div>

        {isOpenRouter && openRouterModels.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[11px] text-on-surface-variant">
              Pick Specific OpenRouter Free Model (recommended over openrouter/free)
            </span>
            <select
              aria-label="OpenRouter free model preset"
              value={
                openRouterModels.some((m) => m.id === (modelDrafts.openrouter ?? entry.model))
                  ? modelDrafts.openrouter ?? entry.model
                  : ''
              }
              onChange={(e) => {
                if (e.target.value) {
                  setModelDrafts((prev) => ({ ...prev, openrouter: e.target.value }));
                }
              }}
              className="rounded-lg bg-surface-container border border-outline-variant px-3 py-1.5 font-mono text-[12px] text-on-surface focus:border-primary focus:outline-none cursor-pointer"
            >
              <option value="">Custom model ID…</option>
              {openRouterModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} {m.capabilities.supportsTools ? '• Tools' : ''}{' '}
                  {m.capabilities.supportsVision ? '• Vision' : ''}
                  {m.isAutoRouter ? ' • Variable Model' : ''}
                </option>
              ))}
            </select>
          </div>
        )}

        {renderCapabilityTags(entry)}

        {isOpenRouter && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-outline-variant/60">
            <span className="font-body text-[11px] text-on-surface-variant">
              Optional <code className="font-mono text-on-surface">:online</code> web routing (non-
              <code className="font-mono text-on-surface">:free</code> models only)
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(status?.openRouterOnlineEnabled)}
              disabled={busySlot === 'openrouter-online'}
              onClick={() => void handleToggleOpenRouterOnline(!status?.openRouterOnlineEnabled)}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                status?.openRouterOnlineEnabled ? 'bg-secondary' : 'bg-surface-container-highest'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full transition-transform ${
                  status?.openRouterOnlineEnabled
                    ? 'translate-x-4 bg-on-secondary'
                    : 'translate-x-0 bg-outline'
                }`}
              />
            </button>
          </div>
        )}

        {(entry.note || entry.lastError) && (
          <p
            className={`font-body text-[11px] leading-[16px] ${
              entry.lastError ? 'text-tertiary' : 'text-on-surface-variant'
            }`}
          >
            {entry.lastError || entry.note}
          </p>
        )}

        {fb && (
          <p
            className={`font-body text-[11px] leading-[16px] ${
              fb.tone === 'ok'
                ? 'text-secondary'
                : fb.tone === 'warn'
                  ? 'text-tertiary'
                  : 'text-error'
            }`}
          >
            {fb.text}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {entry.configured && (
            <button
              type="button"
              disabled={busySlot !== null}
              onClick={() => void handleClearSlot(slot)}
              className="px-3 py-1.5 rounded-lg border border-outline-variant font-label text-[11px] font-semibold text-on-surface-variant hover:text-error hover:border-error/50 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              {busySlot === `clear-${slot}` ? 'Clearing...' : 'Clear'}
            </button>
          )}
          <button
            type="button"
            disabled={!canTest || busySlot !== null}
            onClick={() => void handleTestSlot(entry)}
            className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            {busySlot === `test-${slot}` ? 'Testing...' : 'Test'}
          </button>
          <button
            type="button"
            disabled={!canSave || busySlot !== null}
            onClick={() => void handleSaveSlot(entry)}
            className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            {busySlot === `save-${slot}` ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="API Keys and Providers"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl bg-surface-container border border-outline-variant p-6 flex flex-col gap-5 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-outline-variant pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center text-primary shrink-0">
              <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                vpn_key
              </span>
            </div>
            <div>
              <h2 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
                API Keys, Routing &amp; Diagnostics
              </h2>
              <p className="font-body text-[12px] text-on-surface-variant">
                Multi-provider adapters, fallback routing, token accounting, and live health verification
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close API Keys and Providers"
            className="w-8 h-8 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        {/* Tab Toggle */}
        <div className="flex items-center gap-2 border-b border-outline-variant pb-3">
          <button
            type="button"
            onClick={() => setActiveTab('providers')}
            className={`px-3.5 py-1.5 rounded-lg font-label text-[12px] font-semibold border cursor-pointer transition-colors ${
              activeTab === 'providers'
                ? 'bg-primary text-on-primary border-primary'
                : 'bg-surface-container-low text-on-surface-variant border-outline-variant hover:text-on-surface'
            }`}
          >
            Providers &amp; Keys
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('diagnostics');
              void refreshDiagnostics();
            }}
            className={`px-3.5 py-1.5 rounded-lg font-label text-[12px] font-semibold border cursor-pointer transition-colors ${
              activeTab === 'diagnostics'
                ? 'bg-primary text-on-primary border-primary'
                : 'bg-surface-container-low text-on-surface-variant border-outline-variant hover:text-on-surface'
            }`}
          >
            Diagnostics &amp; Token Usage
          </button>
        </div>

        {activeTab === 'providers' ? (
          <>
            {/* Storage & Security Notice */}
            <div className="rounded-xl bg-surface-container-lowest border border-outline-variant px-4 py-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="material-symbols-outlined text-[18px] text-secondary shrink-0" aria-hidden="true">
                  lock
                </span>
                <p className="font-body text-[12px] text-on-surface-variant">
                  {isAccountVault
                    ? 'Stored in an AES-256-GCM account-scoped encrypted vault shared across your signed-in Web, Windows, and Android devices — never in localStorage, Firestore, or Git. Keys are only marked Verified after a real model response passes.'
                    : isLocalVault
                      ? 'Stored in an AES-256-GCM encrypted local file — never in localStorage, Firestore, or Git. Keys are only marked Verified after a real model response passes.'
                      : 'Stored in your isolated encrypted server session cookie — never shared or saved in localStorage. Keys are only marked Verified after a real model response passes.'}
                </p>
              </div>
              <span className="font-mono text-[10px] font-semibold text-secondary uppercase tracking-wider whitespace-nowrap shrink-0">
                {isAccountVault ? 'Account Vault' : isLocalVault ? 'Local Vault' : 'Isolated Session'}
              </span>
            </div>

            <CredentialSetupGuide
              title="Beginner guide: Where to get your AI & search API keys"
              summary="Get a free or paid key in under 2 minutes, paste it below, Save, and click Test."
              steps={[
                {
                  title: 'Google Gemini (recommended for text + live voice)',
                  detail: 'Sign in to Google AI Studio, click "Get API key" → "Create API key", copy the AIza… key, paste into the Gemini slot, click Save, then Test.',
                  linkUrl: 'https://aistudio.google.com/apikey',
                  linkLabel: 'Google AI Studio',
                },
                {
                  title: 'OpenRouter (best for free & multi-model fallback)',
                  detail: 'Create an account at OpenRouter, generate a key, paste it in OpenRouter, and turn on "Free-only mode" above if you only want :free models.',
                  linkUrl: 'https://openrouter.ai/keys',
                  linkLabel: 'OpenRouter Keys',
                },
                {
                  title: 'Groq, OpenAI, or Anthropic Claude (optional backups)',
                  detail: 'Create a key in your provider dashboard, paste it into the matching slot, and pick it as Secondary or Tertiary in the routing chain above.',
                  linkUrl: 'https://console.groq.com/keys',
                  linkLabel: 'Groq Console',
                },
                {
                  title: 'Web Search (Tavily or Serper — optional)',
                  detail: 'Add a Tavily or Serper key if you want live web lookups when using non-Gemini models.',
                  linkUrl: 'https://app.tavily.com/home',
                  linkLabel: 'Tavily Dashboard',
                },
                {
                  title: 'Local / Offline AI with Ollama (no key needed)',
                  detail: 'Run Ollama locally and keep the base URL as http://localhost:11434/v1. Only works when Jarvis runs on the same machine as Ollama.',
                },
              ]}
              securityNote="Always click Save before Test. Never share API keys in chat prompts — keys pasted into the slots below are encrypted server-side and masked automatically."
            />

            {/* Routing Chain (Primary / Secondary / Tertiary / Free-Only) */}
            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-on-surface-variant uppercase tracking-wider">
                  Intelligent Model Routing Chain
                </span>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(status?.freeOnlyMode)}
                    disabled={busySlot === 'routing'}
                    onChange={(e) => void handleUpdateRouting({ freeOnlyMode: e.target.checked })}
                    className="accent-primary"
                  />
                  <span className="font-mono text-[11px] text-on-surface">Free-only mode</span>
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] text-on-surface-variant uppercase">Primary</span>
                  <select
                    aria-label="Primary text provider"
                    value={status?.activeTextProvider ?? 'auto'}
                    disabled={busySlot === 'routing'}
                    onChange={(e) =>
                      void handleUpdateRouting({ primary: e.target.value as TextProviderId | 'auto' })
                    }
                    className="rounded-lg bg-surface-container border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:border-primary focus:outline-none cursor-pointer"
                  >
                    {TEXT_PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] text-on-surface-variant uppercase">Secondary Fallback</span>
                  <select
                    aria-label="Secondary fallback provider"
                    value={status?.secondaryTextProvider ?? 'none'}
                    disabled={busySlot === 'routing'}
                    onChange={(e) =>
                      void handleUpdateRouting({ secondary: e.target.value as TextProviderId | 'none' })
                    }
                    className="rounded-lg bg-surface-container border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:border-primary focus:outline-none cursor-pointer"
                  >
                    {FALLBACK_PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] text-on-surface-variant uppercase">Tertiary Fallback</span>
                  <select
                    aria-label="Tertiary fallback provider"
                    value={status?.tertiaryTextProvider ?? 'none'}
                    disabled={busySlot === 'routing'}
                    onChange={(e) =>
                      void handleUpdateRouting({ tertiary: e.target.value as TextProviderId | 'none' })
                    }
                    className="rounded-lg bg-surface-container border border-outline-variant px-2.5 py-1.5 font-body text-[12px] text-on-surface focus:border-primary focus:outline-none cursor-pointer"
                  >
                    {FALLBACK_PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-on-surface-variant">
                <span>
                  {status?.effectiveTextProvider
                    ? `Active: ${status.effectiveTextProvider} (${status.effectiveTextModel || 'default'})`
                    : 'No text provider connected yet'}
                </span>
                <span>
                  Live Voice: <strong className="text-on-surface">Gemini Locked</strong> ({status?.geminiStatus ?? 'missing'})
                </span>
              </div>
            </div>

            {/* Live Web Search Path Summary */}
            <div className="rounded-xl bg-surface-container-low border border-outline-variant px-4 py-3 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-mono text-[11px] text-on-surface-variant uppercase tracking-wider">
                  Live Web Search Fallback Chain
                </div>
                <div className="font-body text-[12px] text-on-surface mt-0.5">
                  {searchList.length > 0
                    ? searchList.map((p) => SEARCH_LABEL[p] || p).join(' → ')
                    : 'Offline — add a Gemini, Tavily, or Serper key for live weather, scores, and news.'}
                </div>
              </div>
              <span
                className={`font-mono text-[11px] font-semibold whitespace-nowrap shrink-0 ${
                  searchList.length > 0 ? 'text-secondary' : 'text-tertiary'
                }`}
              >
                {searchList.length > 0 ? `${searchList.length} active` : 'Needs key'}
              </span>
            </div>

            {globalNotice && (
              <div
                role="status"
                className={`rounded-xl border px-4 py-2.5 font-body text-[12px] ${
                  globalNotice.tone === 'ok'
                    ? 'bg-secondary-container/40 border-secondary/40 text-secondary'
                    : globalNotice.tone === 'warn'
                      ? 'bg-tertiary/10 border-tertiary/40 text-tertiary'
                      : 'bg-error-container/50 border-error/40 text-error'
                }`}
              >
                {globalNotice.text}
              </div>
            )}

            <div className="flex flex-col gap-3">
              <h3 className="font-title text-[14px] font-semibold text-on-surface">AI Providers</h3>
              {textProviders.map(renderSlotCard)}
            </div>

            <div className="flex flex-col gap-3">
              <div>
                <h3 className="font-title text-[14px] font-semibold text-on-surface">
                  Live Web Search Fallbacks
                </h3>
                <p className="font-body text-[11px] text-on-surface-variant mt-0.5">
                  Used automatically when Gemini Google Search is missing or rate-limited.
                </p>
              </div>
              {searchFallbacks.map(renderSlotCard)}
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-4">
            {/* Session Telemetry KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
                <div className="font-mono text-[10px] text-on-surface-variant uppercase">Session Requests</div>
                <div className="font-headline text-[18px] font-semibold text-on-surface tabular-nums">
                  {telemetry?.session.totalRequests ?? 0}
                </div>
                <div className="font-mono text-[10px] text-on-surface-variant">
                  Hist: {telemetry?.historical.totalRequests ?? 0}
                </div>
              </div>
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
                <div className="font-mono text-[10px] text-on-surface-variant uppercase">Input / Output Tok</div>
                <div className="font-headline text-[16px] font-semibold text-on-surface tabular-nums">
                  {telemetry?.session.inputTokens ?? 0} / {telemetry?.session.outputTokens ?? 0}
                </div>
                <div className="font-mono text-[10px] text-on-surface-variant">
                  Reas: {telemetry?.session.reasoningTokens ?? 0}
                </div>
              </div>
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
                <div className="font-mono text-[10px] text-on-surface-variant uppercase">Avg Latency / TTFT</div>
                <div className="font-headline text-[16px] font-semibold text-on-surface tabular-nums">
                  {telemetry?.session.avgLatencyMs ?? 0}ms
                </div>
                <div className="font-mono text-[10px] text-on-surface-variant">
                  TTFT: {telemetry?.session.lastTtftMs ?? '—'}{telemetry?.session.lastTtftMs ? 'ms' : ''}
                </div>
              </div>
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
                <div className="font-mono text-[10px] text-on-surface-variant uppercase">AI / Desktop Task</div>
                <div className="font-headline text-[18px] font-semibold text-secondary tabular-nums">
                  {telemetry?.session.avgAiCallsPerDesktopTask ?? 0}
                </div>
                <div className="font-mono text-[10px] text-on-surface-variant">
                  Saved ≈ {telemetry?.session.estimatedTokensSaved ?? 0} tok
                </div>
              </div>
            </div>

            {/* Reliability Counters */}
            <div className="rounded-xl bg-surface-container-low border border-outline-variant px-4 py-3 flex flex-wrap items-center justify-between gap-3 font-mono text-[11px]">
              <span>Actual: <strong>{telemetry?.session.actualUsageRequests ?? 0}</strong> • Est: <strong>{telemetry?.session.estimatedUsageRequests ?? 0}</strong></span>
              <span>Failures: <strong className="text-error">{telemetry?.session.failedRequests ?? 0}</strong></span>
              <span>Empty: <strong className="text-tertiary">{telemetry?.session.emptyResponses ?? 0}</strong></span>
              <span>429s: <strong className="text-tertiary">{telemetry?.session.rateLimitEvents ?? 0}</strong></span>
              <span>Switches: <strong className="text-primary">{telemetry?.session.providerSwitches ?? 0}</strong></span>
            </div>

            {/* Per-Provider Diagnostics Table */}
            <div className="rounded-xl border border-outline-variant overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-surface-container-low font-mono text-[10px] text-on-surface-variant uppercase">
                  <tr>
                    <th className="px-3 py-2 border-b border-outline-variant">Provider</th>
                    <th className="px-3 py-2 border-b border-outline-variant">Model</th>
                    <th className="px-3 py-2 border-b border-outline-variant">Status</th>
                    <th className="px-3 py-2 border-b border-outline-variant">Last Test</th>
                    <th className="px-3 py-2 border-b border-outline-variant">Avg ms</th>
                    <th className="px-3 py-2 border-b border-outline-variant">Err / 429 / Empty</th>
                  </tr>
                </thead>
                <tbody className="font-mono text-[11px]">
                  {textProviders.map((p) => {
                    const diag = telemetry?.providers.find((d) => d.provider === p.slot);
                    return (
                      <tr key={p.slot} className="border-b border-outline-variant/60 last:border-b-0">
                        <td className="px-3 py-2 text-on-surface font-semibold">{p.label}</td>
                        <td className="px-3 py-2 text-on-surface-variant truncate max-w-[160px]" title={p.model}>
                          {diag?.lastReturnedModel || p.model}
                        </td>
                        <td className="px-3 py-2">
                          <StatusBadge status={p.status} />
                        </td>
                        <td className="px-3 py-2 text-on-surface-variant whitespace-nowrap">
                          {formatTs(diag?.lastSuccessfulTest)}
                        </td>
                        <td className="px-3 py-2 text-on-surface tabular-nums">
                          {diag?.avgResponseMs ? `${diag.avgResponseMs}` : '—'}
                        </td>
                        <td className="px-3 py-2 text-on-surface-variant tabular-nums whitespace-nowrap">
                          {diag?.failedRequests ?? 0} / {diag?.rateLimitEvents ?? 0} / {diag?.emptyResponses ?? 0}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Recent Events Log */}
            <div className="rounded-xl bg-surface-container-lowest border border-outline-variant p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-on-surface-variant uppercase">
                  Recent AI Router Events
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busySlot !== null}
                    onClick={() => void refreshDiagnostics()}
                    className="font-mono text-[11px] text-primary hover:underline cursor-pointer"
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    disabled={busySlot !== null}
                    onClick={() => void handleResetSessionTelemetry()}
                    className="font-mono text-[11px] text-on-surface-variant hover:text-error cursor-pointer"
                  >
                    Reset Session
                  </button>
                </div>
              </div>
              {telemetry && telemetry.recentEvents.length > 0 ? (
                <div className="max-h-48 overflow-y-auto flex flex-col gap-1 font-mono text-[10px]">
                  {telemetry.recentEvents.map((ev, i) => (
                    <div
                      key={`${ev.ts}-${i}`}
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-outline-variant/40 pb-1 last:border-b-0"
                    >
                      <span
                        className={
                          ev.kind === 'ok'
                            ? 'text-secondary'
                            : ev.kind === 'switch' || ev.kind === 'retry'
                              ? 'text-primary'
                              : ev.kind === 'rate_limit' || ev.kind === 'empty'
                                ? 'text-tertiary'
                                : 'text-error'
                        }
                      >
                        [{ev.kind.toUpperCase()}] {ev.provider} ({ev.model}) — {ev.detail}
                      </span>
                      <span className="text-on-surface-variant shrink-0">
                        {ev.latencyMs ? `${ev.latencyMs}ms • ` : ''}
                        {formatTs(ev.ts)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="font-body text-[11px] text-on-surface-variant">
                  No AI requests recorded in this session yet.
                </p>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant">
          <span className="font-body text-[11px] text-on-surface-variant">
            Keys are masked after saving; raw credentials are never logged or sent to the browser.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-full bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-on-surface hover:border-primary cursor-pointer shrink-0"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
