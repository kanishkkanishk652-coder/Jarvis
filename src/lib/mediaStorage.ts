import {
  deleteObject,
  getDownloadURL,
  ref,
  uploadBytesResumable,
  type UploadTask,
} from 'firebase/storage';
import type {
  MediaAsset,
  MediaAssetKind,
  MediaAssetRole,
  VideoMetadata,
} from '../types/jarvis';
import { auth, configuredStorageBucket, storage } from './firebase';

export const MEDIA_UPLOAD_LIMITS = {
  videoCloudBytes: 250 * 1024 * 1024, // 250 MB Firebase Storage cap
  videoLocalBytes: 150 * 1024 * 1024, // 150 MB safe browser IndexedDB cap
  imageBytes: 20 * 1024 * 1024, // 20 MB
  subtitleBytes: 2 * 1024 * 1024, // 2 MB
  checksumMaxBytes: 32 * 1024 * 1024, // Compute SHA-256 up to 32 MB to keep RAM bounded
  storageFileNameMax: 120,
  displayFileNameMax: 240,
} as const;

export const SUPPORTED_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm'] as const;
export const SUPPORTED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'] as const;
export const SUPPORTED_SUBTITLE_EXTENSIONS = ['.srt', '.vtt'] as const;

export const SUPPORTED_MEDIA_ACCEPT = [
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.srt',
  '.vtt',
  'video/mp4',
  'video/quicktime',
  'video/x-m4v',
  'video/webm',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'text/vtt',
  'application/x-subrip',
].join(',');

const EXT_SPEC_MAP: Record<
  string,
  { kind: 'video' | 'image' | 'subtitle'; canonicalMime: string; allowedMimes: string[] }
> = {
  '.mp4': {
    kind: 'video',
    canonicalMime: 'video/mp4',
    allowedMimes: ['video/mp4', 'application/octet-stream', ''],
  },
  '.mov': {
    kind: 'video',
    canonicalMime: 'video/quicktime',
    allowedMimes: ['video/quicktime', 'video/mp4', 'application/octet-stream', ''],
  },
  '.m4v': {
    kind: 'video',
    canonicalMime: 'video/x-m4v',
    allowedMimes: ['video/x-m4v', 'video/mp4', 'application/octet-stream', ''],
  },
  '.webm': {
    kind: 'video',
    canonicalMime: 'video/webm',
    allowedMimes: ['video/webm', 'application/octet-stream', ''],
  },
  '.jpg': {
    kind: 'image',
    canonicalMime: 'image/jpeg',
    allowedMimes: ['image/jpeg', 'application/octet-stream', ''],
  },
  '.jpeg': {
    kind: 'image',
    canonicalMime: 'image/jpeg',
    allowedMimes: ['image/jpeg', 'application/octet-stream', ''],
  },
  '.png': {
    kind: 'image',
    canonicalMime: 'image/png',
    allowedMimes: ['image/png', 'application/octet-stream', ''],
  },
  '.webp': {
    kind: 'image',
    canonicalMime: 'image/webp',
    allowedMimes: ['image/webp', 'application/octet-stream', ''],
  },
  '.gif': {
    kind: 'image',
    canonicalMime: 'image/gif',
    allowedMimes: ['image/gif', 'application/octet-stream', ''],
  },
  '.srt': {
    kind: 'subtitle',
    canonicalMime: 'application/x-subrip',
    allowedMimes: ['application/x-subrip', 'text/plain', 'application/octet-stream', ''],
  },
  '.vtt': {
    kind: 'subtitle',
    canonicalMime: 'text/vtt',
    allowedMimes: ['text/vtt', 'text/plain', 'application/octet-stream', ''],
  },
};

export interface ValidatedMediaFile {
  ok: true;
  kind: MediaAssetKind;
  detectedType: 'video' | 'image' | 'subtitle';
  mimeType: string;
  extension: string;
  safeStorageName: string;
  displayFileName: string;
}

export interface RejectedMediaFile {
  ok: false;
  reason: string;
}

export function getFileExtension(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '');
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx).toLowerCase();
}

export function sanitizeStorageFileName(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '').replace(/\.\./g, '');
  const ext = getFileExtension(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const cleanStem = stem
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const safeStem = (cleanStem || 'media-file').slice(
    0,
    Math.max(12, MEDIA_UPLOAD_LIMITS.storageFileNameMax - ext.length)
  );
  return `${safeStem}${ext}`;
}

