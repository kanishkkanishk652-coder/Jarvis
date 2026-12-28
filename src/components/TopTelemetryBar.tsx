import { memo, useEffect, useRef, useState } from 'react';
import type { NotificationItem } from '../types/jarvis';
import { PWAInstallButton } from './PWAInstallButton';

interface TopTelemetryBarProps {
  latencyMs: number;
  cpuPercent: number;
  isBusy: boolean;
  aiConfigured: boolean;
  aiProvider: string | null;
  webSearchReady?: boolean;
  onOpenSetupModal: () => void;
  onOpenApiKeysModal?: () => void;
  onRunMorningRoutine: () => void;
  notifications: NotificationItem[];
  onMarkAllRead: () => void;
  onSelectNotification: (notif: NotificationItem) => void;
}

const PROVIDER_SHORT: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  ollama: 'Local AI',
};

export const TopTelemetryBar = memo(function TopTelemetryBar({
  latencyMs,
  cpuPercent,
  isBusy,
  aiConfigured,
  aiProvider,
  webSearchReady = true,
  onOpenSetupModal,
  onOpenApiKeysModal,
  onRunMorningRoutine,
  notifications,
  onMarkAllRead,
  onSelectNotification,
}: TopTelemetryBarProps) {
  const [clockLabel, setClockLabel] = useState(() => formatClock(new Date()));
  const [notifOpen, setNotifOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const interval = setInterval(() => {
      setClockLabel(formatClock(new Date()));
    }, 15000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!notifOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [notifOpen]);

  const unreadCount = notifications.filter((n) => !n.read).length;
  const providerLabel = aiProvider
    ? PROVIDER_SHORT[aiProvider] || aiProvider
    : 'Setup';

  return (
    <header className="border-b border-outline-variant bg-surface-container-lowest px-6 py-4 flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-center gap-6">
        <div>
          <h1 className="font-headline text-[20px] leading-[26px] font-semibold text-on-surface">
            Command Center
          </h1>
          <p className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-on-surface-variant tabular-nums">
            {clockLabel}
          </p>
        </div>

        <div className="hidden md:flex items-center gap-2 pl-6 border-l border-outline-variant">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-secondary-container text-on-secondary-container font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full bg-secondary" aria-hidden="true" />
            <span>Neural Link {latencyMs} ms</span>
          </span>
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-container text-on-surface-variant border border-outline-variant font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums whitespace-nowrap shrink-0">
            <span>CPU {cpuPercent}%</span>
          </span>
          <button
            type="button"
            onClick={onOpenApiKeysModal || onOpenSetupModal}
            title="Manage API Keys, text chat provider, and web search fallbacks"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              aiConfigured
                ? 'bg-surface-container text-primary border-primary/35 hover:border-primary'
                : 'bg-error-container/50 text-error border-error/40 hover:bg-error-container'
            }`}
          >
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              vpn_key
            </span>
            <span>{aiConfigured ? `AI: ${providerLabel}` : 'Add API Key'}</span>
          </button>
          {!webSearchReady && (
            <button
              type="button"
              onClick={onOpenApiKeysModal || onOpenSetupModal}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-tertiary/15 text-tertiary border border-tertiary/40 font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium hover:bg-tertiary/20 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                cloud_off
              </span>
              <span>Live Web Search: Offline / Needs API Key</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenSetupModal}
          aria-label="System Status & Setup"
          className="md:hidden inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-mono text-[11px] font-medium cursor-pointer"
        >
          <span className="material-symbols-outlined text-[15px] text-primary" aria-hidden="true">
            tune
          </span>
          <span>{aiConfigured ? providerLabel : 'Setup'}</span>
        </button>
        <PWAInstallButton
          variant="header"
          compactOnMobile
          onOpenLocalSetup={onOpenSetupModal}
        />
        <button
          id="quick-routine-btn"
          type="button"
          disabled={isBusy}
          onClick={onRunMorningRoutine}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-full bg-secondary-container text-on-secondary-container border border-secondary/30 font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 ease-out hover:bg-secondary hover:text-on-secondary disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            bolt
          </span>
          <span>Run morning routine</span>
        </button>

        <div className="relative" ref={popoverRef}>
          <button
            type="button"
            aria-label="Open notifications"
            aria-expanded={notifOpen}
            onClick={() => setNotifOpen((prev) => !prev)}
            className="relative inline-flex items-center justify-center w-10 h-10 rounded-full bg-surface-container-high text-on-surface border border-outline-variant transition-colors duration-100 ease-out hover:bg-surface-bright hover:text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              notifications
            </span>
            {unreadCount > 0 && (
              <span
                className="absolute top-2 right-2 w-2 h-2 rounded-full bg-primary"
                aria-hidden="true"
              />
            )}
          </button>

          {notifOpen && (
            <div
              role="dialog"
              aria-label="Notifications"
              className="absolute right-0 mt-2 w-80 rounded-xl bg-surface-container-low border border-outline-variant shadow-2xl p-4 z-40 flex flex-col gap-3"
            >
              <div className="flex items-center justify-between">
                <span className="font-title text-[14px] font-semibold text-on-surface">
                  Notifications
                </span>
                {unreadCount > 0 ? (
                  <button
                    type="button"
                    onClick={onMarkAllRead}
                    className="font-mono text-[11px] text-primary hover:underline cursor-pointer"
                  >
                    Mark all read
                  </button>
                ) : (
                  <span className="font-mono text-[11px] text-on-surface-variant">
                    All caught up
                  </span>
                )}
              </div>

              <div className="flex flex-col gap-2">
                {notifications.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onSelectNotification(item);
                      setNotifOpen(false);
                    }}
                    className={`text-left rounded-lg p-3 border transition-colors duration-100 cursor-pointer ${
                      item.read
                        ? 'bg-surface-container border-outline-variant opacity-75'
                        : 'bg-surface-container-high border-primary/40 hover:bg-surface-bright'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-label text-[13px] font-semibold text-on-surface">
                        {item.title}
                      </span>
                      <span className="font-mono text-[11px] text-on-surface-variant tabular-nums shrink-0">
                        {item.time}
                      </span>
                    </div>
                    <p className="font-body text-[12px] text-on-surface-variant mt-1">
                      {item.detail}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
});

function formatClock(date: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  const dayName = days[date.getDay()];
  const monthName = months[date.getMonth()];
  const dayNum = date.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${dayName}, ${monthName} ${dayNum} • ${hh}:${mm} Local`;
}
