import { memo } from 'react';
import { Brain, LogOut, Menu, Shield, X } from 'lucide-react';
import type { NavSection } from '../types/jarvis';
import {
  JARVIS_NAV_ITEMS,
  NAV_GROUPS,
  NAV_GROUP_LABELS,
} from './navigation/navConfig';

interface MobileBottomNavProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenMore: () => void;
  unreadNotificationsCount: number;
  platform?: 'web' | 'windows' | 'android';
}

export const MobileBottomNav = memo(function MobileBottomNav({
  activeSection,
  onSelectSection,
  onOpenMore,
  unreadNotificationsCount,
  platform = 'web',
}: MobileBottomNavProps) {
  const isAndroid = platform === 'android';
  const primaryItems = JARVIS_NAV_ITEMS.filter((item) => item.primaryMobile);
  const secondaryActive = primaryItems.every((item) => item.id !== activeSection);

  return (
    <nav
      aria-label="Mobile navigation"
      className={`lg:hidden fixed bottom-0 inset-x-0 z-30 ${
        isAndroid ? 'h-[68px]' : 'h-16'
      } border-t border-outline-variant jarvis-glass grid grid-cols-5 px-1 pb-[env(safe-area-inset-bottom)]`}
    >
      {primaryItems.map((item) => {
        const Icon = item.icon;
        const active = activeSection === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectSection(item.id)}
            aria-current={active ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-0.5 min-h-[44px] cursor-pointer transition-colors ${
              active ? 'text-primary' : 'text-on-surface-variant'
            }`}
          >
            <Icon className="w-[19px] h-[19px]" strokeWidth={active ? 2.1 : 1.75} aria-hidden="true" />
            <span className="font-label text-[11px] font-medium whitespace-nowrap truncate max-w-full px-0.5">
              {item.shortLabel}
            </span>
          </button>
        );
      })}
      <button
        type="button"
        onClick={onOpenMore}
        aria-label="More destinations"
        className={`relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] cursor-pointer transition-colors ${
          secondaryActive ? 'text-primary' : 'text-on-surface-variant'
        }`}
      >
        <Menu className="w-[19px] h-[19px]" strokeWidth={secondaryActive ? 2.1 : 1.75} aria-hidden="true" />
        <span className="font-label text-[11px] font-medium whitespace-nowrap">
          More
        </span>
        {unreadNotificationsCount > 0 && (
          <span
            className="absolute top-2.5 right-4 w-1.5 h-1.5 rounded-full bg-primary"
            aria-hidden="true"
          />
        )}
      </button>
    </nav>
  );
});

interface MobileNavDrawerProps {
  open: boolean;
  onClose: () => void;
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  userName: string;
  userEmail: string;
  focusShield: boolean;
  onToggleFocusShield: () => void;
  memoryCount: number;
  unreadNotificationsCount: number;
  onOpenMemory: () => void;
  onSignOut: () => void;
}

export const MobileNavDrawer = memo(function MobileNavDrawer({
  open,
  onClose,
  activeSection,
  onSelectSection,
  userName,
  userEmail,
  focusShield,
  onToggleFocusShield,
  memoryCount,
  unreadNotificationsCount,
  onOpenMemory,
  onSignOut,
}: MobileNavDrawerProps) {
  if (!open) return null;

  return (
    <div
      className="lg:hidden fixed inset-0 z-50 flex"
      role="dialog"
      aria-modal="true"
      aria-label="Navigation menu"
    >
      <div
        className="fixed inset-0 bg-black/60"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative w-72 max-w-[85vw] h-full bg-surface-container-lowest border-r border-outline-variant flex flex-col justify-between p-4 z-10 overflow-y-auto">
        <div className="flex flex-col gap-5">
          <div className="flex items-center justify-between">
            <span className="font-title text-[16px] font-semibold text-on-surface">
              Jarvis
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close navigation menu"
              className="w-9 h-9 rounded-lg inline-flex items-center justify-center text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high cursor-pointer"
            >
              <X className="w-5 h-5" strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>

          <nav className="flex flex-col gap-4">
            {NAV_GROUPS.map((groupId) => {
              const items = JARVIS_NAV_ITEMS.filter((item) => item.group === groupId);
              return (
                <div key={groupId} className="flex flex-col gap-1">
                  <span className="px-2.5 pb-1 font-label text-[11px] font-medium text-on-surface-variant/80">
                    {NAV_GROUP_LABELS[groupId]}
                  </span>
                  {items.map((item) => {
                    const Icon = item.icon;
                    const active = activeSection === item.id;
                    const showCount = item.id === 'notifications' && unreadNotificationsCount > 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          onSelectSection(item.id);
                          onClose();
                        }}
                        className={`flex items-center justify-between px-3 min-h-[44px] rounded-lg text-left transition-colors cursor-pointer ${
                          active
                            ? 'bg-surface-container-high text-on-surface border border-outline-variant'
                            : 'text-on-surface-variant border border-transparent hover:bg-surface-container-low hover:text-on-surface'
                        }`}
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          <Icon
                            className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-primary' : ''}`}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          <span className="font-label text-[14px] font-medium truncate">
                            {item.label}
                          </span>
                        </span>
                        {showCount && (
                          <span className="font-mono text-[11px] tabular-nums text-primary">
                            {unreadNotificationsCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>

          <div className="pt-3 border-t border-outline-variant flex flex-col gap-1">
            <button
              type="button"
              onClick={() => {
                onOpenMemory();
                onClose();
              }}
              className="flex items-center justify-between px-3 min-h-[44px] rounded-lg text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface cursor-pointer"
            >
              <span className="flex items-center gap-3">
                <Brain className="w-[18px] h-[18px] text-tertiary" strokeWidth={1.75} aria-hidden="true" />
                <span className="font-label text-[14px] font-medium">Memory</span>
              </span>
              <span className="font-mono text-[11px] tabular-nums">{memoryCount}</span>
            </button>

            <button
              type="button"
              onClick={onToggleFocusShield}
              className="flex items-center justify-between px-3 min-h-[44px] rounded-lg text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface cursor-pointer"
            >
              <span className="flex items-center gap-3">
                <Shield className={`w-[18px] h-[18px] ${focusShield ? 'text-primary' : ''}`} strokeWidth={1.75} aria-hidden="true" />
                <span className="font-label text-[14px] font-medium">Focus Shield</span>
              </span>
              <span className="font-body text-[12px]">{focusShield ? 'Active' : 'Off'}</span>
            </button>
          </div>
        </div>

        <div className="pt-4 border-t border-outline-variant flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="font-label text-[13px] font-semibold text-on-surface truncate">
              {userName}
            </p>
            <p className="font-body text-[12px] text-on-surface-variant truncate">
              {userEmail || 'Signed in'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              onClose();
              onSignOut();
            }}
            aria-label="Sign out"
            className="w-10 h-10 rounded-lg inline-flex items-center justify-center text-on-surface-variant hover:text-error hover:bg-surface-container-high cursor-pointer shrink-0"
          >
            <LogOut className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
});