export function sanitizeDisplayFileName(fileName: string): string {
  const base = fileName
    .replace(/^.*[/\\]/, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return (base || 'Untitled media').slice(0, MEDIA_UPLOAD_LIMITS.displayFileNameMax);
}

export function resolveKindForRole(
  detectedType: 'video' | 'image' | 'subtitle',
  role: MediaAssetRole
): MediaAssetKind {
  if (role === 'thumbnail') return 'thumbnail';
  if (role === 'subtitle' || detectedType === 'subtitle') return 'subtitle';
  if (role === 'cover' || detectedType === 'image') return 'image';
  return 'video';
}

export function validateMediaFile(
  file: Pick<File, 'name' | 'type' | 'size'>,
  opts?: { target?: 'firebase_storage' | 'local_indexeddb'; role?: MediaAssetRole }
): ValidatedMediaFile | RejectedMediaFile {
  const target = opts?.target ?? 'firebase_storage';
  const role = opts?.role ?? 'original';
  const ext = getFileExtension(file.name);

  if (file.size <= 0) {
    return { ok: false, reason: 'File is empty (0 bytes) and cannot be uploaded.' };
  }

  if (ext === '.svg' || file.type === 'image/svg+xml') {
    return {
      ok: false,
      reason: 'SVG files are not allowed for security reasons. Upload PNG, JPG, WebP, or GIF instead.',
    };
  }

  const spec = EXT_SPEC_MAP[ext];
  if (!spec) {
    if (ext === '.avi' || ext === '.mkv' || ext === '.wmv' || ext === '.flv') {
      return {
        ok: false,
        reason: `${ext.toUpperCase()} is not supported by the browser preview/upload pipeline yet. Export as MP4, MOV, M4V, or WebM.`,
      };
    }
    return {
      ok: false,
      reason: `Unsupported file format (${ext || 'unknown'}). Supported: MP4, MOV, M4V, WebM, JPG, PNG, WebP, GIF, SRT, VTT.`,
    };
  }

  const reportedMime = (file.type || '').toLowerCase().trim();
  if (!spec.allowedMimes.includes(reportedMime)) {
    return {
      ok: false,
      reason: `File content type "${reportedMime}" does not match extension "${ext}".`,
    };
  }

  const maxBytes =
    spec.kind === 'video'
      ? target === 'local_indexeddb'
        ? MEDIA_UPLOAD_LIMITS.videoLocalBytes
        : MEDIA_UPLOAD_LIMITS.videoCloudBytes
      : spec.kind === 'image'
        ? MEDIA_UPLOAD_LIMITS.imageBytes
        : MEDIA_UPLOAD_LIMITS.subtitleBytes;

  if (file.size > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    return {
      ok: false,
      reason: `File exceeds the ${maxMb} MB ${spec.kind} limit for ${
        target === 'local_indexeddb' ? 'local browser storage' : 'cloud upload'
      }.`,
    };
  }

  if (role === 'subtitle' && spec.kind !== 'subtitle') {
    return {
      ok: false,
      reason: 'Subtitle attachments must be .srt or .vtt files.',
    };
  }
  if ((role === 'thumbnail' || role === 'cover') && spec.kind !== 'image') {
    return {
      ok: false,
      reason: 'Thumbnails and cover images must be JPG, PNG, WebP, or GIF files.',
    };
  }

  return {
    ok: true,
    kind: resolveKindForRole(spec.kind, role),
    detectedType: spec.kind,
    mimeType: spec.canonicalMime,
    extension: ext,
    safeStorageName: sanitizeStorageFileName(file.name),
    displayFileName: sanitizeDisplayFileName(file.name),
  };
}

export function makeMediaAssetId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `media-${Date.now()}-${rand}`;
}

export function buildMediaStoragePath(params: {
  userId: string;
  assetId: string;
  safeFileName: string;
  role: MediaAssetRole;
  parentAssetId?: string;
}): string {
  if (params.role !== 'original' && params.parentAssetId) {
    return `users/${params.userId}/media/derivatives/${params.parentAssetId}/${params.role}/${params.assetId}/${params.safeFileName}`;
  }
  return `users/${params.userId}/media/originals/${params.assetId}/${params.safeFileName}`;
}

export function buildLocalMediaKey(params: {
  userId: string;
  assetId: string;
  role: MediaAssetRole;
  parentAssetId?: string;
}): string {
  if (params.role !== 'original' && params.parentAssetId) {
    return `deriv::${params.userId}::${params.parentAssetId}::${params.role}::${params.assetId}`;
  }
  return `orig::${params.userId}::${params.assetId}`;
}

export interface ExtractedMediaMetadata {
  width?: number;
  height?: number;
  durationSec?: number;
  videoMetadata?: VideoMetadata;
}

