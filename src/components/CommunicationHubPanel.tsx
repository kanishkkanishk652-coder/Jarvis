import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Inbox,
  Mail,
  MessageCircle,
  RefreshCw,
  Reply,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { getWebAuthHeaders } from '../lib/firebase';
import { EmptyState, PageHeader, SegmentedTabs, StatusBanner, SurfaceCard } from './ui/SectionPrimitives';
import { CredentialSetupGuide, type GuideStep } from './ui/CredentialSetupGuide';

type CommTab = 'inbox' | 'important' | 'approvals' | 'sent' | 'accounts' | 'preferences';

interface CommMessageView {
  id: string;
  provider: 'gmail' | 'telegram' | 'whatsapp';
  sender: string;
  subject?: string;
  text: string;
  unread: boolean;
  importance: string;
  importanceReason?: string;
  extractedDeadline?: string;
  promptInjectionDetected: boolean;
  timestampMs: number;
  containsSensitiveData?: boolean;
  sensitiveCategories?: string[];
  protectedAttachments?: string[];
  safeSummaryForUser?: string;
  attachments?: Array<{ id: string; fileName: string; mimeType: string; sizeBytes: number }>;
}

interface CommApprovalView {
  approvalId: string;
  provider: 'gmail' | 'telegram' | 'whatsapp';
  accountId: string;
  recipient: string;
  subject?: string;
  body: string;
  status: string;
  lastError?: string;
  sentAtMs?: number;
  createdAtMs: number;
}

interface CommAccountView {
  accountId: string;
  provider: 'gmail' | 'telegram' | 'whatsapp';
  displayName: string;
  handleOrEmail: string;
  status: string;
  limitationNotice: string;
  whatsappMode?: 'business_api' | 'personal_companion';
}

interface CommRulesView {
  trustedContacts: string[];
  urgentKeywords: string[];
  retentionDays: number;
  quietHoursEnabled: boolean;
}

interface CommunicationHubPanelProps {
  googleAccessToken?: string | null;
}

