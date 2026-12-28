import type { SocialPlatform, WorkPlatform, WorkStatus } from '../../types/jarvis';

export type SocialSectionId =
  | 'dashboard'
  | 'accounts'
  | 'studio'
  | 'video-upload'
  | 'media-library'
  | 'calendar'
  | 'queue'
  | 'history'
  | 'analytics'
  | 'settings';

export interface SocialSectionDef {
  id: SocialSectionId;
  label: string;
  shortLabel: string;
  icon: string;
  description: string;
}

export const SOCIAL_SECTIONS: readonly SocialSectionDef[] = [
  {
    id: 'dashboard',
    label: 'Social Dashboard',
    shortLabel: 'Dashboard',
    icon: 'space_dashboard',
    description: 'Overview of your content items, statuses, and activity.',
  },
  {
    id: 'accounts',
    label: 'Connected Accounts',
    shortLabel: 'Accounts',
    icon: 'link',
    description: 'Connection status and API setup requirements per platform.',
  },
  {
    id: 'studio',
    label: 'AI Creator Studio',
    shortLabel: 'Studio',
    icon: 'auto_awesome',
    description: 'Draft, edit, copy, push to Tasks, and send to Gmail Drafts.',
  },
  {
    id: 'video-upload',
    label: 'Video Upload',
    shortLabel: 'Video',
    icon: 'video_file',
    description: 'Upload finished videos, images, thumbnails, covers, and subtitles with original preservation.',
  },
  {
    id: 'media-library',
    label: 'Media Library',
    shortLabel: 'Media',
    icon: 'perm_media',
    description: 'Search, preview, rename, inspect relationships, and manage uploaded media assets.',
  },
  {
    id: 'calendar',
    label: 'Content Calendar',
    shortLabel: 'Calendar',
    icon: 'calendar_month',
    description: 'Schedule overview for items with scheduled or published dates.',
  },
  {
    id: 'queue',
    label: 'Publishing Queue',
    shortLabel: 'Queue',
    icon: 'schedule_send',
    description: 'Ready-for-approval items and pending publishing jobs.',
  },
  {
    id: 'history',
    label: 'Publishing History',
    shortLabel: 'History',
    icon: 'history',
    description: 'Published items and completed or failed publishing jobs.',
  },
  {
    id: 'analytics',
    label: 'Analytics',
    shortLabel: 'Analytics',
    icon: 'insights',
    description: 'Performance snapshots once platform integrations are connected.',
  },
  {
    id: 'settings',
    label: 'Settings',
    shortLabel: 'Settings',
    icon: 'tune',
    description: 'Social hub defaults, storage status, and integration readiness.',
  },
] as const;

export interface SocialPlatformMeta {
  id: WorkPlatform;
  label: string;
  shortLabel: string;
  icon: string;
  tone: string;
  formats: string[];
  launchLabel?: string;
  launchUrl?: string;
  setupNote?: string;
  requirements?: string;
}

export const SOCIAL_PLATFORM_META: Record<WorkPlatform, SocialPlatformMeta> = {
  instagram: {
    id: 'instagram',
    label: 'Instagram',
    shortLabel: 'IG',
    icon: 'photo_camera',
    tone: 'text-tertiary',
    formats: ['Reel', 'Carousel', 'Post', 'Story'],
    launchLabel: 'Open Instagram',
    launchUrl: 'https://www.instagram.com/',
    setupNote: 'Meta Business / Graph API OAuth required',
    requirements: 'Instagram Professional account linked to a Facebook Page.',
  },
  youtube: {
    id: 'youtube',
    label: 'YouTube',
    shortLabel: 'YT',
    icon: 'smart_display',
    tone: 'text-error',
    formats: ['Long-form Video', 'YouTube Short', 'Live Stream'],
    launchLabel: 'YouTube Studio',
    launchUrl: 'https://studio.youtube.com/',
    setupNote: 'YouTube Data API v3 OAuth scope required',
    requirements: 'Google Cloud OAuth consent for youtube.upload and readonly scopes.',
  },
  facebook: {
    id: 'facebook',
    label: 'Facebook',
    shortLabel: 'FB',
    icon: 'public',
    tone: 'text-tertiary',
    formats: ['Reel', 'Post', 'Video', 'Story'],
    launchLabel: 'Open Facebook',
    launchUrl: 'https://www.facebook.com/',
    setupNote: 'Meta Graph API Page access required',
    requirements: 'Meta App review with pages_manage_posts permission.',
  },
  linkedin: {
    id: 'linkedin',
    label: 'LinkedIn',
    shortLabel: 'LI',
    icon: 'badge',
    tone: 'text-tertiary',
    formats: ['Post', 'Carousel', 'Article', 'Video'],
    launchLabel: 'Open LinkedIn',
    launchUrl: 'https://www.linkedin.com/',
    setupNote: 'LinkedIn Marketing / Share API OAuth required',
    requirements: 'Developer app with w_member_social or organization posting access.',
  },
  x: {
    id: 'x',
    label: 'X',
    shortLabel: 'X',
    icon: 'tag',
    tone: 'text-on-surface',
    formats: ['Post', 'Thread', 'Video'],
    launchLabel: 'Open X',
    launchUrl: 'https://x.com/',
    setupNote: 'X API v2 OAuth 2.0 credentials required',
    requirements: 'API tier supporting tweet.write and media upload endpoints.',
  },
  pinterest: {
    id: 'pinterest',
    label: 'Pinterest',
    shortLabel: 'PIN',
    icon: 'push_pin',
    tone: 'text-error',
    formats: ['Pin', 'Idea Pin', 'Video Pin'],
    launchLabel: 'Open Pinterest',
    launchUrl: 'https://www.pinterest.com/',
    setupNote: 'Pinterest API v5 OAuth required',
    requirements: 'Pinterest Business account with pins:write and boards:read scopes.',
  },
  threads: {
    id: 'threads',
    label: 'Threads',
    shortLabel: 'THR',
    icon: 'forum',
    tone: 'text-on-surface-variant',
    formats: ['Post', 'Thread', 'Video'],
    launchLabel: 'Open Threads',
    launchUrl: 'https://www.threads.net/',
    setupNote: 'Meta Threads API OAuth required',
    requirements: 'Threads app permissions for threads_content_publish.',
  },
  work: {
    id: 'work',
    label: 'Work',
    shortLabel: 'Work',
    icon: 'workspaces',
    tone: 'text-secondary',
    formats: ['Document', 'Campaign', 'Client Work', 'Build'],
  },
};

export const CONNECTABLE_PLATFORMS: readonly SocialPlatform[] = [
  'instagram',
  'youtube',
  'facebook',
  'linkedin',
  'x',
  'pinterest',
  'threads',
] as const;

export const WORK_STATUS_LABELS: Record<WorkStatus, string> = {
  idea: 'Idea',
  drafted: 'Drafted',
  ready: 'Ready for Approval',
  published: 'Published',
};

export function formatShortDate(iso?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