export async function extractMediaMetadata(
  file: File,
  detectedType: 'video' | 'image' | 'subtitle'
): Promise<ExtractedMediaMetadata> {
  if (detectedType === 'subtitle') return {};
  if (typeof window === 'undefined' || typeof URL === 'undefined') return {};

  const objectUrl = URL.createObjectURL(file);
  try {
    if (detectedType === 'image') {
      return await new Promise<ExtractedMediaMetadata>((resolve) => {
        const img = new Image();
        const timer = window.setTimeout(() => resolve({}), 8000);
        img.onload = () => {
          window.clearTimeout(timer);
          resolve({
            width: img.naturalWidth || undefined,
            height: img.naturalHeight || undefined,
          });
        };
        img.onerror = () => {
          window.clearTimeout(timer);
          resolve({});
        };
        img.src = objectUrl;
      });
    }

    return await new Promise<ExtractedMediaMetadata>((resolve) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      const timer = window.setTimeout(() => resolve({}), 10000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        const w = video.videoWidth || undefined;
        const h = video.videoHeight || undefined;
        const d =
          Number.isFinite(video.duration) && video.duration >= 0
            ? Number(video.duration.toFixed(2))
            : undefined;
        let orientation: VideoMetadata['orientation'];
        let aspectRatio: string | undefined;
        if (w && h) {
          if (w === h) orientation = 'square';
          else orientation = w > h ? 'landscape' : 'portrait';
          const ratio = w / h;
          if (Math.abs(ratio - 9 / 16) < 0.08) aspectRatio = '9:16';
          else if (Math.abs(ratio - 16 / 9) < 0.08) aspectRatio = '16:9';
          else if (Math.abs(ratio - 1) < 0.08) aspectRatio = '1:1';
          else if (Math.abs(ratio - 4 / 5) < 0.08) aspectRatio = '4:5';
          else aspectRatio = `${ratio.toFixed(2)}:1`;
        }
        const ext = getFileExtension(file.name).replace('.', '').toUpperCase();
        const vm: VideoMetadata = {};
        if (w !== undefined) vm.width = w;
        if (h !== undefined) vm.height = h;
        if (d !== undefined) vm.durationSec = d;
        if (orientation) vm.orientation = orientation;
        if (aspectRatio) vm.aspectRatio = aspectRatio;
        if (ext) vm.fileFormat = ext;

        resolve({
          width: w,
          height: h,
          durationSec: d,
          videoMetadata: Object.keys(vm).length > 0 ? vm : undefined,
        });
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        resolve({});
      };
      video.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function computeFileChecksum(file: File): Promise<string | undefined> {
  if (
    file.size > MEDIA_UPLOAD_LIMITS.checksumMaxBytes ||
    typeof crypto === 'undefined' ||
    !crypto.subtle
  ) {
    return undefined;
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

export interface UploadProgressEvent {
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
}

export function parseFirebaseStorageError(err: unknown): {
  code: string;
  message: string;
  canOfferLocalFallback: boolean;
} {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err);

  switch (code) {
    case 'storage/canceled':
      return {
        code,
        message: 'Upload cancelled.',
        canOfferLocalFallback: false,
      };
    case 'storage/unauthorized':
      return {
        code,
        message:
          'Firebase Storage denied upload permission. Ensure Firebase Storage is enabled and storage.rules is deployed in the Firebase Console.',
        canOfferLocalFallback: true,
      };
    case 'storage/bucket-not-found':
    case 'storage/project-not-found':
      return {
        code,
        message:
          'Firebase Storage bucket was not found or is not enabled for this project yet.',
        canOfferLocalFallback: true,
      };
    case 'storage/quota-exceeded':
      return {
        code,
        message: 'Firebase Storage quota exceeded for this project.',
        canOfferLocalFallback: true,
      };
    case 'storage/retry-limit-exceeded':
      return {
        code,
        message:
          'Upload timed out or lost connection. Check your network and verify Storage CORS/rules.',
        canOfferLocalFallback: true,
      };
    case 'storage/unauthenticated':
      return {
        code,
        message: 'Sign in with Google to upload to Firebase Storage.',
        canOfferLocalFallback: true,
      };
    default:
      return {
        code: code || 'storage/error',
        message: rawMessage || 'Upload failed.',
        canOfferLocalFallback: true,
      };
  }
}

export function getFirebaseStorageBucketLabel(): string {
  return configuredStorageBucket || 'Not configured';
}

export interface StartedUploadHandle {
  assetId: string;
  cancel: () => void;
  promise: Promise<MediaAsset>;
}

export function startFirebaseMediaUpload(params: {
  file: File;
  userId: string;
  validated: ValidatedMediaFile;
  role: MediaAssetRole;
  parentAssetId?: string;
  workItemId?: string;
  onProgress: (p: UploadProgressEvent) => void;
}): StartedUploadHandle {
  const assetId = makeMediaAssetId();
  const isDerivative = params.role !== 'original' && Boolean(params.parentAssetId);
  const storagePath = buildMediaStoragePath({
    userId: params.userId,
    assetId,
    safeFileName: params.validated.safeStorageName,
    role: isDerivative ? params.role : 'original',
    parentAssetId: isDerivative ? params.parentAssetId : undefined,
  });

  let activeTask: UploadTask | null = null;
  let cancelled = false;

  const promise = (async (): Promise<MediaAsset> => {
    if (!auth.currentUser) {
      const err = new Error('Sign in with Google to upload to Firebase Storage.') as Error & {
        code?: string;
      };
      err.code = 'storage/unauthenticated';
      throw err;
    }

    const [meta, checksum] = await Promise.all([
      extractMediaMetadata(params.file, params.validated.detectedType),
      computeFileChecksum(params.file),
    ]);

    if (cancelled) {
      const err = new Error('Upload cancelled.') as Error & { code?: string };
      err.code = 'storage/canceled';
      throw err;
    }

    const storageRef = ref(storage, storagePath);
    activeTask = uploadBytesResumable(storageRef, params.file, {
      contentType: params.validated.mimeType,
      customMetadata: {
        assetId,
        role: isDerivative ? params.role : 'original',
        originalFileName: params.validated.displayFileName,
        ...(isDerivative && params.parentAssetId ? { parentAssetId: params.parentAssetId } : {}),
      },
    });

    await new Promise<void>((resolve, reject) => {
      activeTask!.on(
        'state_changed',
        (snapshot) => {
          const total = snapshot.totalBytes || params.file.size;
          const pct = total > 0 ? Math.min(100, Math.round((snapshot.bytesTransferred / total) * 100)) : 0;
          params.onProgress({
            bytesTransferred: snapshot.bytesTransferred,
            totalBytes: total,
            percent: pct,
          });
        },
        (error) => reject(error),
        () => resolve()
      );
    });

    const downloadUrl = await getDownloadURL(storageRef);
    const nowIso = new Date().toISOString();

    const asset: MediaAsset = {
      id: assetId,
      kind: params.validated.kind,
      storage: 'firebase_storage',
      assetRole: isDerivative ? params.role : 'original',
      fileName: params.validated.displayFileName,
      originalFileName: params.validated.displayFileName,
      mimeType: params.validated.mimeType,
      sizeBytes: params.file.size,
      storagePath,
      downloadUrl,
      isDerivative,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (isDerivative && params.parentAssetId) asset.sourceAssetId = params.parentAssetId;
    if (params.workItemId) asset.workItemId = params.workItemId;
    if (checksum) asset.checksum = checksum;
    if (meta.width !== undefined) asset.width = meta.width;
    if (meta.height !== undefined) asset.height = meta.height;
    if (meta.durationSec !== undefined) asset.durationSec = meta.durationSec;
    if (meta.videoMetadata) asset.videoMetadata = meta.videoMetadata;

    return asset;
  })();

  return {
    assetId,
    cancel: () => {
      cancelled = true;
      if (activeTask) {
        activeTask.cancel();
      }
    },
    promise,
  };
}

// IndexedDB local media store (used in Offline Local Mode or explicit user fallback)
const LOCAL_MEDIA_DB_NAME = 'jarvis_media_library_v1';
const LOCAL_MEDIA_STORE_NAME = 'blobs';
const LOCAL_MEDIA_DB_VERSION = 1;

interface StoredLocalMediaRecord {
  key: string;
  blob: Blob;
  mimeType: string;
  fileName: string;
  createdAt: number;
}

function openLocalMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }
    const req = window.indexedDB.open(LOCAL_MEDIA_DB_NAME, LOCAL_MEDIA_DB_VERSION);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains(LOCAL_MEDIA_STORE_NAME)) {
        idb.createObjectStore(LOCAL_MEDIA_STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open local media storage.'));
  });
}

export function startLocalMediaSave(params: {
  file: File;
  userId: string;
  validated: ValidatedMediaFile;
  role: MediaAssetRole;
  parentAssetId?: string;
  workItemId?: string;
  onProgress: (p: UploadProgressEvent) => void;
}): StartedUploadHandle {
  const assetId = makeMediaAssetId();
  const isDerivative = params.role !== 'original' && Boolean(params.parentAssetId);
  const localKey = buildLocalMediaKey({
    userId: params.userId,
    assetId,
    role: isDerivative ? params.role : 'original',
    parentAssetId: isDerivative ? params.parentAssetId : undefined,
  });

  let cancelled = false;

  const promise = (async (): Promise<MediaAsset> => {
    const [meta, checksum] = await Promise.all([
      extractMediaMetadata(params.file, params.validated.detectedType),
      computeFileChecksum(params.file),
    ]);

    // Real chunked read so progress and cancellation reflect actual I/O bytes.
    const totalBytes = params.file.size;
    const chunkSize = 1024 * 1024; // 1 MB chunks
    const parts: ArrayBuffer[] = [];
    let offset = 0;

    while (offset < totalBytes) {
      if (cancelled) {
        const err = new Error('Upload cancelled.') as Error & { code?: string };
        err.code = 'storage/canceled';
        throw err;
      }
      const end = Math.min(offset + chunkSize, totalBytes);
      const buf = await params.file.slice(offset, end).arrayBuffer();
      parts.push(buf);
      offset = end;
      params.onProgress({
        bytesTransferred: offset,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, Math.round((offset / totalBytes) * 100)) : 100,
      });
    }

    if (cancelled) {
      const err = new Error('Upload cancelled.') as Error & { code?: string };
      err.code = 'storage/canceled';
      throw err;
    }

    const blob = new Blob(parts, { type: params.validated.mimeType });
    const idb = await openLocalMediaDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(LOCAL_MEDIA_STORE_NAME, 'readwrite');
        const store = tx.objectStore(LOCAL_MEDIA_STORE_NAME);
        const rec: StoredLocalMediaRecord = {
          key: localKey,
          blob,
          mimeType: params.validated.mimeType,
          fileName: params.validated.displayFileName,
          createdAt: Date.now(),
        };
        store.put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to store file in browser IndexedDB.'));
        tx.onabort = () => reject(new Error('Local media save was aborted.'));
      });
    } finally {
      idb.close();
    }

    const nowIso = new Date().toISOString();
    const asset: MediaAsset = {
      id: assetId,
      kind: params.validated.kind,
      storage: 'local_indexeddb',
      assetRole: isDerivative ? params.role : 'original',
      fileName: params.validated.displayFileName,
      originalFileName: params.validated.displayFileName,
      mimeType: params.validated.mimeType,
      sizeBytes: params.file.size,
      localKey,
      isDerivative,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (isDerivative && params.parentAssetId) asset.sourceAssetId = params.parentAssetId;
    if (params.workItemId) asset.workItemId = params.workItemId;
    if (checksum) asset.checksum = checksum;
    if (meta.width !== undefined) asset.width = meta.width;
    if (meta.height !== undefined) asset.height = meta.height;
    if (meta.durationSec !== undefined) asset.durationSec = meta.durationSec;
    if (meta.videoMetadata) asset.videoMetadata = meta.videoMetadata;

    return asset;
  })();

  return {
    assetId,
    cancel: () => {
      cancelled = true;
    },
    promise,
  };
}

