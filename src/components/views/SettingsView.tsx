import { useState } from 'react';
import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  KeyRound,
  Link2,
  LogOut,
  MonitorCog,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  LocationPrefs,
  PublicProvidersStatus,
  VoiceGestureConfig,
} from '../../types/jarvis';
import { VoiceGestureCard } from '../VoiceGestureCard';
import { AdminAndExtensionsPanel } from '../AdminAndExtensionsPanel';
import { PageHeader, SegmentedTabs, SurfaceCard } from '../ui/SectionPrimitives';
import { CredentialSetupGuide } from '../ui/CredentialSetupGuide';

type SettingsTab = 'account' | 'providers' | 'connection' | 'preferences' | 'admin';

export interface AccountCleanupStepView {
  step: string;
  status: 'completed' | 'skipped' | 'failed';
  detail?: string;
}

export interface AccountDeleteOutcome {
  ok: boolean;
  error?: string;
  steps?: AccountCleanupStepView[];
}

export interface AccountLifecycleInfo {
  isPlatformOwner: boolean;
  emailVerified: boolean;
  providerIds: string[];
  auditRetentionDays: number;
  reauthMaxAgeSec: number;
}

const SETTINGS_TABS: readonly { id: SettingsTab; label: string }[] = [
  { id: 'account', label: 'Account' },
  { id: 'providers', label: 'AI Providers' },
  { id: 'connection', label: 'Connection & Setup' },
  { id: 'preferences', label: 'Preferences' },
  { id: 'admin', label: 'Keys, Extensions & Admin' },
];

const CLEANUP_STEP_LABELS: Record<string, string> = {
  supervisor_tasks: 'Active background tasks',
  control_plane_devices_tasks_audit: 'Registered devices, cloud tasks & audit anonymization',
  social_oauth_credentials: 'Social OAuth credentials & tokens',
  fcm_push_registrations: 'Push notification registrations',
  byok_account_vault: 'Personal API key vault',
  publishing_data: 'Publishing drafts & jobs',
  hands_skills_history: 'Desktop Hands skills & execution history',
  admin_approvals_audit: 'Admin approvals & audit anonymization',
  browser_cdp_session: 'Browser automation sessions',
  perception_state: 'Perception listeners & events',
  ai_owner_telemetry: 'Personal AI telemetry counters',
  studio_temp_jobs: 'Temporary Studio jobs',
  auth_token_cache: 'Cached server auth sessions',
  firestore_storage: 'Cloud workspace documents & uploaded media',
  firebase_auth: 'Firebase Authentication account',
};

function formatProviderLabel(providerId: string): string {
  if (providerId === 'google.com') return 'Google';
  if (providerId === 'password') return 'Email & Password';
  return providerId;
}

interface SettingsViewProps {
  userName: string;
  userEmail: string;
  isLocalDev: boolean;
  workspaceConnected: boolean;
  accountLifecycle?: AccountLifecycleInfo | null;
  onLinkGoogleAccount?: () => Promise<string | null>;
  onSendPasswordReset?: () => Promise<string | null>;
  onDeleteAccount?: (params: {
    reauthMethod: 'google' | 'password';
    password?: string;
    confirmPhrase: string;
  }) => Promise<AccountDeleteOutcome>;
  focusShield: boolean;
  onToggleFocusShield: () => void;
  providersStatus: PublicProvidersStatus | null;
  aiConfigured: boolean;
  aiProvider: string | null;
  locationPrefs: LocationPrefs;
  memoryCount: number;
  memoryLearningPaused: boolean;
  voiceConfig: VoiceGestureConfig;
  testingVoice: boolean;
  geminiLiveReady: boolean;
  onVoiceConfigChange: (next: VoiceGestureConfig) => void;
  onTestVoice: () => void;
  onOpenApiKeysModal: () => void;
  onOpenSetupModal: () => void;
  onOpenFirstRunWizard: () => void;
  onOpenMemory: () => void;
  onOpenDesktopHandsSetup: () => void;
  onReconnectWorkspace: () => void;
  onSignOut: () => void;
}