export function CommunicationHubPanel({ googleAccessToken }: CommunicationHubPanelProps) {
  const [tab, setTab] = useState<CommTab>('inbox');
  const [providerFilter, setProviderFilter] = useState<'all' | 'gmail' | 'telegram' | 'whatsapp'>('all');
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [messages, setMessages] = useState<CommMessageView[]>([]);
  const [approvals, setApprovals] = useState<CommApprovalView[]>([]);
  const [sentHistory, setSentHistory] = useState<CommApprovalView[]>([]);
  const [accounts, setAccounts] = useState<CommAccountView[]>([]);
  const [limitations, setLimitations] = useState<Record<string, string>>({});
  const [rules, setRules] = useState<CommRulesView>({
    trustedContacts: [],
    urgentKeywords: ['urgent', 'asap'],
    retentionDays: 90,
    quietHoursEnabled: false,
  });

  // Draft edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');

  // Connect account form
  const [connProvider, setConnProvider] = useState<'gmail' | 'telegram' | 'whatsapp' | 'whatsapp_personal'>('gmail');
  const [connHandle, setConnHandle] = useState('');
  const [connLabel, setConnLabel] = useState('');
  const [connWaPhoneId, setConnWaPhoneId] = useState('');
  const [safeWaLinks, setSafeWaLinks] = useState<Record<string, string>>({});

  // Live provider sync & status
  const [providerStatus, setProviderStatus] = useState({
    telegramConfigured: false,
    whatsappConfigured: false,
    whatsappWebhookConfigured: false,
  });
  const [syncingProvider, setSyncingProvider] = useState<'gmail' | 'telegram' | null>(null);

  // Instruction-guided reply drafting
  const [replyingKey, setReplyingKey] = useState<string | null>(null);
  const [replyInstruction, setReplyInstruction] = useState('');
  const [draftingReply, setDraftingReply] = useState(false);

  const [trustedDraft, setTrustedDraft] = useState('');
  const [retentionDraft, setRetentionDraft] = useState(90);

  const loadInbox = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const headers = await getWebAuthHeaders();
      const qs = providerFilter !== 'all' ? `?provider=${encodeURIComponent(providerFilter)}` : '';
      const res = await fetch(`/api/jarvis/comm/inbox${qs}`, { headers });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not load communication hub.');
      setMessages(Array.isArray(json.messages) ? json.messages : []);
      setApprovals(Array.isArray(json.approvals) ? json.approvals : []);
      setSentHistory(Array.isArray(json.sentHistory) ? json.sentHistory : []);
      setAccounts(Array.isArray(json.accounts) ? json.accounts : []);
      setLimitations(json.limitations || {});
      if (json.providerStatus) {
        setProviderStatus({
          telegramConfigured: Boolean(json.providerStatus.telegramConfigured),
          whatsappConfigured: Boolean(json.providerStatus.whatsappConfigured),
          whatsappWebhookConfigured: Boolean(json.providerStatus.whatsappWebhookConfigured),
        });
      }
      if (json.rules) {
        setRules(json.rules);
        setTrustedDraft((json.rules.trustedContacts || []).join(', '));
        setRetentionDraft(json.rules.retentionDays || 90);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load messages.');
    } finally {
      setLoading(false);
    }
  }, [providerFilter]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  const handleSyncGmail = async () => {
    if (!googleAccessToken) {
      setErrorMsg('Sign in with Google Workspace in Settings to sync Gmail messages.');
      return;
    }
    setSyncingProvider('gmail');
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const base = await getWebAuthHeaders();
      const res = await fetch('/api/jarvis/comm/sync/gmail', {
        method: 'POST',
        headers: {
          ...base,
          'Content-Type': 'application/json',
          'X-Google-Access-Token': googleAccessToken,
        },
        body: JSON.stringify({ maxResults: 15 }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || 'Gmail sync failed.');
      setStatusMsg(`Synced ${json.syncedCount ?? 0} Gmail message(s). OTPs, keys, and document contents are automatically protected.`);
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Gmail sync failed.');
    } finally {
      setSyncingProvider(null);
    }
  };

  const handleSyncTelegram = async () => {
    setSyncingProvider('telegram');
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const base = await getWebAuthHeaders();
      const res = await fetch('/api/jarvis/comm/sync/telegram', {
        method: 'POST',
        headers: { ...base, 'Content-Type': 'application/json' },
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || 'Telegram sync failed.');
      setStatusMsg(`Synced ${json.syncedCount ?? 0} Telegram message(s). OTPs, keys, and document contents are automatically protected.`);
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Telegram sync failed.');
    } finally {
      setSyncingProvider(null);
    }
  };

  const handleDraftReply = async (msg: CommMessageView) => {
    if (!replyInstruction.trim()) {
      setErrorMsg('Enter instructions for how Jarvis should reply.');
      return;
    }
    setDraftingReply(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/jarvis/comm/draft-reply', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: msg.provider,
          messageId: msg.id,
          instruction: replyInstruction.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not draft reply.');
      setReplyingKey(null);
      setReplyInstruction('');
      setStatusMsg('Reply drafted safely without sensitive data. Review and confirm in Drafts & Approvals.');
      setTab('approvals');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not draft reply.');
    } finally {
      setDraftingReply(false);
    }
  };

  const handlePreparePersonalWhatsAppLink = async (item: CommApprovalView) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/jarvis/comm/personal-whatsapp/link', {
        method: 'POST',
        headers,
        body: JSON.stringify({ phone: item.recipient, text: item.body }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok || !json.url) {
        throw new Error(json.error || 'Could not generate WhatsApp link.');
      }
      setSafeWaLinks((prev) => ({ ...prev, [item.approvalId]: String(json.url) }));
      setStatusMsg('Safe WhatsApp link ready. Tap Open link below, then review and press Send inside WhatsApp.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not prepare WhatsApp link.');
    }
  };

  const handleConnect = async () => {
    if (!connHandle.trim()) {
      setErrorMsg('Enter an email address, Telegram bot handle, or WhatsApp phone number.');
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const apiProvider = connProvider === 'whatsapp_personal' ? 'whatsapp' : connProvider;
      const res = await fetch('/api/jarvis/comm/accounts', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: apiProvider,
          displayName:
            connLabel.trim() ||
            (connProvider === 'whatsapp_personal' ? 'Personal WhatsApp' : apiProvider),
          handleOrEmail: connHandle.trim(),
          ...(connProvider === 'whatsapp_personal'
            ? { whatsappMode: 'personal_companion' }
            : connProvider === 'whatsapp'
              ? {
                  whatsappMode: 'business_api',
                  ...(connWaPhoneId.trim() ? { whatsappPhoneNumberId: connWaPhoneId.trim() } : {}),
                }
              : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Connection failed.');
      setConnHandle('');
      setConnLabel('');
      setConnWaPhoneId('');
      setStatusMsg(
        connProvider === 'whatsapp_personal'
          ? 'Personal WhatsApp Companion added. Sensitive data is always blocked from pre-filled replies.'
          : 'Account record added. Outbound messages always require your explicit confirmation.'
      );
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not connect account.');
    }
  };

  const handleDisconnect = async (accountId: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch(`/api/jarvis/comm/accounts/${encodeURIComponent(accountId)}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok) throw new Error('Disconnect failed.');
      setStatusMsg('Account revoked and pending outbound drafts cancelled.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Disconnect failed.');
    }
  };

  const handleSaveEdit = async (approvalId: string) => {
    setErrorMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch(`/api/jarvis/comm/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ body: editBody }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not save draft.');
      setEditingId(null);
      setStatusMsg('Draft updated.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Update failed.');
    }
  };

  const handleApproveSend = async (approvalId: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const base = await getWebAuthHeaders();
      const headers: Record<string, string> = {
        ...base,
        'Content-Type': 'application/json',
        ...(googleAccessToken ? { 'X-Google-Access-Token': googleAccessToken } : {}),
      };
      const res = await fetch(`/api/jarvis/comm/approvals/${encodeURIComponent(approvalId)}/send`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirmed: true }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Send failed.');
      setStatusMsg(json.duplicatePrevented ? 'Already sent (duplicate prevented).' : 'Message sent after your approval.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Send failed.');
    }
  };

  const handleReject = async (approvalId: string) => {
    setErrorMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch(`/api/jarvis/comm/approvals/${encodeURIComponent(approvalId)}/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Rejected in Communication Hub.' }),
      });
      if (!res.ok) throw new Error('Reject failed.');
      setStatusMsg('Draft rejected.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reject failed.');
    }
  };

  const handleSaveRules = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/jarvis/comm/rules', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          trustedContacts: trustedDraft.split(',').map((s) => s.trim()).filter(Boolean),
          retentionDays: Number(retentionDraft) || 90,
          quietHoursEnabled: rules.quietHoursEnabled,
        }),
      });
      if (!res.ok) throw new Error('Could not save preferences.');
      setStatusMsg('Priority and retention preferences saved.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Save failed.');
    }
  };

  const importantMessages = messages.filter(
    (m) => m.importance === 'urgent' || m.importance === 'action_required' || m.importance === 'important_update'
  );
  const pendingApprovals = approvals.filter((a) => a.status === 'pending_approval');

  const tabs: readonly { id: CommTab; label: string; count?: number }[] = [
    { id: 'inbox', label: 'Unified Inbox', count: messages.length },
    { id: 'important', label: 'Important', count: importantMessages.length },
    { id: 'approvals', label: 'Drafts & Approvals', count: pendingApprovals.length },
    { id: 'sent', label: 'Sent', count: sentHistory.length },
    { id: 'accounts', label: 'Accounts', count: accounts.length },
    { id: 'preferences', label: 'Preferences' },
  ];

  const shownMessages = tab === 'important' ? importantMessages : messages;

  return (
    <div className="flex flex-col gap-6 max-w-[1040px] w-full mx-auto">
      <PageHeader
        title="Communication Hub"
        description="Unified Gmail, Telegram, and WhatsApp messaging with automatic OTP & document protection and explicit send approval."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => void handleSyncGmail()}
              disabled={syncingProvider !== null || !googleAccessToken}
              title={googleAccessToken ? 'Pull latest Gmail inbox messages' : 'Sign in with Google Workspace in Settings first'}
              className="inline-flex items-center gap-1.5 px-3 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[12px] cursor-pointer disabled:opacity-50"
            >
              <Mail className={`w-3.5 h-3.5 ${syncingProvider === 'gmail' ? 'animate-pulse' : ''}`} aria-hidden="true" />
              {syncingProvider === 'gmail' ? 'Syncing…' : 'Sync Gmail'}
            </button>
            <button
              type="button"
              onClick={() => void handleSyncTelegram()}
              disabled={syncingProvider !== null || !providerStatus.telegramConfigured}
              title={providerStatus.telegramConfigured ? 'Pull latest Telegram Bot messages' : 'Add TELEGRAM_BOT_TOKEN on server first'}
              className="inline-flex items-center gap-1.5 px-3 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[12px] cursor-pointer disabled:opacity-50"
            >
              <MessageCircle className={`w-3.5 h-3.5 ${syncingProvider === 'telegram' ? 'animate-pulse' : ''}`} aria-hidden="true" />
              {syncingProvider === 'telegram' ? 'Syncing…' : 'Sync Telegram'}
            </button>
            <button
              type="button"
              onClick={() => void loadInbox()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              Refresh
            </button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 rounded-xl bg-surface-container-low border border-outline-variant text-[12px] text-on-surface-variant">
        <span className="inline-flex items-center gap-1.5 text-secondary font-medium">
          <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
          Privacy shield active
        </span>
        <span>OTPs, passwords, keys, IDs, and document contents are redacted before storage or AI replies.</span>
        <span className="ml-auto font-mono text-[11px] text-on-surface-variant">
          Gmail: {googleAccessToken ? 'ready' : 'connect'} · Telegram: {providerStatus.telegramConfigured ? 'ready' : 'setup'} · WhatsApp: {providerStatus.whatsappWebhookConfigured ? 'webhook ready' : 'setup'}
        </span>
      </div>

      <SegmentedTabs ariaLabel="Communication sections" options={tabs} activeId={tab} onChange={setTab} />

      {statusMsg && <StatusBanner tone="success" message={statusMsg} />}
      {errorMsg && <StatusBanner tone="error" message={errorMsg} />}

      {(tab === 'inbox' || tab === 'important') && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2 flex-wrap">
            {(['all', 'gmail', 'telegram', 'whatsapp'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setProviderFilter(p)}
                className={`px-3 h-8 rounded-lg border font-label text-[12px] cursor-pointer ${
                  providerFilter === p
                    ? 'bg-surface-container-highest border-primary/60 text-on-surface'
                    : 'bg-surface-container-low border-outline-variant text-on-surface-variant'
                }`}
              >
                {p === 'all' ? 'All services' : p === 'gmail' ? 'Gmail' : p === 'telegram' ? 'Telegram Bot' : 'WhatsApp Business'}
              </button>
            ))}
          </div>

          <SurfaceCard>
            {shownMessages.length === 0 ? (
              <EmptyState
                icon={Inbox}
                title={tab === 'important' ? 'No urgent or action-required messages' : 'Your unified inbox is empty'}
                description="Connect Gmail, a Telegram Bot, or WhatsApp Business in Accounts. Messages are strictly isolated to your signed-in account."
              />
            ) : (
              <ul className="divide-y divide-outline-variant">
                {shownMessages.map((msg) => {
                  const msgKey = `${msg.provider}:${msg.id}`;
                  const isReplying = replyingKey === msgKey;
                  return (
                    <li key={msgKey} className="p-5 flex flex-col gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                          <span className="font-semibold text-on-surface">{msg.sender}</span>
                          <span className="font-mono text-[11px] text-on-surface-variant uppercase">{msg.provider}</span>
                          <span className="font-label text-[11px] text-primary">{msg.importance}</span>
                          {msg.extractedDeadline && (
                            <span className="font-label text-[11px] text-secondary">Due: {msg.extractedDeadline}</span>
                          )}
                        </div>
                        <span className="font-mono text-[11px] text-on-surface-variant">
                          {new Date(msg.timestampMs).toLocaleString()}
                        </span>
                      </div>
                      {msg.subject && <p className="font-title text-[14px] text-on-surface">{msg.subject}</p>}
                      {msg.containsSensitiveData && msg.safeSummaryForUser && (
                        <div className="flex items-start gap-2 rounded-lg bg-surface-container border border-secondary/40 px-3 py-2 text-[12px] text-on-surface">
                          <ShieldCheck className="w-4 h-4 text-secondary mt-0.5 shrink-0" aria-hidden="true" />
                          <span>{msg.safeSummaryForUser}</span>
                        </div>
                      )}
                      <p className="font-body text-[13px] text-on-surface-variant whitespace-pre-wrap">{msg.text}</p>
                      {msg.promptInjectionDetected && (
                        <div className="mt-1 inline-flex items-center gap-1.5 text-[12px] text-error">
                          <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                          Potential prompt injection neutralized — treated strictly as untrusted data.
                        </div>
                      )}
                      <div className="pt-1 flex flex-col gap-2">
                        {!isReplying ? (
                          <div>
                            <button
                              type="button"
                              onClick={() => {
                                setReplyingKey(msgKey);
                                setReplyInstruction('');
                              }}
                              className="inline-flex items-center gap-1.5 px-3 h-7 rounded-md border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[11px] cursor-pointer"
                            >
                              <Reply className="w-3 h-3" aria-hidden="true" />
                              Reply with instructions
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              type="text"
                              value={replyInstruction}
                              onChange={(e) => setReplyInstruction(e.target.value)}
                              placeholder="Tell Jarvis how to reply (e.g. Say I'll review this tomorrow at 11 AM)"
                              className="flex-1 h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[12px]"
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleDraftReply(msg);
                              }}
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={draftingReply}
                                onClick={() => void handleDraftReply(msg)}
                                className="px-3 h-9 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer disabled:opacity-60"
                              >
                                {draftingReply ? 'Drafting…' : 'Draft reply'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setReplyingKey(null)}
                                className="px-3 h-9 rounded-lg border border-outline-variant text-on-surface font-label text-[12px] cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </SurfaceCard>
        </div>
      )}

      {tab === 'approvals' && (
        <SurfaceCard>
          {pendingApprovals.length === 0 ? (
            <EmptyState
              icon={Send}
              title="No drafts awaiting approval"
              description="Jarvis never sends an email or message automatically. All outgoing drafts pause here for your review and confirmation."
            />
          ) : (
            <ul className="divide-y divide-outline-variant">
              {pendingApprovals.map((item) => (
                <li key={item.approvalId} className="p-5 flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                    <div>
                      <span className="font-semibold text-on-surface">To: {item.recipient}</span>
                      <span className="ml-2 font-mono text-[11px] text-on-surface-variant uppercase">{item.provider}</span>
                    </div>
                    {item.subject && <span className="font-body text-[12px] text-on-surface-variant">{item.subject}</span>}
                  </div>
                  {editingId === item.approvalId ? (
                    <div className="flex flex-col gap-2">
                      <textarea
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                        rows={3}
                        className="w-full p-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleSaveEdit(item.approvalId)}
                          className="px-3 h-8 rounded bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer"
                        >
                          Save draft
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="px-3 h-8 rounded border border-outline-variant text-on-surface font-label text-[12px] cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="font-body text-[13px] text-on-surface whitespace-pre-wrap">{item.body}</p>
                  )}
                  <div className="flex items-center gap-2 flex-wrap">
                    {(() => {
                      const targetAcc = accounts.find((a) => a.accountId === item.accountId);
                      const isPersonalWa =
                        item.provider === 'whatsapp' && targetAcc?.whatsappMode === 'personal_companion';
                      const preparedLink = safeWaLinks[item.approvalId];
                      if (isPersonalWa) {
                        return (
                          <>
                            <button
                              type="button"
                              onClick={() => void handlePreparePersonalWhatsAppLink(item)}
                              className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" aria-hidden="true" />
                              Prepare WhatsApp link
                            </button>
                            {preparedLink && (
                              <a
                                href={preparedLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-secondary/60 text-secondary font-label text-[12px] font-semibold"
                              >
                                Open in WhatsApp
                              </a>
                            )}
                          </>
                        );
                      }
                      return (
                        <button
                          type="button"
                          onClick={() => void handleApproveSend(item.approvalId)}
                          className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          Confirm &amp; send
                        </button>
                      );
                    })()}
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(item.approvalId);
                        setEditBody(item.body);
                      }}
                      className="px-3 h-8 rounded-lg border border-outline-variant text-on-surface font-label text-[12px] cursor-pointer"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleReject(item.approvalId)}
                      className="inline-flex items-center gap-1 px-3 h-8 rounded-lg border border-error/40 text-error font-label text-[12px] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                      Reject
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SurfaceCard>
      )}

      {tab === 'sent' && (
        <SurfaceCard>
          {sentHistory.length === 0 ? (
            <EmptyState
              icon={Mail}
              title="No sent messages yet"
              description="Approved messages sent through connected services appear here with idempotency tracking."
            />
          ) : (
            <ul className="divide-y divide-outline-variant">
              {sentHistory.map((item) => (
                <li key={item.approvalId} className="p-5 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[13px]">
                    <span className="font-medium text-on-surface">To: {item.recipient}</span>
                    <span className="font-mono text-[11px] text-secondary uppercase">{item.provider} · Sent</span>
                  </div>
                  {item.subject && <p className="text-[12px] text-on-surface-variant">{item.subject}</p>}
                  <p className="text-[13px] text-on-surface-variant">{item.body}</p>
                </li>
              ))}
            </ul>
          )}
        </SurfaceCard>
      )}

      {tab === 'accounts' && (
        <div className="flex flex-col gap-4">
          <SurfaceCard className="p-5 flex flex-col gap-3">
            <h3 className="font-title text-[15px] font-semibold text-on-surface">Connect a service</h3>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <select
                value={connProvider}
                onChange={(e) => setConnProvider(e.target.value as 'gmail' | 'telegram' | 'whatsapp' | 'whatsapp_personal')}
                aria-label="Messaging service"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              >
                <option value="gmail">Gmail (OAuth 2.0)</option>
                <option value="telegram">Telegram Bot API</option>
                <option value="whatsapp_personal">Personal WhatsApp (Companion)</option>
                <option value="whatsapp">WhatsApp Business Cloud API</option>
              </select>
              <input
                type="text"
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder="Display name"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
              <input
                type="text"
                value={connHandle}
                onChange={(e) => setConnHandle(e.target.value)}
                placeholder={
                  connProvider === 'gmail'
                    ? 'you@gmail.com'
                    : connProvider === 'telegram'
                      ? '@your_bot'
                      : '+919876543210'
                }
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
              <button
                type="button"
                onClick={() => void handleConnect()}
                className="h-9 px-3 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold cursor-pointer"
              >
                Add account
              </button>
            </div>
            {connProvider === 'whatsapp' && (
              <input
                type="text"
                value={connWaPhoneId}
                onChange={(e) => setConnWaPhoneId(e.target.value)}
                placeholder="WhatsApp Phone Number ID (required to route incoming webhooks to your inbox)"
                className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
              />
            )}
            {connProvider === 'whatsapp_personal' && (
              <div className="flex items-start gap-2 rounded-lg bg-surface-container border border-secondary/40 p-3 text-[12px] text-on-surface-variant">
                <ShieldCheck className="w-4 h-4 text-secondary mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  Personal WhatsApp Companion works with your normal phone number via official WhatsApp links and your paired device — zero scraping or ban risk. OTPs, secrets, IDs, and documents are blocked from pre-filled replies.
                </span>
              </div>
            )}
            {connProvider !== 'whatsapp_personal' && limitations[connProvider] && (
              <div className="flex items-start gap-2 rounded-lg bg-surface-container border border-outline-variant p-3 text-[12px] text-on-surface-variant">
                <AlertTriangle className="w-4 h-4 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <span>{limitations[connProvider]}</span>
              </div>
            )}
            <CredentialSetupGuide
              title={
                connProvider === 'gmail'
                  ? 'How to connect Gmail (OAuth 2.0)'
                  : connProvider === 'telegram'
                    ? 'How to add Telegram Bot API credentials'
                    : 'How to add WhatsApp Business Cloud API credentials'
              }
              summary={
                connProvider === 'gmail'
                  ? 'Use your Google Workspace sign-in with narrow Gmail permissions.'
                  : connProvider === 'telegram'
                    ? 'Create a bot with @BotFather and save the token on the server.'
                    : 'Connect a Meta WhatsApp Business app and verify webhooks with HMAC.'
              }
              steps={
                (connProvider === 'gmail'
                  ? [
                      {
                        title: 'Connect Google in Settings',
                        detail: 'Open Settings → Account → Google Workspace sync and grant only the Gmail read/send permissions you need.',
                      },
                      {
                        title: 'Register your email address above',
                        detail: 'Enter the exact Gmail address you authorized and click Add account.',
                      },
                      {
                        title: 'Review drafts before sending',
                        detail: 'Jarvis never sends email automatically. Every outgoing message waits in Drafts & Approvals for your confirmation.',
                      },
                    ]
                  : connProvider === 'telegram'
                    ? [
                        {
                          title: 'Create a bot with @BotFather',
                          detail: 'Open Telegram, message @BotFather, send /newbot, and copy the HTTP API bot token it gives you.',
                          linkUrl: 'https://t.me/BotFather',
                          linkLabel: 'Open @BotFather',
                        },
                        {
                          title: 'Set the server environment variable',
                          detail: 'Store the token privately in your server environment (never paste tokens into browser chat or public repos), then restart Jarvis.',
                          copyText: 'TELEGRAM_BOT_TOKEN=',
                          copyLabel: 'TELEGRAM_BOT_TOKEN=',
                        },
                        {
                          title: 'Start a chat with your bot',
                          detail: 'Telegram bots can only message users who start a chat with the bot or add it to a group. Enter @your_bot above and click Add account.',
                        },
                      ]
                    : [
                        {
                          title: 'Create a Meta App with WhatsApp enabled',
                          detail: 'Open Meta for Developers, add the WhatsApp product, and copy your temporary or permanent System User access token and Phone Number ID.',
                          linkUrl: 'https://developers.facebook.com/apps/',
                          linkLabel: 'Meta Developers',
                        },
                        {
                          title: 'Configure required server environment variables',
                          detail: 'Add your WhatsApp credentials and webhook secrets to your server environment file and restart Jarvis.',
                          copyText: 'WHATSAPP_ACCESS_TOKEN=\nWHATSAPP_PHONE_NUMBER_ID=\nWHATSAPP_WEBHOOK_VERIFY_TOKEN=\nWHATSAPP_APP_SECRET=',
                          copyLabel: 'Copy env variable names',
                        },
                        {
                          title: 'Point Meta Webhook to Jarvis',
                          detail: 'In Meta WhatsApp → Configuration, set the callback URL to this webhook path and match WHATSAPP_WEBHOOK_VERIFY_TOKEN. Note: free-form replies are allowed within 24 hours of a user message; outside that window approved templates are required.',
                          copyText: `${typeof window !== 'undefined' ? window.location.origin : ''}/api/webhooks/whatsapp`,
                          copyLabel: 'Copy webhook URL',
                        },
                      ]) satisfies readonly GuideStep[]
              }
              securityNote="Tokens and webhook secrets live strictly on the server and are never exposed in browser storage. Disconnecting an account immediately cancels pending drafts."
            />
          </SurfaceCard>

          <SurfaceCard>
            {accounts.length === 0 ? (
              <EmptyState
                icon={MessageCircle}
                title="No communication accounts connected"
                description="Add Gmail, a Telegram Bot, or WhatsApp Business above."
              />
            ) : (
              <ul className="divide-y divide-outline-variant">
                {accounts.map((acc) => (
                  <li key={acc.accountId} className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[13px]">
                        <span className="font-semibold text-on-surface">{acc.displayName}</span>
                        <span className="font-mono text-[11px] text-on-surface-variant">{acc.handleOrEmail}</span>
                        <span className="font-label text-[11px] uppercase text-secondary">{acc.status}</span>
                      </div>
                      <p className="mt-1 font-body text-[12px] text-on-surface-variant">{acc.limitationNotice}</p>
                    </div>
                    {acc.status === 'connected' && (
                      <button
                        type="button"
                        onClick={() => void handleDisconnect(acc.accountId)}
                        className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-error/40 text-error font-label text-[12px] cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Disconnect
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SurfaceCard>
        </div>
      )}

      {tab === 'preferences' && (
        <SurfaceCard className="p-5 flex flex-col gap-4">
          <h3 className="font-title text-[15px] font-semibold text-on-surface">
            Priority Rules &amp; Retention
          </h3>
          <label className="flex flex-col gap-1">
            <span className="font-label text-[12px] text-on-surface-variant">
              Trusted contacts (comma-separated emails or handles)
            </span>
            <input
              type="text"
              value={trustedDraft}
              onChange={(e) => setTrustedDraft(e.target.value)}
              placeholder="lead@company.com, @team_lead"
              className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
            />
          </label>
          <label className="flex flex-col gap-1 max-w-xs">
            <span className="font-label text-[12px] text-on-surface-variant">
              Message retention window (days)
            </span>
            <input
              type="number"
              min={1}
              max={365}
              value={retentionDraft}
              onChange={(e) => setRetentionDraft(Number(e.target.value))}
              className="h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px]"
            />
          </label>
          <div>
            <button
              type="button"
              onClick={() => void handleSaveRules()}
              className="px-4 h-9 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold cursor-pointer"
            >
              Save preferences
            </button>
          </div>
        </SurfaceCard>
      )}
    </div>
  );
}
