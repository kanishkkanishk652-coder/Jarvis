import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  getFirebaseStorageBucketLabel,
  MEDIA_UPLOAD_LIMITS,
  parseFirebaseStorageError,
  startFirebaseMediaUpload,
  startLocalMediaSave,
  SUPPORTED_MEDIA_ACCEPT,
  validateMediaFile,
  type StartedUploadHandle,
  type ValidatedMediaFile,
} from '../../lib/mediaStorage';
import type { MediaAsset, MediaAssetRole, WorkItem } from '../../types/jarvis';
import { formatFileSize } from './socialMeta';

interface MediaUploadPanelProps {
  userId?: string | null;
  isLocalDevUser?: boolean;
  items: WorkItem[];
  mediaAssets: MediaAsset[];
  initialParentAssetId?: string | null;
  initialRole?: MediaAssetRole;
  onAssetUploaded: (asset: MediaAsset) => Promise<void>;
  onOpenLibrary?: () => void;
}

type UploadQueueStatus = 'uploading' | 'saving_local' | 'completed' | 'failed' | 'cancelled' | 'rejected';

interface UploadQueueEntry {
  id: string;
  file?: File;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl?: string;
  detectedType?: 'video' | 'image' | 'subtitle';
  role: MediaAssetRole;
  parentAssetId?: string;
  workItemId?: string;
  target: 'firebase_storage' | 'local_indexeddb';
  status: UploadQueueStatus;
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
  error?: string;
  canOfferLocalFallback?: boolean;
  savedAsset?: MediaAsset;
  validated?: ValidatedMediaFile;
}

const ROLE_OPTIONS: Array<{ id: MediaAssetRole; label: string; hint: string }> = [
  { id: 'original', label: 'Original asset', hint: 'Immutable source file stored in /originals/' },
  { id: 'converted', label: 'Converted derivative', hint: 'Platform-ready export linked to an original' },
  { id: 'thumbnail', label: 'Thumbnail', hint: 'Video thumbnail image linked to an original' },
  { id: 'cover', label: 'Cover image', hint: 'Cover/poster image linked to an original' },
  { id: 'subtitle', label: 'Subtitle (.srt / .vtt)', hint: 'Captions file linked to an original' },
  { id: 'generated', label: 'Generated asset', hint: 'Edited/generated variant linked to an original' },
];

