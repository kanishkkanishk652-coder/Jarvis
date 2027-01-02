import { useEffect, useState } from 'react';
import { getWebAuthHeaders } from './firebase';

export function isProtectedJarvisMediaUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return false;
  if (trimmed.startsWith('/api/media/') || trimmed.startsWith('/api/studio/')) {
    return true;
  }
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://jarvis.local';
    const parsed = new URL(trimmed, base);
    if (typeof window !== 'undefined' && parsed.origin !== window.location.origin) {
      return false;
    }
    return parsed.pathname.startsWith('/api/media/') || parsed.pathname.startsWith('/api/studio/');
  } catch {
    return false;
  }
}

export interface MediaLoadSnapshot {
  src: string | null;
  loading: boolean;
  error: string | null;
  isProtected: boolean;
}

export interface AuthenticatedMediaDeps {
  fetchFn: typeof fetch;
  getHeaders: () => Promise<Record<string, string>>;
  createObjectUrl: (blob: Blob) => string;
  revokeObjectUrl: (url: string) => void;
}

const defaultDeps: AuthenticatedMediaDeps = {
  fetchFn: (...args) => fetch(...args),
  getHeaders: () => getWebAuthHeaders(),
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
};

interface CacheEntry {
  url: string;
  refCount: number;
  blobUrl: string | null;
  loading: boolean;
  error: string | null;
  controller: AbortController | null;
  listeners: Set<(snap: MediaLoadSnapshot) => void>;
}

function formatMediaHttpError(status: number): string {
  if (status === 401 || status === 403) {
    return 'Authentication required or expired for this media asset. Sign in again to reload.';
  }
  if (status === 404) {
    return 'Media asset is no longer available on the server.';
  }
  return `Unable to load media (HTTP ${status}).`;
}

