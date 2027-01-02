import { useCallback, useEffect, useRef, useState } from 'react';
import type { SocialAccount, SocialPlatform } from '../../types/jarvis';
import {
  ADAPTER_OPERATION_LABELS,
  type AdapterOperationAvailability,
  type SocialAccountPublicRecord,
  type SocialConnectionState,
} from '../../types/socialOAuth';
import {
  disconnectSocialAccount,
  fetchSocialAccountsStatus,
  isTrustedOAuthOrigin,
  refreshSocialAccount,
  requestSocialOAuthUrl,
} from '../../lib/socialOAuth';
import { SOCIAL_PLATFORM_META } from './socialMeta';
import { CredentialSetupGuide } from '../ui/CredentialSetupGuide';

interface SocialAccountsPanelProps {
  accounts: SocialAccount[];
  onConnectedCountChange?: (count: number) => void;
}

const STATE_STYLES: Record<SocialConnectionState, { badge: string; dot: string }> = {
  connected_ready: {
    badge: 'text-secondary border-secondary/40 bg-secondary/10',
    dot: 'bg-secondary',
  },
  connected_missing_permissions: {
    badge: 'text-primary border-primary/40 bg-primary/10',
    dot: 'bg-primary',
  },
  api_setup_required: {
    badge: 'text-outline border-outline-variant bg-surface-container-lowest',
    dot: 'bg-outline',
  },
  manual_only: {
    badge: 'text-on-surface-variant border-outline-variant bg-surface-container-high',
    dot: 'bg-on-surface-variant',
  },
  unsupported_action: {
    badge: 'text-error border-error/40 bg-error/10',
    dot: 'bg-error',
  },
};

const OP_LABELS: Record<AdapterOperationAvailability, { text: string; tone: string }> = {
  supported: { text: 'Ready', tone: 'text-secondary' },
  manual_only: { text: 'Manual only', tone: 'text-on-surface-variant' },
  missing_permissions: { text: 'Missing perms', tone: 'text-primary' },
  api_setup_required: { text: 'Setup needed', tone: 'text-outline' },
  unsupported: { text: 'Unsupported', tone: 'text-outline' },
};

