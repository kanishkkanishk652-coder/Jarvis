import { memo } from 'react';
import {
  Brain,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Shield,
} from 'lucide-react';
import type { NavSection } from '../types/jarvis';
import {
  JARVIS_NAV_ITEMS,
  NAV_GROUPS,
  NAV_GROUP_LABELS,
} from './navigation/navConfig';
import type { AppPlatform } from '../lib/appPlatform';

interface LeftNavRailProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  focusShield: boolean;
  onToggleFocusShield: () => void;
  userName: string;
  userEmail: string;
  isLocalDev?: boolean;
  memoryCount: number;
  memoryLearningPaused: boolean;
  unreadNotificationsCount: number;
  onOpenMemory: () => void;
  onSignOut: () => void;
  platform?: AppPlatform;
}

export const LeftNavRail = memo(function LeftNavRail({
  activeSection,
  onSelectSection,
  collapsed,
  onToggleCollapse,
  focusShield,
  onToggleFocusShield,
  userName,
  userEmail,
  isLocalDev = false,
  memoryCount,
  memoryLearningPaused,
  unreadNotificationsCount,
  onOpenMemory,
  onSignOut,
  platform = 'web',
}: LeftNavRailProps) {
  const isWindows = platform === 'windows';
  const initials =
    userName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || 'U';

  return (
    <aside
      aria-label="Primary navigation"
      className={`hidden lg:flex flex-col justify-between sticky top-0 h-screen shrink-0 bg-surface-container-lowest border-r border-outline-variant transition-[width] duration-200 ease-out ${
        collapsed ? 'w-[72px] p-2.5' : isWindows ? 'w-[228px] p-2.5' : 'w-60 p-3.5'
      }`}
    >
      {/* Top Zone: Brand & Collapse */}
      <div className="flex flex-col gap-5 min-h-0 overflow-y-auto">
        <div
          className={`flex items-center ${
            collapsed ? 'flex-col gap-2 justify-center' : 'justify-between gap-2 px-1.5'
          } pt-1`}
        >
          <button
            type="button"
            onClick={() => onSelectSection('overview')}
            className="flex items-center gap-2.5 min-w-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary rounded-md"
            title="Jarvis Overview"
          >
            <div className="w-8 h-8 rounded-lg bg-surface-container-high border border-primary/40 flex items-center justify-center shrink-0">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle
                  cx="12"
                  cy="12"
                  r="8.5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  className="text-primary"
                  strokeDasharray="38 16"
                />
                <circle
                  cx="12"
                  cy="12"
                  r="3.2"
                  fill="currentColor"
                  className="text-primary"
                />
              </svg>
            </div>
            {!collapsed && (
              <span className="font-title text-[16px] leading-[20px] font-semibold tracking-tight text-on-surface whitespace-nowrap truncate">
                Jarvis
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="inline-flex items-center justify-center w-8 h-8 rounded-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors duration-150 shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
          >
            {collapsed ? (
              <PanelLeftOpen className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <PanelLeftClose className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Grouped Navigation */}
        <nav className="flex flex-col gap-5">
          {NAV_GROUPS.map((groupId) => {
            const items = JARVIS_NAV_ITEMS.filter((item) => item.group === groupId);
            return (
              <div key={groupId} className="flex flex-col gap-0.5">
                {!collapsed && (
                  <span className="px-2.5 pb-1.5 font-label text-[11px] font-medium text-on-surface-variant/80">
                    {NAV_GROUP_LABELS[groupId]}
                  </span>
                )}
                {items.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  const showCount = item.id === 'notifications' && unreadNotificationsCount > 0;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectSection(item.id)}
                      aria-current={isActive ? 'page' : undefined}
                      title={collapsed ? item.label : undefined}
                      className={`group relative flex items-center ${
                        collapsed ? 'justify-center px-0' : 'justify-between px-2.5'
                      } ${isWindows ? 'h-8 rounded-md' : 'h-9 rounded-lg'} text-left transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
                        isActive
                          ? 'bg-surface-container-high text-on-surface border border-outline-variant'
                          : 'text-on-surface-variant border border-transparent hover:bg-surface-container-low hover:text-on-surface'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-[17px] h-[17px] shrink-0 ${
                            isActive ? 'text-primary' : 'text-on-surface-variant group-hover:text-on-surface'
                          }`}
                          strokeWidth={isActive ? 2 : 1.75}
                          aria-hidden="true"
                        />
                        {!collapsed && (
                          <span className="font-label text-[13px] font-medium truncate">
                            {item.label}
                          </span>
                        )}
                      </span>
                      {!collapsed && showCount && (
                        <span className="font-mono text-[11px] tabular-nums text-primary">
                          {unreadNotificationsCount}
                        </span>
                      )}
                      {collapsed && showCount && (
                        <span
                          className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-primary"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>

        {/* Memory Shortcut */}
        <div className="pt-3 border-t border-outline-variant">
          <button
            type="button"
            onClick={onOpenMemory}
            title={`Memory (${memoryCount} saved${memoryLearningPaused ? ', paused' : ''})`}
            aria-label={`Open Memory (${memoryCount} saved${memoryLearningPaused ? ', learning paused' : ''})`}
            className={`w-full flex items-center ${
              collapsed ? 'justify-center px-0' : 'justify-between px-2.5'
            } h-9 rounded-lg text-left text-on-surface-variant border border-transparent hover:bg-surface-container-low hover:text-on-surface transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary`}
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <Brain className="w-[17px] h-[17px] shrink-0 text-tertiary" strokeWidth={1.75} aria-hidden="true" />
              {!collapsed && (
                <span className="font-label text-[13px] font-medium truncate">
                  Memory
                </span>
              )}
            </span>
            {!collapsed && (
              <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                {memoryLearningPaused ? 'Paused' : memoryCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Bottom Zone: Focus Shield & Account */}
      <div className="flex flex-col gap-3 pt-3 border-t border-outline-variant shrink-0">
        {!collapsed ? (
          <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface-container-low border border-outline-variant">
            <div className="min-w-0">
              <span className="block font-label text-[12px] font-medium text-on-surface">
                Focus Shield
              </span>
              <span className="block font-body text-[11px] text-on-surface-variant">
                {focusShield ? 'Active' : 'Off'}
              </span>
            </div>
            <button
              id="focus-shield-toggle"
              type="button"
              role="switch"
              aria-checked={focusShield}
              aria-label="Focus Shield"
              onClick={onToggleFocusShield}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border border-transparent transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary ${
                focusShield ? 'bg-secondary' : 'bg-surface-container-highest'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full transition-transform duration-150 mt-px ${
                  focusShield
                    ? 'translate-x-4 bg-on-secondary'
                    : 'translate-x-0.5 bg-on-surface-variant'
                }`}
              />
            </button>
          </div>
        ) : (
          <div className="flex justify-center">
            <button
              type="button"
              role="switch"
              aria-checked={focusShield}
              aria-label={`Focus Shield (${focusShield ? 'Active' : 'Off'})`}
              title={`Focus Shield: ${focusShield ? 'Active' : 'Off'}`}
              onClick={onToggleFocusShield}
              className={`w-9 h-9 rounded-lg border flex items-center justify-center transition-colors duration-150 cursor-pointer ${
                focusShield
                  ? 'bg-secondary/15 border-secondary/45 text-secondary'
                  : 'bg-surface-container-low border-outline-variant text-on-surface-variant'
              }`}
            >
              <Shield className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className={`flex items-center ${collapsed ? 'justify-center' : 'justify-between px-1.5'} gap-2`}>
          <button
            type="button"
            onClick={() => onSelectSection('settings')}
            title="Account & Settings"
            className="flex items-center gap-2.5 min-w-0 text-left cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-primary"
          >
            <div className="w-8 h-8 rounded-full bg-primary-container text-on-primary-container border border-primary/30 flex items-center justify-center shrink-0 font-headline text-[12px] font-semibold">
              {initials}
            </div>
            {!collapsed && (
              <div className="flex flex-col min-w-0">
                <span className="font-label text-[12px] font-semibold text-on-surface truncate">
                  {userName}
                </span>
                <span className="font-body text-[11px] text-on-surface-variant truncate">
                  {isLocalDev ? 'Local mode' : userEmail || (isWindows ? 'Windows Desktop' : 'Signed in')}
                </span>
              </div>
            )}
          </button>

          {!collapsed && (
            <button
              type="button"
              onClick={onSignOut}
              aria-label="Sign out"
              title="Sign out"
              className="inline-flex items-center justify-center w-8 h-8 rounded-md text-on-surface-variant hover:text-error hover:bg-surface-container-high transition-colors duration-150 cursor-pointer shrink-0"
            >
              <LogOut className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
});