export function SettingsView({
  userName,
  userEmail,
  isLocalDev,
  workspaceConnected,
  accountLifecycle = null,
  onLinkGoogleAccount,
  onSendPasswordReset,
  onDeleteAccount,
  focusShield,
  onToggleFocusShield,
  providersStatus,
  aiConfigured,
  aiProvider,
  locationPrefs,
  memoryCount,
  memoryLearningPaused,
  voiceConfig,
  testingVoice,
  geminiLiveReady,
  onVoiceConfigChange,
  onTestVoice,
  onOpenApiKeysModal,
  onOpenSetupModal,
  onOpenFirstRunWizard,
  onOpenMemory,
  onOpenDesktopHandsSetup,
  onReconnectWorkspace,
  onSignOut,
}: SettingsViewProps) {
  const [tab, setTab] = useState<SettingsTab>('account');
  const [accountActionMessage, setAccountActionMessage] = useState<string | null>(null);
  const [accountActionError, setAccountActionError] = useState<string | null>(null);
  const [linkingGoogle, setLinkingGoogle] = useState(false);
  const [sendingReset, setSendingReset] = useState(false);

  // Delete account flow state
  const [deleteStep, setDeleteStep] = useState<'idle' | 'warning' | 'confirm'>('idle');
  const [reauthMethod, setReauthMethod] = useState<'google' | 'password'>('google');
  const [deletePassword, setDeletePassword] = useState('');
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteSteps, setDeleteSteps] = useState<AccountCleanupStepView[]>([]);

  const providerIds = accountLifecycle?.providerIds ?? [];
  const hasPasswordProvider = providerIds.includes('password');
  const hasGoogleProvider = providerIds.includes('google.com');
  const isPlatformOwner = Boolean(accountLifecycle?.isPlatformOwner);
  const auditRetentionDays = accountLifecycle?.auditRetentionDays ?? 90;

  const openDeleteFlow = () => {
    setDeleteError(null);
    setDeleteSteps([]);
    setConfirmPhrase('');
    setDeletePassword('');
    setReauthMethod(hasPasswordProvider ? 'password' : 'google');
    setDeleteStep('warning');
  };

  const handleLinkGoogle = async () => {
    if (!onLinkGoogleAccount || linkingGoogle) return;
    setLinkingGoogle(true);
    setAccountActionError(null);
    setAccountActionMessage(null);
    try {
      const msg = await onLinkGoogleAccount();
      if (msg) setAccountActionMessage(msg);
    } catch (err: unknown) {
      setAccountActionError(err instanceof Error ? err.message : 'Unable to link Google account.');
    } finally {
      setLinkingGoogle(false);
    }
  };

  const handlePasswordReset = async () => {
    if (!onSendPasswordReset || sendingReset) return;
    setSendingReset(true);
    setAccountActionError(null);
    setAccountActionMessage(null);
    try {
      const msg = await onSendPasswordReset();
      if (msg) setAccountActionMessage(msg);
    } catch (err: unknown) {
      setAccountActionError(err instanceof Error ? err.message : 'Unable to send password reset email.');
    } finally {
      setSendingReset(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!onDeleteAccount || deletingAccount) return;
    setDeleteError(null);
    if (confirmPhrase.trim() !== 'DELETE') {
      setDeleteError('Type DELETE in uppercase to confirm permanent account deletion.');
      return;
    }
    if (reauthMethod === 'password' && !deletePassword) {
      setDeleteError('Enter your current password to reauthenticate.');
      return;
    }
    setDeletingAccount(true);
    try {
      const outcome = await onDeleteAccount({
        reauthMethod,
        password: reauthMethod === 'password' ? deletePassword : undefined,
        confirmPhrase: confirmPhrase.trim(),
      });
      if (outcome.steps) setDeleteSteps(outcome.steps);
      if (!outcome.ok) {
        setDeleteError(
          outcome.error ||
            'Some cleanup steps failed. Your account was preserved so you can retry safely.'
        );
      }
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : 'Account deletion failed. You can retry safely.');
    } finally {
      setDeletingAccount(false);
    }
  };

  return (
    <div className="flex flex-col gap-6 max-w-[1040px] w-full mx-auto">
      <PageHeader
        title="Settings"
        description="Manage your account, AI provider routing and encrypted keys, system setup, and assistant preferences."
      />

      <SegmentedTabs
        ariaLabel="Settings categories"
        options={SETTINGS_TABS}
        activeId={tab}
        onChange={setTab}
      />

      {tab === 'account' && (
        <div className="flex flex-col gap-6">
          <SurfaceCard className="divide-y divide-outline-variant">
            <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="min-w-0">
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Signed-in account
                </h3>
                <p className="mt-1 font-body text-[14px] text-on-surface truncate">
                  {userName}
                </p>
                <p className="font-mono text-[12px] text-on-surface-variant truncate">
                  {userEmail || (isLocalDev ? 'Local development session' : 'No email')}
                </p>
                {!isLocalDev && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] font-label">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                        accountLifecycle?.emailVerified
                          ? 'bg-secondary/10 border-secondary/40 text-secondary'
                          : 'bg-error-container/40 border-error/40 text-error'
                      }`}
                    >
                      {accountLifecycle?.emailVerified ? 'Email verified' : 'Email unverified'}
                    </span>
                    {providerIds.map((pid) => (
                      <span
                        key={pid}
                        className="inline-flex items-center px-2 py-0.5 rounded border border-outline-variant bg-surface-container-low text-on-surface-variant"
                      >
                        {formatProviderLabel(pid)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg border border-error/40 text-error hover:bg-error-container/30 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
              >
                <LogOut className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                Sign out
              </button>
            </div>

            {!isLocalDev && (accountActionMessage || accountActionError) && (
              <div className="px-5 py-3">
                {accountActionMessage && (
                  <p className="font-body text-[13px] text-secondary">{accountActionMessage}</p>
                )}
                {accountActionError && (
                  <p className="font-body text-[13px] text-error">{accountActionError}</p>
                )}
              </div>
            )}

            {!isLocalDev && hasPasswordProvider && !hasGoogleProvider && onLinkGoogleAccount && (
              <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                  <Link2 className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  <div>
                    <h3 className="font-title text-[15px] font-semibold text-on-surface">
                      Link Google account
                    </h3>
                    <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                      Sign in with either your password or Google on the same workspace. Calendar &amp; Gmail permissions stay optional.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={linkingGoogle}
                  onClick={() => void handleLinkGoogle()}
                  className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-60"
                >
                  {linkingGoogle ? 'Linking...' : 'Link Google account'}
                </button>
              </div>
            )}

            {!isLocalDev && hasPasswordProvider && onSendPasswordReset && (
              <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="font-title text-[15px] font-semibold text-on-surface">
                    Password recovery
                  </h3>
                  <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                    Send a password reset link to {userEmail || 'your email address'}.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={sendingReset}
                  onClick={() => void handlePasswordReset()}
                  className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-60"
                >
                  {sendingReset ? 'Sending...' : 'Send reset email'}
                </button>
              </div>
            )}

            <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Google Workspace sync
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  {workspaceConnected
                    ? 'Calendar and Gmail scopes are currently active for this session.'
                    : 'Reconnect Google to refresh Calendar and Gmail access.'}
                </p>
              </div>
              <button
                type="button"
                onClick={onReconnectWorkspace}
                className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
              >
                {workspaceConnected ? 'Refresh connection' : 'Connect Google'}
              </button>
            </div>

            <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <Brain className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <div>
                  <h3 className="font-title text-[15px] font-semibold text-on-surface">
                    Long-term memory
                  </h3>
                  <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                    {memoryCount} saved memor{memoryCount === 1 ? 'y' : 'ies'} · Learning{' '}
                    {memoryLearningPaused ? 'paused' : 'active'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onOpenMemory}
                className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
              >
                Manage memory
              </button>
            </div>
          </SurfaceCard>

          {!isLocalDev && onDeleteAccount && (
            <SurfaceCard className="border-error/40">
              <div className="p-5 flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                  <div className="flex items-start gap-3">
                    {isPlatformOwner ? (
                      <ShieldAlert className="w-5 h-5 text-secondary mt-0.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <Trash2 className="w-5 h-5 text-error mt-0.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <div>
                      <h3 className="font-title text-[15px] font-semibold text-on-surface">
                        Danger Zone — Delete account
                      </h3>
                      {isPlatformOwner ? (
                        <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                          This account is configured as a platform owner and cannot be self-deleted through standard account deletion.
                        </p>
                      ) : (
                        <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                          Permanently delete your account, workspace data, tasks, memories, uploaded media, personal API keys, registered devices, and connected social tokens. Minimal security audit records are anonymized and retained for {auditRetentionDays} days.
                        </p>
                      )}
                    </div>
                  </div>
                  {!isPlatformOwner && deleteStep === 'idle' && (
                    <button
                      type="button"
                      onClick={openDeleteFlow}
                      className="px-3.5 h-9 rounded-lg border border-error/50 text-error hover:bg-error-container/30 font-label text-[13px] font-semibold cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      Delete account
                    </button>
                  )}
                </div>

                {!isPlatformOwner && deleteStep === 'warning' && (
                  <div className="rounded-lg bg-error-container/25 border border-error/40 p-4 flex flex-col gap-3">
                    <div className="flex items-start gap-2.5 text-on-surface">
                      <AlertTriangle className="w-4 h-4 text-error mt-0.5 shrink-0" aria-hidden="true" />
                      <div className="font-body text-[13px] leading-[19px]">
                        <p className="font-semibold text-error">This action cannot be undone.</p>
                        <ul className="mt-1.5 list-disc pl-4 space-y-1 text-on-surface-variant">
                          <li>All workspace tasks, messages, memories, workflows, websites, and uploaded media are deleted.</li>
                          <li>Your personal API key vault, registered devices, push tokens, and social OAuth credentials are revoked and purged.</li>
                          <li>Security audit logs are redacted (anonymous identifier only) and retained for {auditRetentionDays} days.</li>
                          <li>Your Firebase Authentication account is deleted only after server and cloud cleanup succeed.</li>
                        </ul>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 justify-end">
                      <button
                        type="button"
                        onClick={() => setDeleteStep('idle')}
                        className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] font-medium cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteStep('confirm')}
                        className="px-3.5 h-9 rounded-lg bg-error text-on-error font-label text-[13px] font-semibold cursor-pointer"
                      >
                        Continue to confirm
                      </button>
                    </div>
                  </div>
                )}

                {!isPlatformOwner && deleteStep === 'confirm' && (
                  <div className="rounded-lg bg-surface-container-low border border-error/40 p-4 flex flex-col gap-3">
                    {hasPasswordProvider && hasGoogleProvider && (
                      <div className="flex items-center gap-2">
                        <span className="font-label text-[12px] text-on-surface-variant">Reauthenticate with:</span>
                        <button
                          type="button"
                          onClick={() => setReauthMethod('password')}
                          className={`px-2.5 h-7 rounded font-label text-[12px] border cursor-pointer ${
                            reauthMethod === 'password'
                              ? 'bg-surface-container-high border-primary text-on-surface'
                              : 'border-outline-variant text-on-surface-variant'
                          }`}
                        >
                          Password
                        </button>
                        <button
                          type="button"
                          onClick={() => setReauthMethod('google')}
                          className={`px-2.5 h-7 rounded font-label text-[12px] border cursor-pointer ${
                            reauthMethod === 'google'
                              ? 'bg-surface-container-high border-primary text-on-surface'
                              : 'border-outline-variant text-on-surface-variant'
                          }`}
                        >
                          Google popup
                        </button>
                      </div>
                    )}

                    {reauthMethod === 'password' && hasPasswordProvider ? (
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-[12px] text-on-surface-variant">
                          Current password (required to reauthenticate)
                        </span>
                        <input
                          type="password"
                          value={deletePassword}
                          onChange={(e) => setDeletePassword(e.target.value)}
                          autoComplete="current-password"
                          placeholder="Enter your password"
                          className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-body text-[13px] focus:outline-none focus:border-error"
                        />
                      </label>
                    ) : (
                      <p className="font-body text-[12px] text-on-surface-variant">
                        Clicking the delete button will open a Google popup to verify your identity before deleting your data.
                      </p>
                    )}

                    <label className="flex flex-col gap-1">
                      <span className="font-label text-[12px] text-on-surface-variant">
                        Type <span className="font-mono font-semibold text-on-surface">DELETE</span> to confirm
                      </span>
                      <input
                        type="text"
                        value={confirmPhrase}
                        onChange={(e) => setConfirmPhrase(e.target.value)}
                        placeholder="DELETE"
                        className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-mono text-[13px] focus:outline-none focus:border-error"
                      />
                    </label>

                    {deleteError && (
                      <div role="alert" className="rounded-lg bg-error-container/50 border border-error/40 px-3 py-2 font-body text-[12px] text-on-error-container">
                        {deleteError}
                      </div>
                    )}

                    {deleteSteps.length > 0 && (
                      <ul className="rounded-lg bg-surface-container-lowest border border-outline-variant divide-y divide-outline-variant text-[12px]">
                        {deleteSteps.map((st) => (
                          <li key={st.step} className="px-3 py-2 flex items-center justify-between gap-2">
                            <span className="font-body text-on-surface">
                              {CLEANUP_STEP_LABELS[st.step] || st.step}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 font-label font-medium shrink-0 ${
                                st.status === 'completed'
                                  ? 'text-secondary'
                                  : st.status === 'skipped'
                                    ? 'text-on-surface-variant'
                                    : 'text-error'
                              }`}
                            >
                              {st.status === 'completed' && <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />}
                              {st.status === 'failed' && <XCircle className="w-3.5 h-3.5" aria-hidden="true" />}
                              {st.status === 'skipped'
                                ? st.detail || 'Skipped'
                                : st.status === 'failed'
                                  ? st.detail || 'Failed'
                                  : 'Done'}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="flex items-center gap-2 justify-end">
                      <button
                        type="button"
                        disabled={deletingAccount}
                        onClick={() => {
                          setDeleteStep('idle');
                          setDeleteError(null);
                          setDeletePassword('');
                          setConfirmPhrase('');
                        }}
                        className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] font-medium cursor-pointer disabled:opacity-60"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={deletingAccount || confirmPhrase.trim() !== 'DELETE'}
                        onClick={() => void handleConfirmDelete()}
                        className="px-3.5 h-9 rounded-lg bg-error text-on-error font-label text-[13px] font-semibold cursor-pointer disabled:opacity-50"
                      >
                        {deletingAccount
                          ? 'Deleting account...'
                          : deleteError
                            ? 'Retry account deletion'
                            : 'Permanently delete account'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </SurfaceCard>
          )}
        </div>
      )}

      {tab === 'providers' && (
        <SurfaceCard className="divide-y divide-outline-variant">
          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <KeyRound className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  AI providers &amp; API keys
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Active provider: {aiConfigured ? (providersStatus?.effectiveTextProvider ?? aiProvider ?? 'Configured') : 'Not configured'}
                  {providersStatus?.effectiveTextModel ? ` (${providersStatus.effectiveTextModel})` : ''}
                </p>
                {providersStatus && (
                  <p className="mt-0.5 font-mono text-[11px] text-on-surface-variant">
                    Vault mode: {providersStatus.vaultMode} · Web search:{' '}
                    {providersStatus.webSearchConfigured
                      ? providersStatus.webSearchProvider || 'configured'
                      : 'not configured'}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenApiKeysModal}
              className="px-3.5 h-9 rounded-lg bg-primary text-on-primary hover:bg-primary/90 font-label text-[13px] font-semibold cursor-pointer shrink-0 whitespace-nowrap"
            >
              Manage keys &amp; routing
            </button>
          </div>

          {providersStatus?.providers && providersStatus.providers.length > 0 && (
            <div className="p-5">
              <h4 className="font-label text-[12px] font-medium text-on-surface-variant mb-3">
                Provider slots
              </h4>
              <ul className="divide-y divide-outline-variant">
                {providersStatus.providers.map((slot) => (
                  <li key={slot.slot} className="py-2.5 flex items-center justify-between gap-3 text-[13px]">
                    <div className="min-w-0">
                      <span className="font-medium text-on-surface">{slot.label}</span>
                      {slot.model && (
                        <span className="ml-2 font-mono text-[11px] text-on-surface-variant">
                          {slot.model}
                        </span>
                      )}
                    </div>
                    <span
                      className={`font-label text-[12px] font-medium shrink-0 ${
                        slot.configured ? 'text-secondary' : 'text-on-surface-variant'
                      }`}
                    >
                      {slot.configured ? (slot.maskedKey ? `Key ${slot.maskedKey}` : 'Configured') : 'Not set'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SurfaceCard>
      )}

      {tab === 'connection' && (
        <SurfaceCard className="divide-y divide-outline-variant">
          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <SlidersHorizontal className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  System &amp; location setup
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Default location: {locationPrefs.defaultCity || 'Not set'} · Timezone:{' '}
                  {locationPrefs.defaultTimezone}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenSetupModal}
              className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
            >
              Open system setup
            </button>
          </div>

          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <MonitorCog className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Desktop Hands bridge
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Configure the local bridge and pairing token used for Windows computer control.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenDesktopHandsSetup}
              className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
            >
              Configure bridge
            </button>
          </div>

          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <Sparkles className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Onboarding wizard
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Re-run the initial setup walkthrough for your account and desktop companion.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenFirstRunWizard}
              className="px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
            >
              Run wizard
            </button>
          </div>

          <div className="p-5">
            <CredentialSetupGuide
              title="Quick guide: Pairing Windows Desktop Hands & Android Hands"
              summary="Connect your devices securely using one-time tokens and explicit system consent."
              steps={[
                {
                  title: 'Add your AI key first',
                  detail: 'Open AI Providers → Manage keys & routing and add at least one verified key (Gemini is recommended for both text and live voice).',
                },
                {
                  title: 'Pair Windows Desktop Hands (optional)',
                  detail: 'Click Configure bridge above to run the local bridge on Windows, copy the pairing token once, and keep the bridge bound to 127.0.0.1.',
                },
                {
                  title: 'Pair Android Hands (optional)',
                  detail: 'Sign in with the same account on the Android app, approve device registration, and manually enable JarvisAccessibilityService only when you want phone UI actions.',
                },
                {
                  title: 'Browser automation via Chrome CDP (optional)',
                  detail: 'Start Chrome with remote debugging bound strictly to loopback before authorizing a session inside Automation → Browser CDP.',
                  copyText: '--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1',
                  copyLabel: 'Copy loopback Chrome flags',
                },
              ]}
              securityNote="Device credentials can be rotated or revoked immediately from the Devices page. Screen capture on Android always requires explicit one-time system consent."
            />
          </div>
        </SurfaceCard>
      )}

      {tab === 'preferences' && (
        <div className="flex flex-col gap-6">
          <SurfaceCard className="p-5 flex items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <Shield className="w-4 h-4 text-primary mt-1 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Focus Shield
                </h3>
                <p className="mt-1 font-body text-[13px] text-on-surface-variant">
                  Keep interruptions minimized during deep work sessions.
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={focusShield}
              onClick={onToggleFocusShield}
              className={`px-3.5 h-9 rounded-lg border font-label text-[13px] font-medium transition-colors cursor-pointer shrink-0 whitespace-nowrap ${
                focusShield
                  ? 'bg-secondary/15 border-secondary/45 text-secondary'
                  : 'bg-surface-container border-outline-variant text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {focusShield ? 'Enabled' : 'Disabled'}
            </button>
          </SurfaceCard>

          <VoiceGestureCard
            config={voiceConfig}
            onChange={onVoiceConfigChange}
            onTestVoice={onTestVoice}
            testingVoice={testingVoice}
            geminiLiveReady={geminiLiveReady}
            onOpenApiKeysModal={onOpenApiKeysModal}
          />
        </div>
      )}

      {tab === 'admin' && (
        <AdminAndExtensionsPanel isPlatformOwner={isPlatformOwner} />
      )}
    </div>
  );
}
