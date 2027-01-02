import { memo, useEffect, useRef, useState } from 'react';
import { Bell, Menu, Play } from 'lucide-react';
import type { NavSection, NotificationItem } from '../types/jarvis';
import { NAV_ITEM_BY_ID } from './navigation/navConfig';
import { PWAInstallButton } from './PWAInstallButton';
import type { AppPlatform } from '../lib/appPlatform';

interface TopTelemetryBarProps {
  activeSection: NavSection;
  isBusy: boolean;
  aiConfigured: boolean;
  aiProvider: string | null;
  webSearchReady?: boolean;
  onOpenMobileMenu: () => void;
  onOpenSetupModal: () => void;
  onOpenApiKeysModal?: () => void;
  onOpenNotificationsPage: () => void;
  onRunMorningRoutine: () => void;
  notifications: NotificationItem[];
  onMarkAllRead: () => void;
  onSelectNotification: (notif: NotificationItem) => void;
  platform?: AppPlatform;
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
  activeSection,
  isBusy,
  aiConfigured,
  aiProvider,
  onOpenMobileMenu,
  onOpenSetupModal,
  onOpenApiKeysModal,
  onOpenNotificationsPage,
  onRunMorningRoutine,
  notifications,
  onMarkAllRead,
  onSelectNotification,
  platform = 'web',
}: TopTelemetryBarProps) {
  const isWindows = platform === 'windows';
  const isAndroid = platform === 'android';
  const [notifOpen, setNotifOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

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
  const activeItem = NAV_ITEM_BY_ID[activeSection];
  const providerLabel = aiProvider
    ? PROVIDER_SHORT[aiProvider] || aiProvider
    : 'Configure AI';

  return (
    <header
      className={`sticky top-0 z-30 ${
        isWindows ? 'h-12 px-4' : isAndroid ? 'h-14 px-3.5' : 'h-14 px-4 sm:px-6'
      } border-b border-outline-variant jarvis-glass flex items-center justify-between gap-4`}
    >
      {/* Left Zone: Mobile menu + section breadcrumb */}
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors shrink-0 cursor-pointer"
        >
          <Menu className="w-5 h-5" strokeWidth={1.75} aria-hidden="true" />
        </button>

        <h1 className="font-headline text-[16px] sm:text-[17px] font-semibold text-on-surface tracking-tight whitespace-nowrap truncate">
          {activeItem.label}
        </h1>
        {isWindows && (
          <span className="hidden sm:inline font-body text-[12px] text-on-surface-variant whitespace-nowrap">
            Windows Desktop
          </span>
        )}
      </div>

      {/* Right Zone: Quiet provider status + primary action + alerts */}
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        <button
          type="button"
          onClick={onOpenApiKeysModal || onOpenSetupModal}
          title="Manage AI providers and keys"
          className={`hidden sm:inline-flex items-center px-2.5 py-1.5 rounded-md font-label text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
            aiConfigured
              ? 'text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high'
              : 'text-error hover:bg-error-container/40'
          }`}
        >
          {aiConfigured ? `Model: ${providerLabel}` : 'Add API Key'}
        </button>

        {platform === 'web' && (
          <div className="hidden md:block">
            <PWAInstallButton
              variant="header"
              compactOnMobile
              onOpenLocalSetup={onOpenSetupModal}
            />
          </div>
        )}

        <button
          id="quick-routine-btn"
          type="button"
          disabled={isBusy}
          onClick={onRunMorningRoutine}
          className="inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold transition-opacity duration-150 hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          <Play className="w-3.5 h-3.5" strokeWidth={2.2} aria-hidden="true" />
          <span className="hidden sm:inline">Morning routine</span>
          <span className="sm:hidden">Run</span>
        </button>

        <div className="relative" ref={popoverRef}>
          <button
            type="button"
            aria-label="Open notifications"
            aria-expanded={notifOpen}
            onClick={() => setNotifOpen((prev) => !prev)}
            className="relative inline-flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high border border-transparent hover:border-outline-variant transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
          >
            <Bell className="w-[18px] h-[18px]" strokeWidth={1.75} aria-hidden="true" />
            {unreadCount > 0 && (
              <span
                className="absolute top-2 right-2 w-1.5 h-1.5 rounded-full bg-primary"
                aria-hidden="true"
              />
            )}
          </button>

          {notifOpen && (
            <div
              role="dialog"
              aria-label="Notifications"
              className="absolute right-0 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl bg-surface-container-low border border-outline-variant shadow-2xl p-3.5 z-40 flex flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-title text-[14px] font-semibold text-on-surface">
                  Notifications
                </span>
                <div className="flex items-center gap-3">
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      onClick={onMarkAllRead}
                      className="font-label text-[12px] text-primary hover:underline cursor-pointer whitespace-nowrap"
                    >
                      Mark read
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setNotifOpen(false);
                      onOpenNotificationsPage();
                    }}
                    className="font-label text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer whitespace-nowrap"
                  >
                    View all
                  </button>
                </div>
              </div>

              {notifications.length === 0 ? (
                <p className="py-6 text-center font-body text-[13px] text-on-surface-variant">
                  No recent notifications.
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-outline-variant max-h-72 overflow-y-auto">
                  {notifications.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectNotification(item);
                        setNotifOpen(false);
                      }}
                      className={`text-left py-2.5 px-1 transition-colors duration-150 cursor-pointer hover:bg-surface-container-high/50 rounded-md ${
                        item.read ? 'opacity-65' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-label text-[13px] font-medium text-on-surface truncate">
                          {item.title}
                        </span>
                        <span className="font-mono text-[11px] text-on-surface-variant tabular-nums shrink-0">
                          {item.time}
                        </span>
                      </div>
                      <p className="font-body text-[12px] text-on-surface-variant mt-0.5 line-clamp-2">
                        {item.detail}
                      </p>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
});