export function SocialAccountsPanel({ onConnectedCountChange }: SocialAccountsPanelProps) {
  const [records, setRecords] = useState<SocialAccountPublicRecord[]>([]);
  const [callbackUrl, setCallbackUrl] = useState<string>(
    typeof window !== 'undefined' ? `${window.location.origin}/auth/callback` : ''
  );
  const [encryptionKeySource, setEncryptionKeySource] = useState<string>('ephemeral_memory');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busyPlatform, setBusyPlatform] = useState<SocialPlatform | null>(null);
  const [connectingPlatform, setConnectingPlatform] = useState<SocialPlatform | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<SocialPlatform | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
  const [copiedUri, setCopiedUri] = useState(false);

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const loadAccounts = useCallback(async () => {
    try {
      setLoadError(null);
      const data = await fetchSocialAccountsStatus();
      setRecords(data.accounts);
      if (typeof window !== 'undefined') {
        setCallbackUrl(`${window.location.origin}/auth/callback`);
      } else if (data.callbackUrl) {
        setCallbackUrl(data.callbackUrl);
      }
      setEncryptionKeySource(data.encryptionKeySource);
      const connectedReady = data.accounts.filter((a) => a.connected).length;
      onConnectedCountChange?.(connectedReady);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load account statuses.');
    } finally {
      setLoading(false);
    }
  }, [onConnectedCountChange]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      const data = event.data as { type?: string; platform?: string; error?: string } | null;
      if (!data?.type) return;

      if (data.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setConnectingPlatform(null);
        setActionError(null);
        setActionNotice(
          `${data.platform ? SOCIAL_PLATFORM_META[data.platform as SocialPlatform]?.label || data.platform : 'Account'} connected securely. Tokens are encrypted on the server.`
        );
        void loadAccounts();
      } else if (data.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnectingPlatform(null);
        setActionError(data.error || 'OAuth authorization was cancelled or failed.');
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, [loadAccounts, stopPolling]);

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedUri(true);
      window.setTimeout(() => setCopiedUri(false), 2000);
    } catch {
      // Ignore clipboard denial
    }
  };

  const handleConnect = async (platform: SocialPlatform) => {
    setActionError(null);
    setActionNotice(null);
    setConnectingPlatform(platform);
    try {
      const resp = await requestSocialOAuthUrl(platform);
      if (!resp.ok || !resp.url) {
        setConnectingPlatform(null);
        setActionError(resp.error || `Could not start ${SOCIAL_PLATFORM_META[platform].label} OAuth.`);
        return;
      }

      const popup = window.open(resp.url, 'jarvis_social_oauth', 'width=600,height=740');
      if (!popup) {
        setConnectingPlatform(null);
        setActionError('Popup was blocked. Please allow popups for this site and click Connect again.');
        return;
      }
      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(() => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnectingPlatform(null);
        void loadAccounts();
      }, 600);
    } catch (err) {
      setConnectingPlatform(null);
      setActionError(err instanceof Error ? err.message : 'Failed to initiate OAuth flow.');
    }
  };

  const handleRefresh = async (platform: SocialPlatform) => {
    setActionError(null);
    setActionNotice(null);
    setBusyPlatform(platform);
    try {
      const resp = await refreshSocialAccount(platform);
      if (!resp.ok) {
        setActionError(resp.error || 'Token refresh failed.');
      } else {
        setActionNotice(`${SOCIAL_PLATFORM_META[platform].label} authorization refreshed.`);
      }
      await loadAccounts();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Token refresh failed.');
    } finally {
      setBusyPlatform(null);
    }
  };

  const handleDisconnect = async (platform: SocialPlatform) => {
    setActionError(null);
    setActionNotice(null);
    setConfirmDisconnect(null);
    setBusyPlatform(platform);
    try {
      const resp = await disconnectSocialAccount(platform);
      if (!resp.ok) {
        setActionError(resp.error || 'Disconnect failed.');
      } else {
        setActionNotice(`${SOCIAL_PLATFORM_META[platform].label} disconnected and encrypted tokens removed from server.`);
      }
      await loadAccounts();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setBusyPlatform(null);
    }
  };

  const connectedCount = records.filter((r) => r.connected).length;
  const readyCount = records.filter((r) => r.connectionState === 'connected_ready').length;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Connected Accounts
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Official OAuth 2.0 connections only. Tokens are encrypted on the server and never stored in your browser.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
            {connectedCount} connected · {readyCount} ready
          </span>
          <button
            type="button"
            onClick={() => void loadAccounts()}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              refresh
            </span>
            <span>Refresh status</span>
          </button>
        </div>
      </div>

      {/* OAuth callback URI & security posture banner */}
      <div className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px] text-secondary" aria-hidden="true">
              lock
            </span>
            <span className="font-label text-[13px] font-semibold text-on-surface">
              Server-side encrypted OAuth &amp; callback URL
            </span>
          </div>
          <span className="font-mono text-[11px] text-outline">
            {encryptionKeySource === 'ephemeral_memory'
              ? 'Session-encrypted memory (set JARVIS_SOCIAL_TOKEN_SECRET for restart persistence)'
              : 'AES-256-GCM persistent encrypted store active'}
          </span>
        </div>

        <p className="font-body text-[12px] text-on-surface-variant">
          Register this exact redirect URI in each platform developer portal and add its <span className="font-mono text-on-surface">CLIENT_ID</span> / <span className="font-mono text-on-surface">CLIENT_SECRET</span> in Settings &rarr; Secrets. Never paste passwords or OAuth tokens into Jarvis.
        </p>

        <div className="flex items-center gap-2 mt-1">
          <code className="flex-1 min-w-0 px-3 py-1.5 rounded-md bg-surface-container-lowest border border-outline-variant font-mono text-[11px] text-primary truncate">
            {callbackUrl}
          </code>
          <button
            type="button"
            onClick={() => void handleCopyCallback()}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              {copiedUri ? 'check' : 'content_copy'}
            </span>
            <span>{copiedUri ? 'Copied' : 'Copy URI'}</span>
          </button>
        </div>
      </div>

      <CredentialSetupGuide
        title="How to configure OAuth credentials for social platforms"
        summary="Create a developer app once, register the callback URI above, and add the client keys on the server."
        steps={[
          {
            title: 'Copy the exact redirect URI above',
            detail: 'Click Copy URI and paste it verbatim into your developer app’s OAuth Redirect URL / Callback URL setting (do not add a trailing slash).',
            copyText: callbackUrl,
            copyLabel: 'Copy redirect URI',
          },
          {
            title: 'Create an OAuth 2.0 app on each platform',
            detail: 'Enable only the publishing/read scopes you need on LinkedIn Developers, YouTube (Google Cloud), Meta for Developers, X Developer Portal, or TikTok Developers.',
            linkUrl: 'https://console.cloud.google.com/apis/credentials',
            linkLabel: 'Google Cloud Console',
          },
          {
            title: 'Add Client ID & Secret to server secrets',
            detail: 'Set <PLATFORM>_CLIENT_ID and <PLATFORM>_CLIENT_SECRET in your server environment (plus JARVIS_SOCIAL_TOKEN_SECRET so encrypted tokens persist across restarts).',
            copyText: 'JARVIS_SOCIAL_TOKEN_SECRET=',
            copyLabel: 'JARVIS_SOCIAL_TOKEN_SECRET=',
          },
          {
            title: 'Refresh & click Connect',
            detail: 'After restarting with those secrets set, click Refresh status below and then click Connect on the platform card to complete the official OAuth popup.',
          },
        ]}
        securityNote="Never enter your social account password or raw access token in Jarvis. Tokens are encrypted with AES-256-GCM on the server and cleared immediately when you click Disconnect."
      />

      {loadError && (
        <div role="alert" className="rounded-lg bg-error/10 border border-error/40 px-4 py-3 text-[12px] text-error font-body">
          {loadError}
        </div>
      )}
      {actionError && (
        <div role="alert" className="rounded-lg bg-error/10 border border-error/40 px-4 py-3 text-[12px] text-error font-body flex items-start justify-between gap-3">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="text-error/80 hover:text-error cursor-pointer shrink-0" aria-label="Dismiss error">
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}
      {actionNotice && (
        <div role="status" className="rounded-lg bg-secondary/10 border border-secondary/40 px-4 py-3 text-[12px] text-secondary font-body flex items-start justify-between gap-3">
          <span>{actionNotice}</span>
          <button type="button" onClick={() => setActionNotice(null)} className="text-secondary/80 hover:text-secondary cursor-pointer shrink-0" aria-label="Dismiss notice">
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {loading ? (
        <div className="rounded-lg bg-surface-container border border-outline-variant p-8 text-center font-body text-[13px] text-on-surface-variant">
          Checking official platform integrations…
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          {records.map((rec) => {
            const meta = SOCIAL_PLATFORM_META[rec.platform];
            const style = STATE_STYLES[rec.connectionState];
            const isConnecting = connectingPlatform === rec.platform;
            const isBusy = busyPlatform === rec.platform;
            const isExpanded = Boolean(expandedDetails[rec.platform]);

            return (
              <div
                key={rec.platform}
                className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-3"
              >
                {/* Header row */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    {rec.avatarUrl ? (
                      <img
                        src={rec.avatarUrl}
                        alt={rec.displayName || rec.label}
                        className="w-8 h-8 rounded-full object-cover border border-outline-variant shrink-0"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span
                        className={`material-symbols-outlined text-[22px] mt-0.5 shrink-0 ${meta.tone}`}
                        aria-hidden="true"
                      >
                        {meta.icon}
                      </span>
                    )}
                    <div className="min-w-0">
                      <h4 className="font-title text-[14px] font-semibold text-on-surface flex items-center gap-1.5">
                        <span>{rec.label}</span>
                        {rec.profileUrl && rec.connected && (
                          <a
                            href={rec.profileUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-on-surface-variant hover:text-primary"
                            aria-label={`Open ${rec.label} profile`}
                          >
                            <span className="material-symbols-outlined text-[14px]">open_in_new</span>
                          </a>
                        )}
                      </h4>
                      <p className="font-mono text-[11px] text-on-surface-variant truncate">
                        {rec.connected
                          ? `${rec.displayName || rec.handle}${rec.handle && rec.displayName !== rec.handle ? ` (${rec.handle})` : ''}`
                          : rec.apiName}
                      </p>
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border font-mono text-[10px] font-medium shrink-0 ${style.badge}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
                    <span>{rec.statusLabel}</span>
                  </span>
                </div>

                {/* Scopes & token status */}
                <div className="flex flex-col gap-1.5 text-[12px]">
                  <p className="font-body text-on-surface-variant leading-[17px]">
                    {rec.accountEligibility}
                  </p>

                  {rec.missingEnvVars.length > 0 && !rec.connected && (
                    <p className="font-mono text-[11px] text-outline">
                      Awaiting server secrets: {rec.missingEnvVars.join(', ')}
                    </p>
                  )}

                  {rec.connected && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-on-surface-variant">
                      <span>
                        Scopes: {rec.grantedScopes.length > 0 ? rec.grantedScopes.join(', ') : 'Verified'}
                      </span>
                      {rec.tokenExpiresAt && (
                        <span className={rec.tokenExpired ? 'text-error' : 'text-outline'}>
                          {rec.tokenExpired
                            ? 'Token expired'
                            : `Expires ${new Date(rec.tokenExpiresAt).toLocaleDateString()}`}
                        </span>
                      )}
                    </div>
                  )}

                  {rec.missingScopes.length > 0 && rec.connected && (
                    <p className="font-mono text-[11px] text-primary">
                      Missing permissions: {rec.missingScopes.join(', ')}
                    </p>
                  )}

                  {rec.lastError && (
                    <p className="font-mono text-[11px] text-error">{rec.lastError}</p>
                  )}
                </div>

                {/* Action buttons */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-outline-variant/60">
                  <div className="flex flex-wrap items-center gap-2">
                    {!rec.connected ? (
                      <button
                        type="button"
                        onClick={() => void handleConnect(rec.platform)}
                        disabled={!rec.apiConfigured || isConnecting}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors ${
                          rec.apiConfigured
                            ? 'bg-primary text-on-primary hover:brightness-110 cursor-pointer'
                            : 'bg-surface-container-lowest border border-outline-variant text-outline cursor-not-allowed'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                          link
                        </span>
                        <span>
                          {isConnecting
                            ? 'Waiting for OAuth…'
                            : rec.apiConfigured
                              ? `Connect ${rec.label}`
                              : 'Setup required'}
                        </span>
                      </button>
                    ) : (
                      <>
                        {rec.supportsRefresh && (
                          <button
                            type="button"
                            onClick={() => void handleRefresh(rec.platform)}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                              autorenew
                            </span>
                            <span>{isBusy ? 'Refreshing…' : 'Refresh token'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleConnect(rec.platform)}
                          disabled={!rec.apiConfigured || isConnecting}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                        >
                          <span>Reconnect</span>
                        </button>
                        {confirmDisconnect === rec.platform ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDisconnect(rec.platform)}
                              disabled={isBusy}
                              className="px-2.5 py-1.5 rounded-md bg-error/20 border border-error/50 font-label text-[11px] font-semibold text-error hover:bg-error/30 cursor-pointer"
                            >
                              Confirm disconnect
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDisconnect(null)}
                              className="px-2 py-1.5 font-label text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDisconnect(rec.platform)}
                            className="px-2.5 py-1.5 rounded-md font-label text-[11px] font-semibold text-error/90 hover:text-error cursor-pointer"
                          >
                            Disconnect
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedDetails((prev) => ({
                          ...prev,
                          [rec.platform]: !prev[rec.platform],
                        }))
                      }
                      className="font-label text-[11px] font-semibold text-secondary hover:underline cursor-pointer"
                    >
                      {isExpanded ? 'Hide API details' : 'API details'}
                    </button>
                    <a
                      href={rec.developerPortalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-label text-[11px] font-semibold text-on-surface-variant hover:text-primary"
                    >
                      <span>Portal</span>
                      <span className="material-symbols-outlined text-[13px]" aria-hidden="true">
                        open_in_new
                      </span>
                    </a>
                  </div>
                </div>

                {/* Expandable API details & 10-operation matrix */}
                {isExpanded && (
                  <div className="mt-1 pt-3 border-t border-outline-variant/60 flex flex-col gap-3 text-[12px]">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2">
                      <div>
                        <p className="font-mono text-[10px] uppercase tracking-wider text-outline">
                          Media upload flow
                        </p>
                        <p className="font-body text-[11px] text-on-surface-variant mt-0.5 leading-[16px]">
                          {rec.mediaUploadFlow}
                        </p>
                      </div>
                      <div>
                        <p className="font-mono text-[10px] uppercase tracking-wider text-outline">
                          Metadata support
                        </p>
                        <p className="font-body text-[11px] text-on-surface-variant mt-0.5 leading-[16px]">
                          {rec.metadataSupport}
                        </p>
                      </div>
                      <div>
                        <p className="font-mono text-[10px] uppercase tracking-wider text-outline">
                          Rate limits
                        </p>
                        <p className="font-body text-[11px] text-on-surface-variant mt-0.5 leading-[16px]">
                          {rec.rateLimitNote}
                        </p>
                      </div>
                      <div>
                        <p className="font-mono text-[10px] uppercase tracking-wider text-outline">
                          Review &amp; access requirements
                        </p>
                        <p className="font-body text-[11px] text-on-surface-variant mt-0.5 leading-[16px]">
                          {rec.reviewRequirements}
                        </p>
                      </div>
                    </div>

                    <div>
                      <p className="font-mono text-[10px] uppercase tracking-wider text-outline mb-1.5">
                        Required OAuth scopes
                      </p>
                      <p className="font-mono text-[11px] text-on-surface-variant">
                        {rec.requiredScopes.join(', ')}
                        {rec.optionalScopes.length > 0 ? ` (optional: ${rec.optionalScopes.join(', ')})` : ''}
                      </p>
                    </div>

                    <div>
                      <p className="font-mono text-[10px] uppercase tracking-wider text-outline mb-1.5">
                        Adapter operations
                      </p>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                        {rec.operations.map((op) => {
                          const metaOp = OP_LABELS[op.availability];
                          return (
                            <div
                              key={op.operation}
                              title={op.reason || metaOp.text}
                              className="px-2 py-1 rounded bg-surface-container-lowest border border-outline-variant/60 flex items-center justify-between gap-1"
                            >
                              <span className="font-label text-[10px] text-on-surface truncate">
                                {ADAPTER_OPERATION_LABELS[op.operation]}
                              </span>
                              <span className={`font-mono text-[9px] shrink-0 ${metaOp.tone}`}>
                                {metaOp.text}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1 font-mono text-[10px] text-outline">
                      <span>
                        Env vars: {rec.clientIdEnvVar}, {rec.clientSecretEnvVar}
                      </span>
                      <a
                        href={rec.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-secondary hover:underline inline-flex items-center gap-0.5"
                      >
                        <span>Official docs</span>
                        <span className="material-symbols-outlined text-[12px]" aria-hidden="true">
                          open_in_new
                        </span>
                      </a>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
