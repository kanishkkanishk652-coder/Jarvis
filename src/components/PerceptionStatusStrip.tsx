import React, { useEffect, useState } from 'react';
import { getPerceptionStatus, resumePerceptionTask } from '../lib/desktopHands';
import type { PerceptionEvent, PerceptionStatusSnapshot } from '../types/jarvis';

interface PerceptionStatusStripProps {
  activeWindowFallback?: string | null;
  activeTabFallback?: string | null;
}

function formatSourceLabel(source: string): string {
  switch (source) {
    case 'browser_cdp':
    case 'browser_ax_tree':
      return 'Browser CDP';
    case 'windows_uia':
    case 'targeted_uia':
      return 'Windows UIA';
    case 'cached_uia':
      return 'Cached State';
    case 'recent_event':
      return 'Recent Event';
    case 'targeted_screenshot':
      return 'Targeted Shot';
    case 'ai_vision':
    case 'vision_fallback':
      return 'AI Vision';
    case 'bridge_input':
      return 'Input Event';
    case 'none':
    case '':
      return 'Standby';
    default:
      return source.replace(/_/g, ' ');
  }
}

export const PerceptionStatusStrip: React.FC<PerceptionStatusStripProps> = ({
  activeWindowFallback,
  activeTabFallback,
}) => {
  const [status, setStatus] = useState<PerceptionStatusSnapshot | null>(null);
  const [streamConnected, setStreamConnected] = useState(false);
  const [lastEvent, setLastEvent] = useState<PerceptionEvent | null>(null);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    void getPerceptionStatus().then((snap) => {
      if (mounted && snap) setStatus(snap);
    });
    if (typeof EventSource === 'undefined') return () => { mounted = false; };

    const es = new EventSource('/api/jarvis/hands/perception/events');
    es.onopen = () => {
      if (mounted) setStreamConnected(true);
    };
    es.onmessage = (msg) => {
      if (!mounted) return;
      try {
        const parsed = JSON.parse(msg.data) as {
          type: 'snapshot' | 'event';
          status?: PerceptionStatusSnapshot;
          event?: PerceptionEvent;
          events?: PerceptionEvent[];
        };
        if (parsed.status) setStatus(parsed.status);
        if (parsed.type === 'event' && parsed.event) {
          setLastEvent(parsed.event);
        } else if (parsed.type === 'snapshot' && Array.isArray(parsed.events) && parsed.events[0]) {
          setLastEvent(parsed.events[0]);
        }
      } catch {
        // ignore malformed SSE frame
      }
    };
    es.onerror = () => {
      if (mounted) setStreamConnected(false);
    };
    return () => {
      mounted = false;
      es.close();
    };
  }, []);

  const handleResume = async () => {
    if (!status?.pausedTaskId) return;
    setResuming(true);
    setResumeError(null);
    try {
      const res = await resumePerceptionTask(status.pausedTaskId);
      if (res.status) setStatus(res.status);
      if (!res.ok) setResumeError(res.error || 'Could not resume paused task.');
    } catch (err) {
      setResumeError(err instanceof Error ? err.message : 'Resume failed.');
    } finally {
      setResuming(false);
    }
  };

  const obsState = status?.taskObservationState || 'idle';
  const activeWin = status?.activeWindow || activeWindowFallback || '';
  const activeTab = status?.activeBrowserTab || activeTabFallback || '';
  const lastTimeLabel =
    status && status.lastObservationAtMs > 0
      ? new Date(status.lastObservationAtMs).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';

  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container/60 px-2.5 py-2 flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              status?.userTakeoverPaused
                ? 'bg-tertiary'
                : obsState === 'warning'
                  ? 'bg-error'
                  : streamConnected
                    ? 'bg-secondary'
                    : 'bg-outline'
            }`}
            aria-hidden="true"
          />
          <span className="font-label text-[11px] font-semibold text-on-surface">
            Perception
          </span>
          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface-variant">
            {formatSourceLabel(status?.lastObservationSource || 'none')}
          </span>
          <span className="font-mono text-[10px] uppercase text-on-surface-variant">
            {streamConnected ? (status?.streamState || 'active') : 'offline'}
          </span>
          {status?.visualFallbackRequired && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-tertiary/50 bg-tertiary/10 text-tertiary">
              Visual fallback
            </span>
          )}
        </div>

        <span className="font-mono text-[10px] text-on-surface-variant">
          {obsState.replace('_', ' ')} · {lastTimeLabel}
        </span>
      </div>

      {(activeWin || activeTab || lastEvent) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-on-surface-variant">
          {activeWin && (
            <span className="truncate max-w-[260px]" title={activeWin}>
              Win: <span className="text-on-surface">{activeWin}</span>
            </span>
          )}
          {activeTab && (
            <span className="truncate max-w-[260px]" title={activeTab}>
              Tab: <span className="text-secondary">{activeTab}</span>
            </span>
          )}
          {lastEvent && (
            <span className="truncate max-w-[240px]">
              Evt: {lastEvent.type}
            </span>
          )}
        </div>
      )}

      {status?.userTakeoverPaused && (
        <div className="rounded border border-tertiary/50 bg-tertiary/10 px-2 py-1.5 flex items-center justify-between gap-2 flex-wrap">
          <span className="font-body text-[11px] text-on-surface">
            {status.takeoverReason || 'Paused: human input detected.'}
          </span>
          {status.pausedTaskId && (
            <button
              type="button"
              disabled={resuming}
              onClick={() => void handleResume()}
              className="px-2 py-0.5 rounded bg-primary text-on-primary font-label text-[10px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer"
            >
              {resuming ? 'Resuming...' : 'Resume Task'}
            </button>
          )}
        </div>
      )}

      {status?.recentWarning && !status.userTakeoverPaused && (
        <span className="font-mono text-[10px] text-error truncate" title={status.recentWarning}>
          {status.recentWarning}
        </span>
      )}

      {resumeError && (
        <p role="alert" className="font-body text-[10px] text-error">
          {resumeError}
        </p>
      )}
    </div>
  );
};
