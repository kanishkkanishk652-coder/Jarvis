/**
 * Stage M4.1 — Web Account-Switching & Deletion Preference Cleanup Helpers
 */

export const LEGACY_STUDIO_DRAFT_KEY = 'jarvis_video_studio_draft_v1';
export const STUDIO_DRAFT_PREFIX = 'jarvis_video_studio_draft_v2_';

export const USER_PREFERENCE_STORAGE_KEYS = [
  LEGACY_STUDIO_DRAFT_KEY,
  'jarvis_sidebar_collapsed',
  'jarvis_first_run_completed_v1',
  'jarvis_hands_run_policy_v1',
  'jarvis_hands_speed_v1',
  'jarvis_hands_saved_bridge_url_v2',
  'jarvis_hands_saved_bridge_v1',
] as const;

export const USER_SESSION_STORAGE_KEYS = [
  'jarvis_rolling_summary',
] as const;

export function safeUidStorageSuffix(uid?: string | null): string {
  const cleaned = typeof uid === 'string' ? uid.trim().replace(/[^a-zA-Z0-9._-]/g, '_') : '';
  return cleaned || 'local-dev-user';
}

export function getStudioDraftStorageKey(uid?: string | null): string {
  return `${STUDIO_DRAFT_PREFIX}${safeUidStorageSuffix(uid)}`;
}

export function shouldResetWorkspaceOnUidTransition(
  previousUid: string | null | undefined,
  nextUid: string | null | undefined
): boolean {
  const prev = typeof previousUid === 'string' ? previousUid.trim() : '';
  const next = typeof nextUid === 'string' ? nextUid.trim() : '';
  if (!prev) return false;
  return prev !== next;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export function clearWebAccountDeletionPreferences(
  uid?: string | null,
  storageOpts?: { local?: StorageLike; session?: StorageLike }
): string[] {
  const removed: string[] = [];
  const local =
    storageOpts?.local ??
    (typeof window !== 'undefined' ? window.localStorage : undefined);
  const session =
    storageOpts?.session ??
    (typeof window !== 'undefined' ? window.sessionStorage : undefined);

  const localKeys = [
    ...USER_PREFERENCE_STORAGE_KEYS,
    getStudioDraftStorageKey(uid),
    ...USER_SESSION_STORAGE_KEYS,
  ];

  if (local) {
    for (const k of localKeys) {
      try {
        local.removeItem(k);
        removed.push(k);
      } catch {
        // ignore storage errors
      }
    }
  }

  if (session) {
    for (const k of USER_SESSION_STORAGE_KEYS) {
      try {
        session.removeItem(k);
        removed.push(k);
      } catch {
        // ignore storage errors
      }
    }
  }

  return removed;
}
