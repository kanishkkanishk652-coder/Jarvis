import {
  Bell,
  Briefcase,
  LayoutDashboard,
  Mail,
  MessageSquare,
  Monitor,
  Settings,
  Share2,
  Smartphone,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { NavSection } from '../../types/jarvis';

export type NavGroupId = 'core' | 'operations' | 'system';

export interface NavItemConfig {
  id: NavSection;
  label: string;
  shortLabel: string;
  group: NavGroupId;
  icon: LucideIcon;
  description: string;
  primaryMobile?: boolean;
}

export const NAV_GROUP_LABELS: Record<NavGroupId, string> = {
  core: 'Core',
  operations: 'Operations',
  system: 'System',
};

export const JARVIS_NAV_ITEMS: readonly NavItemConfig[] = [
  {
    id: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    group: 'core',
    icon: LayoutDashboard,
    description: 'System status, connected devices, pending tasks, and quick actions.',
    primaryMobile: true,
  },
  {
    id: 'assistant',
    label: 'AI Assistant',
    shortLabel: 'Assistant',
    group: 'core',
    icon: MessageSquare,
    description: 'Unified chat, voice conversations, and assistant response controls.',
    primaryMobile: true,
  },
  {
    id: 'computer-control',
    label: 'Computer Control',
    shortLabel: 'Control',
    group: 'core',
    icon: Monitor,
    description: 'Desktop Hands, screen safety guard, live control, and recorded execution.',
    primaryMobile: true,
  },
  {
    id: 'devices',
    label: 'Devices',
    shortLabel: 'Devices',
    group: 'operations',
    icon: Smartphone,
    description: 'Manage registered Windows, Android, and Web devices and credentials.',
  },
  {
    id: 'social-studio',
    label: 'Social Studio',
    shortLabel: 'Social',
    group: 'operations',
    icon: Share2,
    description: 'Creator studio, video production, calendar, publishing approvals, and history.',
  },
  {
    id: 'workspace',
    label: 'Workspace',
    shortLabel: 'Workspace',
    group: 'operations',
    icon: Briefcase,
    description: 'Tasks, daily briefing, Gmail drafts, projects, and work items.',
    primaryMobile: true,
  },
  {
    id: 'communication',
    label: 'Communication',
    shortLabel: 'Inbox',
    group: 'operations',
    icon: Mail,
    description: 'Unified Gmail, Telegram Bot API, and WhatsApp Business inbox with send approvals.',
  },
  {
    id: 'automation',
    label: 'Automation',
    shortLabel: 'Automate',
    group: 'operations',
    icon: Workflow,
    description: 'Compiled skills library, learned workflows, and execution history.',
  },
  {
    id: 'notifications',
    label: 'Notifications',
    shortLabel: 'Alerts',
    group: 'system',
    icon: Bell,
    description: 'Notification history and read/unread triage across your workspace.',
  },
  {
    id: 'settings',
    label: 'Settings',
    shortLabel: 'Settings',
    group: 'system',
    icon: Settings,
    description: 'Account, AI providers, server connection, security, and preferences.',
  },
] as const;

export const NAV_ITEM_BY_ID: Record<NavSection, NavItemConfig> = JARVIS_NAV_ITEMS.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<NavSection, NavItemConfig>
);

export const NAV_GROUPS: readonly NavGroupId[] = ['core', 'operations', 'system'] as const;
