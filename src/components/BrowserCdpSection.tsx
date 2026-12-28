import React, { useCallback, useEffect, useState } from 'react';
import {
  cancelBrowserBatch,
  closeBrowserTab,
  connectBrowserCdp,
  disconnectBrowserCdp,
  getBrowserCdpStatus,
  getBrowserLaunchGuide,
  reconnectBrowserCdp,
  switchBrowserTab,
} from '../lib/desktopHands';
import type {
  BrowserCdpStatus,
  BrowserLaunchSetupGuide,
  BrowserPerceptionEvent,
} from '../types/jarvis';

interface BrowserCdpSectionProps {
  activeTaskId?: string | null;
  activeTaskLabel?: string | null;
  activeProgressPct?: number;
  onStatusChange?: (status: BrowserCdpStatus | null) => void;
}

export const BrowserCdpSection: React.FC<BrowserCdpSectionProps> = ({
  activeTaskId,
  activeTaskLabel,
  activeProgressPct = 0,
  onStatusChange,
}) => {
  const [status, setStatus] = useState<BrowserCdpStatus | null>(null);
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:9222');
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guide, setGuide] = useState<BrowserLaunchSetupGuide | null>(null);
  const [lastEvent, setLastEvent] = useState<BrowserPerceptionEvent | null>(null);

  const applyStatus = useCallback(
    (next: BrowserCdpStatus | null) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange]
  );

  useEffect(() => {
    let active = true;
    void getBrowserCdpStatus().then((st) => {
      if (active && st) applyStatus(st);
    });
    return () => {
      active = false;
    };
  }, [applyStatus]);

  useEffect(() => {
    if (!status?.connected || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/jarvis/hands/browser/events');
    es.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(msg.data) as {
          type: 'snapshot' | 'event';
          event?: BrowserPerceptionEvent;
          status?: BrowserCdpStatus;
        };
        if (parsed.status) applyStatus(parsed.status);
        if (parsed.type === 'event' && parsed.event) {
          setLastEvent(parsed.event);
          if (parsed.event.type === 'execution_failed' && parsed.event.message) {
            setError(parsed.event.message);
          }
        }
      } catch {
        // ignore malformed event frame
      }
    };
    return () => es.close();
  }, [status?.connected, applyStatus]);

  const handleConnect = async () => {
    if (!authorized) {
      setError('Confirm explicit authorization before attaching to a local browser session.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await connectBrowserCdp({ endpoint: endpoint.trim(), userAuthorized: true });
      if (res.status) applyStatus(res.status);
      if (!res.ok) setError(res.error || 'Could not connect to browser CDP endpoint.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Browser connection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const st = await disconnectBrowserCdp();
      applyStatus(st);
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await reconnectBrowserCdp();
      if (res.status) applyStatus(res.status);
      if (!res.ok) setError(res.error || 'Reconnect failed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reconnect failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchTab = async (tabId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await switchBrowserTab(tabId);
      if (res.status) applyStatus(res.status);
      if (!res.ok) setError(res.error || 'Could not switch tab.');
    } finally {
      setBusy(false);
    }
  };

  const handleCloseTab = async (tabId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await closeBrowserTab(tabId, true);
      if (res.status) applyStatus(res.status);
      if (!res.ok) setError(res.error || 'Could not close tab.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleGuide = async () => {
    const nextOpen = !guideOpen;
    setGuideOpen(nextOpen);
    if (nextOpen && !guide) {
      const loaded = await getBrowserLaunchGuide(9222);
      setGuide(loaded);
    }
  };

  const connected = Boolean(status?.connected);
  const stateLabel = status?.state || 'disconnected';

  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container/60 p-3 flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full ${
              connected
                ? 'bg-secondary'
                : stateLabel === 'error'
                  ? 'bg-error'
                  : 'bg-outline'
            }`}
            aria-hidden="true"
          />
          <span className="font-label text-[12px] font-semibold text-on-surface">
            Browser CDP
          </span>
          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface-variant uppercase">
            {stateLabel}
          </span>
          {status?.browserName && (
            <span className="font-mono text-[10px] text-secondary">
              {status.browserName}
              {status.browserVersion ? ` ${status.browserVersion}` : ''}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleToggleGuide()}
            className="px-2 py-0.5 rounded border border-outline-variant bg-surface-container-lowest font-label text-[10px] text-on-surface-variant hover:text-on-surface hover:border-primary cursor-pointer"
          >
            {guideOpen ? 'Hide Setup' : 'Setup Guide'}
          </button>
          {connected && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReconnect()}
                className="px-2 py-0.5 rounded border border-outline-variant bg-surface-container-lowest font-label text-[10px] text-on-surface hover:border-primary disabled:opacity-50 cursor-pointer"
              >
                Reconnect
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDisconnect()}
                className="px-2 py-0.5 rounded border border-error/40 bg-error-container/30 font-label text-[10px] text-error hover:bg-error-container/50 disabled:opacity-50 cursor-pointer"
              >
                Disconnect
              </button>
            </>
          )}
        </div>
      </div>

      {!connected && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <input
              type="text"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="http://127.0.0.1:9222"
              aria-label="Loopback Browser CDP endpoint"
              className="flex-1 min-w-[180px] h-8 rounded bg-surface-container-lowest border border-outline-variant px-2 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
            />
            <button
              type="button"
              disabled={busy || !authorized}
              onClick={() => void handleConnect()}
              className="h-8 px-3 rounded bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {busy ? 'Connecting...' : 'Connect'}
            </button>
          </div>
          <label className="flex items-start gap-2 text-[11px] text-on-surface-variant cursor-pointer">
            <input
              type="checkbox"
              checked={authorized}
              onChange={(e) => setAuthorized(e.target.checked)}
              className="mt-0.5 accent-primary"
            />
            <span>
              I authorize Jarvis to attach to this local loopback browser session (no cookies or passwords are read or saved).
            </span>
          </label>
        </div>
      )}

      {guideOpen && guide && (
        <div className="rounded border border-outline-variant bg-surface-container-lowest p-2.5 flex flex-col gap-1.5 text-[10px]">
          <span className="font-label font-semibold text-on-surface">
            Start Chrome/Chromium bound to loopback only ({guide.loopbackHost}:{guide.defaultPort})
          </span>
          <div className="space-y-1 font-mono text-on-surface-variant break-all">
            <div><strong className="text-on-surface">Windows:</strong> {guide.windowsPowerShell}</div>
            <div><strong className="text-on-surface">macOS:</strong> {guide.macOS}</div>
            <div><strong className="text-on-surface">Linux:</strong> {guide.linux}</div>
          </div>
        </div>
      )}

      {connected && (
        <div className="flex flex-col gap-2">
          <div className="rounded bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 flex flex-col gap-0.5">
            <span className="font-mono text-[10px] text-on-surface-variant">
              Active Tab ({status?.tabCount ?? 0} total)
            </span>
            <span className="font-body text-[12px] font-medium text-on-surface truncate">
              {status?.activeTabTitle || 'Untitled tab'}
            </span>
            <span className="font-mono text-[10px] text-secondary truncate">
              {status?.activeTabUrl || ''}
            </span>
          </div>

          {status && status.tabs.length > 0 && (
            <div className="flex flex-col gap-1 max-h-32 overflow-y-auto pr-0.5">
              {status.tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`flex items-center justify-between gap-2 rounded border px-2 py-1 text-[11px] ${
                    tab.active
                      ? 'border-primary/50 bg-primary/5'
                      : 'border-outline-variant bg-surface-container-lowest'
                  }`}
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSwitchTab(tab.id)}
                    className="min-w-0 flex-1 text-left truncate font-body text-on-surface hover:text-primary cursor-pointer"
                    title={tab.url}
                  >
                    {tab.title || tab.url || tab.id}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCloseTab(tab.id)}
                    className="font-mono text-[10px] text-on-surface-variant hover:text-error cursor-pointer shrink-0"
                    title="Close authorized tab"
                  >
                    Close
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTaskLabel && (
        <div className="rounded border border-primary/30 bg-primary/5 px-2.5 py-1.5 flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-body text-[11px] text-on-surface truncate">
              {activeTaskLabel}
            </span>
            {activeTaskId && (
              <button
                type="button"
                onClick={() => void cancelBrowserBatch(activeTaskId)}
                className="font-mono text-[10px] text-error hover:underline cursor-pointer shrink-0"
              >
                Cancel
              </button>
            )}
          </div>
          <div className="w-full h-1.5 rounded bg-surface-container-lowest overflow-hidden">
            <div
              className="h-full bg-primary transition-all duration-200"
              style={{ width: `${Math.max(0, Math.min(100, activeProgressPct))}%` }}
            />
          </div>
        </div>
      )}

      {lastEvent && connected && !error && (
        <span className="font-mono text-[10px] text-on-surface-variant truncate">
          Event: {lastEvent.type}
          {lastEvent.url ? ` · ${lastEvent.url}` : lastEvent.message ? ` · ${lastEvent.message}` : ''}
        </span>
      )}

      {error && (
        <p role="alert" className="font-body text-[11px] text-error break-words">
          {error}
        </p>
      )}
    </div>
  );
};
