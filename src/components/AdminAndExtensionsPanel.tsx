import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { getWebAuthHeaders } from '../lib/firebase';
import { SegmentedTabs, StatusBanner, SurfaceCard } from './ui/SectionPrimitives';
import { CredentialSetupGuide } from './ui/CredentialSetupGuide';

type AdminSubTab = 'credentials' | 'backend' | 'extensions';

interface MultiCredentialView {
  id: string;
  provider: string;
  label: string;
  maskedKey: string;
  model?: string;
  isDefault: boolean;
  disabled: boolean;
  status: string;
  lastError?: string | null;
  lastErrorKind?: string | null;
}

interface ExtensionView {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  lifecycleState: string;
  healthStatus: string;
  supportedPlatforms: string[];
  requiredPermissions: string[];
  previousVersions?: Array<{ version: string }>;
  lastError?: string | null;
}

interface BackupView {
  backupId: string;
  planId: string;
  filePath: string;
  isSensitiveOperation: boolean;
  appliedAtMs: number;
  rolledBackAtMs?: number;
}

interface AdminAndExtensionsPanelProps {
  isPlatformOwner: boolean;
}

const ADMIN_SUB_TABS: readonly { id: AdminSubTab; label: string }[] = [
  { id: 'credentials', label: 'Multi-Key Vault' },
  { id: 'extensions', label: 'Extensions' },
  { id: 'backend', label: 'Backend Admin' },
];

const PROVIDERS = ['gemini', 'openrouter', 'groq', 'openai', 'anthropic', 'tavily', 'serper'] as const;