export class AuthenticatedMediaCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly deps: AuthenticatedMediaDeps;

  constructor(deps: Partial<AuthenticatedMediaDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  private emit(entry: CacheEntry): void {
    const snap: MediaLoadSnapshot = {
      src: entry.blobUrl,
      loading: entry.loading,
      error: entry.error,
      isProtected: true,
    };
    for (const listener of entry.listeners) {
      listener(snap);
    }
  }

  acquire(
    rawUrl: string,
    listener: (snap: MediaLoadSnapshot) => void
  ): () => void {
    const url = rawUrl.trim();
    if (!isProtectedJarvisMediaUrl(url)) {
      listener({
        src: url || null,
        loading: false,
        error: null,
        isProtected: false,
      });
      return () => {};
    }

    let entry = this.entries.get(url);
    if (!entry) {
      entry = {
        url,
        refCount: 0,
        blobUrl: null,
        loading: true,
        error: null,
        controller: new AbortController(),
        listeners: new Set(),
      };
      this.entries.set(url, entry);
      void this.startFetch(entry);
    } else if (entry.error && !entry.loading && entry.refCount === 0) {
      entry.error = null;
      entry.loading = true;
      entry.controller = new AbortController();
      void this.startFetch(entry);
    }

    entry.refCount += 1;
    entry.listeners.add(listener);
    listener({
      src: entry.blobUrl,
      loading: entry.loading,
      error: entry.error,
      isProtected: true,
    });

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.entries.get(url);
      if (!current) return;
      current.listeners.delete(listener);
      current.refCount = Math.max(0, current.refCount - 1);
      if (current.refCount === 0) {
        current.controller?.abort();
        current.controller = null;
        if (current.blobUrl) {
          try {
            this.deps.revokeObjectUrl(current.blobUrl);
          } catch {
            // ignore revoke errors
          }
          current.blobUrl = null;
        }
        this.entries.delete(url);
      }
    };
  }

  private async startFetch(entry: CacheEntry): Promise<void> {
    const controller = entry.controller;
    if (!controller) return;
    try {
      const headers = await this.deps.getHeaders();
      if (controller.signal.aborted || entry.refCount === 0) return;

      const res = await this.deps.fetchFn(entry.url, {
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
      if (controller.signal.aborted || entry.refCount === 0) return;

      if (!res.ok) {
        entry.loading = false;
        entry.error = formatMediaHttpError(res.status);
        this.emit(entry);
        return;
      }

      const blob = await res.blob();
      if (controller.signal.aborted || entry.refCount === 0) return;

      const objectUrl = this.deps.createObjectUrl(blob);
      if (controller.signal.aborted || entry.refCount === 0) {
        try {
          this.deps.revokeObjectUrl(objectUrl);
        } catch {
          // ignore revoke errors
        }
        return;
      }
      entry.blobUrl = objectUrl;
      entry.loading = false;
      entry.error = null;
      this.emit(entry);
    } catch (err) {
      if (controller.signal.aborted || entry.refCount === 0) return;
      entry.loading = false;
      entry.error = err instanceof Error ? err.message : 'Network error loading media.';
      this.emit(entry);
    }
  }

  getActiveEntryCount(): number {
    return this.entries.size;
  }

  revokeAll(): void {
    for (const [url, entry] of Array.from(this.entries.entries())) {
      entry.controller?.abort();
      entry.controller = null;
      if (entry.blobUrl) {
        try {
          this.deps.revokeObjectUrl(entry.blobUrl);
        } catch {
          // ignore revoke errors
        }
        entry.blobUrl = null;
      }
      entry.listeners.clear();
      entry.refCount = 0;
      this.entries.delete(url);
    }
  }
}

export const sharedMediaBlobCache = new AuthenticatedMediaCache();

export function useAuthenticatedMediaUrl(rawUrl: string | null | undefined): MediaLoadSnapshot {
  const normalized = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const protectedUrl = isProtectedJarvisMediaUrl(normalized);

  const [state, setState] = useState<MediaLoadSnapshot>(() => ({
    src: !protectedUrl && normalized ? normalized : null,
    loading: protectedUrl,
    error: null,
    isProtected: protectedUrl,
  }));

  useEffect(() => {
    if (!normalized) {
      setState({
        src: null,
        loading: false,
        error: null,
        isProtected: false,
      });
      return;
    }
    if (!protectedUrl) {
      setState({
        src: normalized,
        loading: false,
        error: null,
        isProtected: false,
      });
      return;
    }

    setState({
      src: null,
      loading: true,
      error: null,
      isProtected: true,
    });

    const release = sharedMediaBlobCache.acquire(normalized, (snap) => {
      setState(snap);
    });
    return () => {
      release();
    };
  }, [normalized, protectedUrl]);

  return state;
}

export interface DownloadMediaOptions {
  deps?: Partial<AuthenticatedMediaDeps>;
  triggerAnchorDownload?: (objectUrl: string, fileName: string) => void;
  revokeDelayMs?: number;
}

function defaultTriggerAnchorDownload(objectUrl: string, fileName: string): void {
  if (typeof document === 'undefined') return;
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = fileName || 'download';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export async function downloadAuthenticatedMedia(
  rawUrl: string,
  fileName: string,
  options: DownloadMediaOptions = {}
): Promise<void> {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!url) throw new Error('Missing media URL.');

  const deps: AuthenticatedMediaDeps = { ...defaultDeps, ...options.deps };
  const trigger = options.triggerAnchorDownload ?? defaultTriggerAnchorDownload;
  const revokeDelayMs = typeof options.revokeDelayMs === 'number' ? options.revokeDelayMs : 1000;

  if (!isProtectedJarvisMediaUrl(url)) {
    trigger(url, fileName);
    return;
  }

  const headers = await deps.getHeaders();
  const res = await deps.fetchFn(url, {
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    throw new Error(formatMediaHttpError(res.status));
  }

  const blob = await res.blob();
  const objectUrl = deps.createObjectUrl(blob);
  try {
    trigger(objectUrl, fileName);
  } finally {
    if (revokeDelayMs <= 0) {
      try {
        deps.revokeObjectUrl(objectUrl);
      } catch {
        // ignore revoke error
      }
    } else {
      setTimeout(() => {
        try {
          deps.revokeObjectUrl(objectUrl);
        } catch {
          // ignore revoke error
        }
      }, revokeDelayMs);
    }
  }
}