export function MediaUploadPanel({
  userId,
  isLocalDevUser = false,
  items,
  mediaAssets,
  initialParentAssetId,
  initialRole,
  onAssetUploaded,
  onOpenLibrary,
}: MediaUploadPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const handlesRef = useRef<Map<string, StartedUploadHandle>>(new Map());
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const [dragActive, setDragActive] = useState(false);
  const [role, setRole] = useState<MediaAssetRole>(initialRole ?? 'original');
  const [parentAssetId, setParentAssetId] = useState<string>(initialParentAssetId ?? '');
  const [workItemId, setWorkItemId] = useState<string>('');
  const [storageMode, setStorageMode] = useState<'firebase_storage' | 'local_indexeddb'>(
    isLocalDevUser ? 'local_indexeddb' : 'firebase_storage'
  );
  const [entries, setEntries] = useState<UploadQueueEntry[]>([]);

  useEffect(() => {
    if (isLocalDevUser) {
      setStorageMode('local_indexeddb');
    }
  }, [isLocalDevUser]);

  useEffect(() => {
    if (initialParentAssetId) {
      setParentAssetId(initialParentAssetId);
      setRole(initialRole && initialRole !== 'original' ? initialRole : 'thumbnail');
    }
  }, [initialParentAssetId, initialRole]);

  // Revoke object URLs and cancel any in-flight uploads on unmount
  useEffect(() => {
    const urls = previewUrlsRef.current;
    const handles = handlesRef.current;
    return () => {
      for (const h of handles.values()) {
        h.cancel();
      }
      handles.clear();
      for (const u of urls) {
        URL.revokeObjectURL(u);
      }
      urls.clear();
    };
  }, []);

  const originalAssets = useMemo(
    () =>
      mediaAssets.filter((a) => !a.isDerivative && (a.assetRole ?? 'original') === 'original'),
    [mediaAssets]
  );

  const selectedParentMissing = role !== 'original' && !parentAssetId;
  const bucketLabel = getFirebaseStorageBucketLabel();

  const updateEntry = useCallback(
    (id: string, patch: Partial<UploadQueueEntry>) => {
      setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, ...patch } : e)));
    },
    []
  );

  const runUpload = useCallback(
    async (
      entryId: string,
      file: File,
      validated: ValidatedMediaFile,
      target: 'firebase_storage' | 'local_indexeddb',
      effectiveRole: MediaAssetRole,
      effectiveParentId?: string,
      effectiveWorkItemId?: string
    ) => {
      const effectiveUid = userId || 'local-dev-user';
      updateEntry(entryId, {
        target,
        status: target === 'firebase_storage' ? 'uploading' : 'saving_local',
        bytesTransferred: 0,
        totalBytes: file.size,
        percent: 0,
        error: undefined,
        canOfferLocalFallback: false,
      });

      const handle =
        target === 'firebase_storage'
          ? startFirebaseMediaUpload({
              file,
              userId: effectiveUid,
              validated,
              role: effectiveRole,
              parentAssetId: effectiveParentId || undefined,
              workItemId: effectiveWorkItemId || undefined,
              onProgress: (p) => {
                updateEntry(entryId, {
                  bytesTransferred: p.bytesTransferred,
                  totalBytes: p.totalBytes,
                  percent: p.percent,
                });
              },
            })
          : startLocalMediaSave({
              file,
              userId: effectiveUid,
              validated,
              role: effectiveRole,
              parentAssetId: effectiveParentId || undefined,
              workItemId: effectiveWorkItemId || undefined,
              onProgress: (p) => {
                updateEntry(entryId, {
                  bytesTransferred: p.bytesTransferred,
                  totalBytes: p.totalBytes,
                  percent: p.percent,
                });
              },
            });

      handlesRef.current.set(entryId, handle);

      try {
        const savedAsset = await handle.promise;
        handlesRef.current.delete(entryId);
        await onAssetUploaded(savedAsset);
        updateEntry(entryId, {
          status: 'completed',
          bytesTransferred: file.size,
          totalBytes: file.size,
          percent: 100,
          savedAsset,
        });
      } catch (err) {
        handlesRef.current.delete(entryId);
        const parsed = parseFirebaseStorageError(err);
        if (parsed.code === 'storage/canceled') {
          updateEntry(entryId, {
            status: 'cancelled',
            error: 'Upload cancelled. No file was saved.',
            canOfferLocalFallback: false,
          });
        } else {
          updateEntry(entryId, {
            status: 'failed',
            error: parsed.message,
            canOfferLocalFallback:
              target === 'firebase_storage' && parsed.canOfferLocalFallback,
          });
        }
      }
    },
    [onAssetUploaded, updateEntry, userId]
  );

  const enqueueFiles = useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const effectiveRole: MediaAssetRole =
        role !== 'original' && parentAssetId ? role : 'original';

      for (const file of files) {
        const entryId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        if (role !== 'original' && !parentAssetId) {
          setEntries((prev) => [
            {
              id: entryId,
              fileName: file.name,
              mimeType: file.type || 'unknown',
              sizeBytes: file.size,
              role,
              target: storageMode,
              status: 'rejected',
              bytesTransferred: 0,
              totalBytes: file.size,
              percent: 0,
              error:
                'Select a parent original asset first when attaching a derivative (thumbnail, cover, subtitle, converted, or generated file).',
            },
            ...prev,
          ]);
          continue;
        }

        const validation = validateMediaFile(file, {
          target: storageMode,
          role: effectiveRole,
        });

        if (!validation.ok) {
          setEntries((prev) => [
            {
              id: entryId,
              fileName: file.name,
              mimeType: file.type || 'unknown',
              sizeBytes: file.size,
              role: effectiveRole,
              target: storageMode,
              status: 'rejected',
              bytesTransferred: 0,
              totalBytes: file.size,
              percent: 0,
              error: validation.reason,
            },
            ...prev,
          ]);
          continue;
        }

        let previewUrl: string | undefined;
        if (validation.detectedType === 'video' || validation.detectedType === 'image') {
          previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
        }

        const entry: UploadQueueEntry = {
          id: entryId,
          file,
          fileName: validation.displayFileName,
          mimeType: validation.mimeType,
          sizeBytes: file.size,
          previewUrl,
          detectedType: validation.detectedType,
          role: effectiveRole,
          parentAssetId: effectiveRole !== 'original' ? parentAssetId : undefined,
          workItemId: workItemId || undefined,
          target: storageMode,
          status: storageMode === 'firebase_storage' ? 'uploading' : 'saving_local',
          bytesTransferred: 0,
          totalBytes: file.size,
          percent: 0,
          validated: validation,
        };

        setEntries((prev) => [entry, ...prev]);
        void runUpload(
          entryId,
          file,
          validation,
          storageMode,
          effectiveRole,
          effectiveRole !== 'original' ? parentAssetId : undefined,
          workItemId || undefined
        );
      }
    },
    [parentAssetId, role, runUpload, storageMode, workItemId]
  );

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      enqueueFiles(e.target.files);
    }
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer?.files?.length) {
      enqueueFiles(e.dataTransfer.files);
    }
  };

  const handleCancel = (entryId: string) => {
    const handle = handlesRef.current.get(entryId);
    if (handle) {
      handle.cancel();
    }
  };

  const handleSaveLocally = (entry: UploadQueueEntry) => {
    if (!entry.file || !entry.validated) return;
    const localCheck = validateMediaFile(entry.file, {
      target: 'local_indexeddb',
      role: entry.role,
    });
    if (!localCheck.ok) {
      updateEntry(entry.id, {
        error: localCheck.reason,
        canOfferLocalFallback: false,
      });
      return;
    }
    void runUpload(
      entry.id,
      entry.file,
      localCheck,
      'local_indexeddb',
      entry.role,
      entry.parentAssetId,
      entry.workItemId
    );
  };

  const handleRemoveEntry = (entryId: string) => {
    const handle = handlesRef.current.get(entryId);
    if (handle) {
      handle.cancel();
      handlesRef.current.delete(entryId);
    }
    setEntries((prev) => {
      const target = prev.find((e) => e.id === entryId);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((e) => e.id !== entryId);
    });
  };

  const maxVideoMb = Math.round(
    (storageMode === 'local_indexeddb'
      ? MEDIA_UPLOAD_LIMITS.videoLocalBytes
      : MEDIA_UPLOAD_LIMITS.videoCloudBytes) /
      (1024 * 1024)
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Video &amp; Media Upload
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Upload finished videos, images, thumbnails, covers, or subtitles. Originals are stored separately and never overwritten.
          </p>
        </div>
        {onOpenLibrary && (
          <button
            type="button"
            onClick={onOpenLibrary}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              perm_media
            </span>
            <span>Open Media Library</span>
          </button>
        )}
      </div>

      {/* Upload target & relationship controls */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 rounded-lg bg-surface-container border border-outline-variant p-4">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="media-storage-target"
            className="font-mono text-[11px] uppercase tracking-wider text-outline"
          >
            Storage destination
          </label>
          <select
            id="media-storage-target"
            value={storageMode}
            onChange={(e) =>
              setStorageMode(e.target.value as 'firebase_storage' | 'local_indexeddb')
            }
            disabled={isLocalDevUser}
            className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary disabled:opacity-60"
          >
            {!isLocalDevUser && (
              <option value="firebase_storage">
                Firebase Storage ({bucketLabel})
              </option>
            )}
            <option value="local_indexeddb">
              Local Browser Storage (IndexedDB)
            </option>
          </select>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="media-asset-role"
            className="font-mono text-[11px] uppercase tracking-wider text-outline"
          >
            Asset role
          </label>
          <select
            id="media-asset-role"
            value={role}
            onChange={(e) => {
              const next = e.target.value as MediaAssetRole;
              setRole(next);
              if (next === 'original') setParentAssetId('');
            }}
            className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
          >
            {ROLE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="media-work-item"
            className="font-mono text-[11px] uppercase tracking-wider text-outline"
          >
            Link to content item (optional)
          </label>
          <select
            id="media-work-item"
            value={workItemId}
            onChange={(e) => setWorkItemId(e.target.value)}
            className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
          >
            <option value="">Unlinked</option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        </div>

        {role !== 'original' && (
          <div className="md:col-span-3 flex flex-col gap-1.5 pt-1 border-t border-outline-variant/60">
            <label
              htmlFor="media-parent-original"
              className="font-mono text-[11px] uppercase tracking-wider text-outline"
            >
              Parent original asset (required for derivatives)
            </label>
            {originalAssets.length === 0 ? (
              <p className="font-body text-[12px] text-primary">
                Upload an original asset first before attaching a {role}.
              </p>
            ) : (
              <select
                id="media-parent-original"
                value={parentAssetId}
                onChange={(e) => setParentAssetId(e.target.value)}
                className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
              >
                <option value="">Select original asset…</option>
                {originalAssets.map((orig) => (
                  <option key={orig.id} value={orig.id}>
                    {orig.fileName} ({orig.kind} · {formatFileSize(orig.sizeBytes)})
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      {/* Real drag-and-drop upload zone */}
      <div
        onDragOver={handleDragOver}
        onDragEnter={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-lg border border-dashed p-6 sm:p-8 flex flex-col items-center justify-center text-center gap-3 transition-colors ${
          dragActive
            ? 'bg-surface-container-high border-primary'
            : 'bg-surface-container border-outline-variant'
        }`}
      >
        <span
          className={`material-symbols-outlined text-[36px] ${
            dragActive ? 'text-primary' : 'text-on-surface-variant'
          }`}
          aria-hidden="true"
        >
          cloud_upload
        </span>
        <div className="max-w-lg">
          <p className="font-label text-[14px] font-semibold text-on-surface">
            Drag and drop videos, images, or subtitles here
          </p>
          <p className="font-body text-[12px] text-on-surface-variant mt-1">
            Supported: <span className="text-on-surface">MP4, MOV, M4V, WebM</span> (up to {maxVideoMb} MB) ·{' '}
            <span className="text-on-surface">JPG, PNG, WebP, GIF</span> (up to 20 MB) ·{' '}
            <span className="text-on-surface">SRT, VTT</span> (up to 2 MB).
          </p>
          <p className="font-mono text-[11px] text-outline mt-1">
            AVI, MKV, WMV, FLV, and SVG files are rejected for pipeline safety.
          </p>
        </div>

        <input
          ref={inputRef}
          type="file"
          multiple
          accept={SUPPORTED_MEDIA_ACCEPT}
          onChange={handleFileChange}
          className="sr-only"
          id="social-media-upload-input"
        />

        <button
          type="button"
          disabled={selectedParentMissing}
          onClick={() => inputRef.current?.click()}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-primary text-on-primary font-label text-[13px] font-semibold hover:opacity-90 disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            upload_file
          </span>
          <span>Select files</span>
        </button>

        {isLocalDevUser && (
          <p className="font-mono text-[11px] text-outline">
            Offline Local Mode active — files are stored directly in browser IndexedDB on this device.
          </p>
        )}
      </div>

      {/* Live upload queue with real progress, cancel, previews, and honest error states */}
      {entries.length > 0 && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="font-title text-[14px] font-semibold text-on-surface">
              Upload queue ({entries.length})
            </h4>
            <button
              type="button"
              onClick={() => {
                setEntries((prev) => {
                  const keep: UploadQueueEntry[] = [];
                  for (const e of prev) {
                    if (e.status === 'uploading' || e.status === 'saving_local') {
                      keep.push(e);
                    } else if (e.previewUrl) {
                      URL.revokeObjectURL(e.previewUrl);
                      previewUrlsRef.current.delete(e.previewUrl);
                    }
                  }
                  return keep;
                });
              }}
              className="font-label text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              Clear finished
            </button>
          </div>

          <div className="flex flex-col gap-3">
            {entries.map((entry) => {
              const active =
                entry.status === 'uploading' || entry.status === 'saving_local';
              const statusTone =
                entry.status === 'completed'
                  ? 'text-secondary'
                  : entry.status === 'failed' || entry.status === 'rejected'
                    ? 'text-error'
                    : entry.status === 'cancelled'
                      ? 'text-outline'
                      : 'text-primary';

              return (
                <div
                  key={entry.id}
                  className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-3"
                >
                  <div className="flex flex-col sm:flex-row gap-4">
                    {/* Instant real preview */}
                    {entry.previewUrl && entry.detectedType === 'video' && (
                      <video
                        src={entry.previewUrl}
                        controls
                        className="w-full sm:w-44 h-28 rounded-md bg-surface-container-lowest object-contain shrink-0"
                      />
                    )}
                    {entry.previewUrl && entry.detectedType === 'image' && (
                      <img
                        src={entry.previewUrl}
                        alt={entry.fileName}
                        className="w-full sm:w-44 h-28 rounded-md bg-surface-container-lowest object-cover shrink-0"
                      />
                    )}
                    {!entry.previewUrl && (
                      <div className="w-full sm:w-44 h-28 rounded-md bg-surface-container-lowest flex items-center justify-center shrink-0">
                        <span
                          className="material-symbols-outlined text-[28px] text-outline"
                          aria-hidden="true"
                        >
                          {entry.status === 'rejected' ? 'block' : 'subtitles'}
                        </span>
                      </div>
                    )}

                    {/* Info + progress */}
                    <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-label text-[13px] font-semibold text-on-surface truncate">
                            {entry.fileName}
                          </p>
                          <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                            {formatFileSize(entry.sizeBytes)} · {entry.mimeType} · Role: {entry.role}
                          </p>
                          <p className="font-mono text-[11px] text-outline">
                            Target:{' '}
                            {entry.target === 'firebase_storage'
                              ? 'Firebase Storage'
                              : 'Local IndexedDB'}
                          </p>
                        </div>
                        <span className={`font-mono text-[11px] shrink-0 ${statusTone}`}>
                          {entry.status === 'uploading'
                            ? `Uploading ${entry.percent}%`
                            : entry.status === 'saving_local'
                              ? `Saving locally ${entry.percent}%`
                              : entry.status === 'completed'
                                ? entry.target === 'firebase_storage'
                                  ? 'Uploaded'
                                  : 'Saved locally'
                                : entry.status === 'cancelled'
                                  ? 'Cancelled'
                                  : entry.status === 'rejected'
                                    ? 'Rejected'
                                    : 'Failed'}
                        </span>
                      </div>

                      {/* Real byte progress bar */}
                      {(active || entry.status === 'completed') && (
                        <div className="flex flex-col gap-1">
                          <div className="w-full h-1.5 rounded-full bg-surface-container-lowest overflow-hidden">
                            <div
                              className={`h-full transition-all duration-150 ${
                                entry.status === 'completed'
                                  ? 'bg-secondary'
                                  : 'bg-primary'
                              }`}
                              style={{ width: `${entry.percent}%` }}
                            />
                          </div>
                          <p className="font-mono text-[11px] text-outline tabular-nums">
                            {formatFileSize(entry.bytesTransferred)} /{' '}
                            {formatFileSize(entry.totalBytes)}
                          </p>
                        </div>
                      )}

                      {/* Extracted metadata upon completion */}
                      {entry.savedAsset && (
                        <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                          ID: {entry.savedAsset.id}
                          {entry.savedAsset.width && entry.savedAsset.height
                            ? ` · ${entry.savedAsset.width}×${entry.savedAsset.height}`
                            : ''}
                          {entry.savedAsset.durationSec !== undefined
                            ? ` · ${entry.savedAsset.durationSec.toFixed(1)}s`
                            : ''}
                          {entry.savedAsset.checksum
                            ? ` · SHA-256: ${entry.savedAsset.checksum.slice(0, 12)}…`
                            : ''}
                        </p>
                      )}

                      {entry.error && (
                        <p className="font-body text-[12px] text-error" role="alert">
                          {entry.error}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {active && (
                          <button
                            type="button"
                            onClick={() => handleCancel(entry.id)}
                            className="px-3 py-1 rounded-md bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-error hover:border-error cursor-pointer"
                          >
                            Cancel upload
                          </button>
                        )}
                        {entry.canOfferLocalFallback && entry.file && entry.validated && (
                          <button
                            type="button"
                            onClick={() => handleSaveLocally(entry)}
                            className="px-3 py-1 rounded-md bg-surface-container-high border border-primary font-label text-[11px] font-semibold text-primary hover:bg-surface-container-lowest cursor-pointer"
                          >
                            Save to Local Browser Library instead
                          </button>
                        )}
                        {!active && (
                          <button
                            type="button"
                            onClick={() => handleRemoveEntry(entry.id)}
                            className="px-2 py-1 font-label text-[11px] text-outline hover:text-on-surface cursor-pointer"
                          >
                            Dismiss
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