export function AdminAndExtensionsPanel({ isPlatformOwner }: AdminAndExtensionsPanelProps) {
  const [subTab, setSubTab] = useState<AdminSubTab>('credentials');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Multi-key credentials
  const [credentials, setCredentials] = useState<MultiCredentialView[]>([]);
  const [newProvider, setNewProvider] = useState<string>('openai');
  const [newLabel, setNewLabel] = useState('');
  const [newApiKey, setNewApiKey] = useState('');

  // Backend admin
  const [modules, setModules] = useState<string[]>([]);
  const [recommendations, setRecommendations] = useState<string[]>([]);
  const [backups, setBackups] = useState<BackupView[]>([]);

  // Extensions
  const [extensions, setExtensions] = useState<ExtensionView[]>([]);
  const [extId, setExtId] = useState('');
  const [extName, setExtName] = useState('');
  const [extDesc, setExtDesc] = useState('');

  const loadData = useCallback(async (target: AdminSubTab) => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const headers = await getWebAuthHeaders();
      if (target === 'credentials') {
        const res = await fetch('/api/providers/credentials', { headers });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to load credentials.');
        setCredentials(Array.isArray(json.credentials) ? json.credentials : []);
      } else if (target === 'extensions') {
        const res = await fetch('/api/jarvis/extensions', { headers });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to load extensions.');
        setExtensions(Array.isArray(json.extensions) ? json.extensions : []);
      } else if (target === 'backend' && isPlatformOwner) {
        const res = await fetch('/api/jarvis/backend-admin/inspect', { headers });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to inspect backend.');
        setModules(Array.isArray(json.inspection?.modules) ? json.inspection.modules : []);
        setRecommendations(Array.isArray(json.diagnostics?.recommendations) ? json.diagnostics.recommendations : []);
        setBackups(Array.isArray(json.backups) ? json.backups : []);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setLoading(false);
    }
  }, [isPlatformOwner]);

  useEffect(() => {
    void loadData(subTab);
  }, [subTab, loadData]);

  const handleAddCredential = async () => {
    if (!newApiKey.trim()) {
      setErrorMsg('Enter an API key before saving.');
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/providers/credentials', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: newProvider,
          label: newLabel.trim() || `${newProvider} key`,
          apiKey: newApiKey.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not save credential.');
      setNewLabel('');
      setNewApiKey('');
      setStatusMsg('Encrypted credential saved. Only the masked fingerprint is ever displayed.');
      await loadData('credentials');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Save failed.');
    }
  };

  const handleCredAction = async (id: string, action: 'default' | 'test' | 'delete' | 'toggle', disabled?: boolean) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const url =
        action === 'delete'
          ? `/api/providers/credentials/${encodeURIComponent(id)}`
          : action === 'toggle'
            ? `/api/providers/credentials/${encodeURIComponent(id)}/disable`
            : `/api/providers/credentials/${encodeURIComponent(id)}/${action}`;
      const res = await fetch(url, {
        method: action === 'delete' ? 'DELETE' : 'POST',
        headers,
        body: action === 'toggle' ? JSON.stringify({ disabled: !disabled }) : undefined,
      });
      const json = await res.json();
      if (!res.ok && action !== 'test') throw new Error(json.error || 'Action failed.');
      setStatusMsg(json.message || `Credential ${action} completed.`);
      await loadData('credentials');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const handleCreateExtension = async () => {
    if (!extId.trim() || !extName.trim()) {
      setErrorMsg('Provide an extension ID and display name.');
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/jarvis/extensions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: extId.trim(),
          name: extName.trim(),
          description: extDesc.trim() || 'Custom Jarvis extension',
          category: 'data_processor',
          version: '1.0.0',
          supportedPlatforms: ['web'],
          requiredPermissions: [],
          dependencies: [],
          code: 'function run(input) { return { received: input, ok: true }; }',
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to propose extension.');
      setExtId('');
      setExtName('');
      setExtDesc('');
      setStatusMsg('Extension proposed in isolated registry. Test and approve before activation.');
      await loadData('extensions');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Extension creation failed.');
    }
  };

  const handleExtAction = async (id: string, action: 'test' | 'disable' | 'rollback' | 'remove') => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      let res: Response;
      if (action === 'test') {
        res = await fetch(`/api/jarvis/extensions/${encodeURIComponent(id)}/execute`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ input: { ping: true }, timeoutMs: 200 }),
        });
      } else if (action === 'disable') {
        res = await fetch(`/api/jarvis/extensions/${encodeURIComponent(id)}/transition`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ targetState: 'DISABLED', approvedByOwner: true }),
        });
      } else if (action === 'rollback') {
        res = await fetch(`/api/jarvis/extensions/${encodeURIComponent(id)}/rollback`, {
          method: 'POST',
          headers,
        });
      } else {
        res = await fetch(`/api/jarvis/extensions/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers,
        });
      }
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Extension action failed.');
      setStatusMsg(
        action === 'remove'
          ? 'Extension removed. Your workspace and message data were preserved.'
          : action === 'test'
            ? `Sandbox test passed (${json.elapsedMs ?? 0}ms, ${json.isolationMode}).`
            : `Extension ${action} completed.`
      );
      await loadData('extensions');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const handleRollbackBackup = async (backupId: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/jarvis/backend-admin/rollback', {
        method: 'POST',
        headers,
        body: JSON.stringify({ backupId, ownerApproved: true }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Rollback failed.');
      setStatusMsg(`Restored ${json.restoredFile} from backup.`);
      await loadData('backend');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Rollback failed.');
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs
          ariaLabel="System administration sections"
          options={ADMIN_SUB_TABS}
          activeId={subTab}
          onChange={setSubTab}
        />
        <button
          type="button"
          onClick={() => void loadData(subTab)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] cursor-pointer disabled:opacity-60"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {statusMsg && <StatusBanner tone="success" message={statusMsg} />}
      {errorMsg && <StatusBanner tone="error" message={errorMsg} />}

      {subTab === 'credentials' && (
        <SurfaceCard className="divide-y divide-outline-variant">
          <div className="p-5 flex flex-col gap-3">
            <div className="flex items-start gap-2.5">
              <KeyRound className="w-4 h-4 text-primary mt-1 shrink-0" aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Encrypted Multi-Key Vault
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Store multiple named keys per provider encrypted server-side. Quota and billing limits are strictly respected with no automatic quota-evasion rotation.
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <select
                value={newProvider}
                onChange={(e) => setNewProvider(e.target.value)}
                aria-label="Provider"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              >
                {PROVIDERS.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <input
                type="text"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="Label (e.g. Work Primary)"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
              <input
                type="password"
                value={newApiKey}
                onChange={(e) => setNewApiKey(e.target.value)}
                placeholder="Paste API key"
                autoComplete="new-password"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-mono text-[13px]"
              />
              <button
                type="button"
                onClick={() => void handleAddCredential()}
                className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold cursor-pointer"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                Save key
              </button>
            </div>
            <CredentialSetupGuide
              title="How to add & manage multiple API keys safely"
              summary="Add primary and backup keys per provider with automatic health testing."
              steps={[
                {
                  title: 'Choose your provider & copy a key',
                  detail: 'Generate a dedicated API key from Google AI Studio (Gemini), OpenRouter, Groq, OpenAI, Anthropic, Tavily, or Serper so you can revoke it independently.',
                  linkUrl: 'https://openrouter.ai/keys',
                  linkLabel: 'OpenRouter keys',
                },
                {
                  title: 'Label each key clearly',
                  detail: 'Use descriptive names such as "Work Primary" or "Backup Outage" so you know which project or billing account a key belongs to.',
                },
                {
                  title: 'Save, then click Test',
                  detail: 'After saving, only a masked fingerprint is stored visually. Click Test to confirm the provider accepts your key before setting it as Default.',
                },
              ]}
              securityNote="Keys are encrypted server-side per account. If a key hits a billing or quota limit, Jarvis stops instead of rotating keys to evade limits."
            />
          </div>

          <div className="p-5">
            {credentials.length === 0 ? (
              <p className="font-body text-[13px] text-on-surface-variant">
                No additional multi-key credentials stored yet.
              </p>
            ) : (
              <ul className="divide-y divide-outline-variant">
                {credentials.map((cred) => (
                  <li key={cred.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[13px]">
                        <span className="font-medium text-on-surface">{cred.label}</span>
                        <span className="font-mono text-[11px] text-on-surface-variant">{cred.provider}</span>
                        <span className="font-mono text-[11px] text-on-surface-variant">{cred.maskedKey}</span>
                        {cred.isDefault && (
                          <span className="font-label text-[11px] text-secondary">Default</span>
                        )}
                        {cred.disabled && (
                          <span className="font-label text-[11px] text-error">Disabled</span>
                        )}
                      </div>
                      {cred.lastError && (
                        <p className="mt-0.5 font-body text-[12px] text-error">{cred.lastError}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleCredAction(cred.id, 'test')}
                        className="px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                      >
                        Test
                      </button>
                      {!cred.isDefault && !cred.disabled && (
                        <button
                          type="button"
                          onClick={() => void handleCredAction(cred.id, 'default')}
                          className="px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                        >
                          Make default
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleCredAction(cred.id, 'toggle', cred.disabled)}
                        className="px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                      >
                        {cred.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCredAction(cred.id, 'delete')}
                        aria-label={`Delete ${cred.label}`}
                        className="p-1.5 h-8 w-8 rounded border border-error/40 text-error flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SurfaceCard>
      )}

      {subTab === 'extensions' && (
        <SurfaceCard className="divide-y divide-outline-variant">
          <div className="p-5 flex flex-col gap-3">
            <div className="flex items-start gap-2.5">
              <Layers className="w-4 h-4 text-primary mt-1 shrink-0" aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Extension Workshop
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Extensions run in a restricted JavaScript context without filesystem, process, network, or secret access. Removing an extension never deletes your workspace data.
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <input
                type="text"
                value={extId}
                onChange={(e) => setExtId(e.target.value)}
                placeholder="id (e.g. text_counter)"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-mono text-[13px]"
              />
              <input
                type="text"
                value={extName}
                onChange={(e) => setExtName(e.target.value)}
                placeholder="Display name"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
              <input
                type="text"
                value={extDesc}
                onChange={(e) => setExtDesc(e.target.value)}
                placeholder="Short description"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
              <button
                type="button"
                onClick={() => void handleCreateExtension()}
                className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold cursor-pointer"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                Propose
              </button>
            </div>
            <CredentialSetupGuide
              title="How to test and manage sandboxed extensions"
              summary="Extensions are isolated with zero access to files, secrets, or external networks."
              steps={[
                {
                  title: 'Propose with a unique lowercase ID',
                  detail: 'Pick a short ID like text_counter, add a clear name and description, and click Propose to register the extension in DRAFT state.',
                },
                {
                  title: 'Run the sandbox test',
                  detail: 'Click Test to execute the extension inside a time-limited JavaScript sandbox and confirm it returns valid output with no runtime errors.',
                },
                {
                  title: 'Disable, roll back, or remove safely',
                  detail: 'If an updated version misbehaves, use Rollback to restore the previous working version. Removing an extension never deletes your workspace data.',
                },
              ]}
              securityNote="Extensions cannot read API keys, environment variables, files, or network endpoints."
            />
          </div>

          <div className="p-5">
            {extensions.length === 0 ? (
              <p className="font-body text-[13px] text-on-surface-variant">
                No extensions registered for your account yet.
              </p>
            ) : (
              <ul className="divide-y divide-outline-variant">
                {extensions.map((ext) => (
                  <li key={ext.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[13px]">
                        <span className="font-medium text-on-surface">{ext.name}</span>
                        <span className="font-mono text-[11px] text-on-surface-variant">v{ext.version}</span>
                        <span className="font-label text-[11px] text-primary">{ext.lifecycleState}</span>
                        <span className="font-mono text-[11px] text-on-surface-variant">
                          {ext.supportedPlatforms.join(', ')}
                        </span>
                      </div>
                      <p className="mt-0.5 font-body text-[12px] text-on-surface-variant">{ext.description}</p>
                      {ext.lastError && <p className="mt-0.5 font-body text-[12px] text-error">{ext.lastError}</p>}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleExtAction(ext.id, 'test')}
                        className="inline-flex items-center gap-1 px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                      >
                        <Play className="w-3 h-3" aria-hidden="true" />
                        Test
                      </button>
                      {(ext.previousVersions?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleExtAction(ext.id, 'rollback')}
                          className="inline-flex items-center gap-1 px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" aria-hidden="true" />
                          Rollback
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleExtAction(ext.id, 'disable')}
                        className="px-2.5 h-8 rounded border border-outline-variant text-on-surface text-[12px] font-label cursor-pointer"
                      >
                        Disable
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleExtAction(ext.id, 'remove')}
                        aria-label={`Remove ${ext.name}`}
                        className="p-1.5 h-8 w-8 rounded border border-error/40 text-error flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SurfaceCard>
      )}

      {subTab === 'backend' && (
        <SurfaceCard className="p-5 flex flex-col gap-4">
          {!isPlatformOwner ? (
            <div className="flex items-start gap-2.5 text-on-surface-variant">
              <ShieldAlert className="w-5 h-5 text-secondary mt-0.5 shrink-0" aria-hidden="true" />
              <p className="font-body text-[13px]">
                Backend administration, isolated diff staging, and rollback history require platform-owner permissions.
              </p>
            </div>
          ) : (
            <>
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Backend Inspection &amp; Rollback History
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  {modules.length} server modules detected. Sensitive credential, environment, and database files are strictly blocked from inspection.
                </p>
              </div>
              {recommendations.length > 0 && (
                <ul className="space-y-1.5">
                  {recommendations.map((rec) => (
                    <li key={rec} className="flex items-start gap-2 text-[13px] text-on-surface-variant">
                      <CheckCircle2 className="w-4 h-4 text-secondary mt-0.5 shrink-0" aria-hidden="true" />
                      <span>{rec}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="border-t border-outline-variant pt-4">
                <h4 className="font-label text-[12px] font-medium text-on-surface-variant mb-2">
                  Applied Change Backups
                </h4>
                {backups.length === 0 ? (
                  <p className="font-body text-[13px] text-on-surface-variant">No backend edits applied yet.</p>
                ) : (
                  <ul className="divide-y divide-outline-variant">
                    {backups.map((b) => (
                      <li key={b.backupId} className="py-2.5 flex items-center justify-between gap-3 text-[13px]">
                        <div className="min-w-0">
                          <span className="font-mono text-on-surface">{b.filePath}</span>
                          {b.rolledBackAtMs && (
                            <span className="ml-2 font-label text-[11px] text-secondary">Rolled back</span>
                          )}
                        </div>
                        {!b.rolledBackAtMs && (
                          <button
                            type="button"
                            onClick={() => void handleRollbackBackup(b.backupId)}
                            className="px-2.5 h-8 rounded border border-outline-variant text-on-surface font-label text-[12px] cursor-pointer"
                          >
                            Rollback
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </SurfaceCard>
      )}
    </div>
  );
}