export async function getLocalMediaBlob(localKey: string): Promise<Blob | null> {
  if (!localKey) return null;
  const idb = await openLocalMediaDb().catch(() => null);
  if (!idb) return null;
  try {
    return await new Promise<Blob | null>((resolve) => {
      const tx = idb.transaction(LOCAL_MEDIA_STORE_NAME, 'readonly');
      const req = tx.objectStore(LOCAL_MEDIA_STORE_NAME).get(localKey);
      req.onsuccess = () => {
        const rec = req.result as StoredLocalMediaRecord | undefined;
        resolve(rec?.blob ?? null);
      };
      req.onerror = () => resolve(null);
    });
  } finally {
    idb.close();
  }
}

export async function deleteLocalMediaBlob(localKey: string): Promise<void> {
  if (!localKey) return;
  const idb = await openLocalMediaDb().catch(() => null);
  if (!idb) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = idb.transaction(LOCAL_MEDIA_STORE_NAME, 'readwrite');
      tx.objectStore(LOCAL_MEDIA_STORE_NAME).delete(localKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    idb.close();
  }
}

export async function deleteMediaAssetBinary(asset: MediaAsset): Promise<void> {
  if (asset.storage === 'firebase_storage' && asset.storagePath) {
    const storageRef = ref(storage, asset.storagePath);
    try {
      await deleteObject(storageRef);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      // If object is already missing, allow metadata cleanup to proceed.
      if (code !== 'storage/object-not-found') {
        throw err;
      }
    }
    return;
  }
  if (asset.storage === 'local_indexeddb' && asset.localKey) {
    await deleteLocalMediaBlob(asset.localKey);
  }
}
