import { memo } from 'react';
import type { NavSection } from '../types/jarvis';

interface LeftNavRailProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  focusShield: boolean;
  onToggleFocusShield: () => void;
  userName: string;
  userEmail: string;
  isLocalDev?: boolean;
  memoryCount: number;
  memoryLearningPaused: boolean;
  onOpenMemory: () => void;
  onSignOut: () => void;
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: string;
}> = [
  { id: 'neural-core', label: 'Neural Core', icon: 'blur_circular' },
  { id: 'desktop-hands', label: 'Desktop Hands', icon: 'pan_tool_alt' },
  { id: 'briefing', label: 'Briefing & Gmail', icon: 'calendar_today' },
  { id: 'website-studio', label: 'Voice Web Studio', icon: 'web' },
  { id: 'work-hub', label: 'Social Hub', icon: 'rocket_launch' },
  { id: 'voice-gesture-config', label: 'Voice & Gesture', icon: 'waving_hand' },
  { id: 'task-manager', label: 'Tasks', icon: 'task_alt' },
];

export const LeftNavRail = memo(function LeftNavRail({
  activeSection,
  onSelectSection,
  focusShield,
  onToggleFocusShield,
  userName,
  userEmail,
  isLocalDev = false,
  memoryCount,
  memoryLearningPaused,
  onOpenMemory,
  onSignOut,
}: LeftNavRailProps) {
  const initials = userName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('') || 'U';

  return (
    <aside className="min-h-screen w-16 sm:w-20 lg:w-52 shrink-0 bg-surface-container-lowest border-r border-outline-variant flex flex-col justify-between p-2.5 sm:p-4">
      <div className="flex flex-col gap-8">
        {/* Brand Emblem */}
        <div className="flex items-center gap-2 px-1 pt-1">
          <div className="w-9 h-9 rounded-full bg-surface-container-high border border-primary/40 flex items-center justify-center shrink-0">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle
                cx="12"
                cy="12"
                r="9"
                stroke="currentColor"
                strokeWidth="1.5"
                className="text-primary"
                strokeDasharray="42 14"
              />
              <circle
                cx="12"
                cy="12"
                r="4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                className="text-secondary"
              />
              <circle
                cx="12"
                cy="12"
                r="1.5"
                fill="currentColor"
                className="text-primary"
              />
            </svg>
          </div>
          <div className="hidden lg:flex flex-col min-w-0">
            <span className="font-title text-[16px] leading-[22px] font-semibold text-on-surface tracking-tight truncate">
              J.A.R.V.I.S.
            </span>
            <span
              className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium ${
                isLocalDev ? 'text-tertiary' : 'text-secondary'
              }`}
            >
              {isLocalDev ? 'Offline Local Mode' : 'Cloud Synced'}
            </span>
          </div>
        </div>

        {/* Navigation Links */}
        <nav aria-label="Primary" className="flex flex-col gap-1">
          {NAV_ITEMS.map((item) => {
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center gap-2 px-2 py-2 rounded-md text-left transition-colors duration-100 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
                  isActive
                    ? 'bg-surface-container-high text-primary border border-outline-variant'
                    : 'text-on-surface-variant border border-transparent hover:bg-surface-container-low hover:text-on-surface'
                }`}
              >
                <span
                  className="material-symbols-outlined text-[20px] shrink-0"
                  style={isActive ? { fontVariationSettings: "'FILL' 1" } : undefined}
                  aria-hidden="true"
                >
                  {item.icon}
                </span>
                <span className="hidden lg:inline font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold">
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="pt-3 -mt-4 border-t border-outline-variant/60">
          <button
            type="button"
            onClick={onOpenMemory}
            title={`Memory (${memoryCount} saved${memoryLearningPaused ? ', paused' : ''})`}
            aria-label={`Open Memory Manager (${memoryCount} saved${memoryLearningPaused ? ', learning paused' : ''})`}
            className="w-full flex items-center justify-between gap-2 px-2 py-2 rounded-md text-left text-on-surface-variant border border-transparent hover:bg-surface-container-low hover:text-on-surface transition-colors duration-100 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
          >
            <span className="flex items-center gap-2 min-w-0">
              <span
                className="material-symbols-outlined text-[20px] shrink-0 text-tertiary"
                aria-hidden="true"
              >
                psychology
              </span>
              <span className="hidden lg:inline font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold">
                Memory
              </span>
            </span>
            <span className="hidden lg:inline font-mono text-[11px] leading-[16px] text-on-surface-variant tabular-nums">
              {memoryLearningPaused ? 'Paused' : memoryCount}
            </span>
          </button>
        </div>
      </div>

      {/* Bottom Controls & User */}
      <div className="flex flex-col gap-4">
        <div className="hidden lg:flex items-center justify-between gap-2 p-2 rounded-lg bg-surface-container-low border border-outline-variant">
          <div className="flex flex-col">
            <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface">
              Focus Shield
            </span>
            <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-on-surface-variant">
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
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-100 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary ${
              focusShield ? 'bg-secondary' : 'bg-surface-container-highest'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 rounded-full transition-transform duration-100 ease-out ${
                focusShield
                  ? 'translate-x-5 bg-on-secondary'
                  : 'translate-x-0 bg-outline'
              }`}
            />
          </button>
        </div>

        <div className="flex lg:hidden justify-center">
          <button
            type="button"
            role="switch"
            aria-checked={focusShield}
            aria-label={`Focus Shield (${focusShield ? 'Active' : 'Off'})`}
            title={`Focus Shield: ${focusShield ? 'Active' : 'Off'}`}
            onClick={onToggleFocusShield}
            className={`w-10 h-10 rounded-lg border flex items-center justify-center transition-colors duration-100 cursor-pointer ${
              focusShield
                ? 'bg-secondary-container border-secondary/40 text-secondary'
                : 'bg-surface-container-low border-outline-variant text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              shield
            </span>
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-9 h-9 rounded-full bg-primary-container text-on-primary-container flex items-center justify-center shrink-0 font-headline text-[13px] font-semibold">
              {initials}
            </div>
            <div className="hidden lg:flex flex-col min-w-0">
              <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface truncate">
                {userName}
              </span>
              <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-on-surface-variant truncate">
                {userEmail}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onSignOut}
            aria-label="Sign out"
            title="Sign out"
            className="hidden lg:inline-flex items-center justify-center w-8 h-8 rounded-full text-on-surface-variant hover:text-primary hover:bg-surface-container-high transition-colors duration-100 cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              logout
            </span>
          </button>
        </div>
      </div>
    </aside>
  );
});
