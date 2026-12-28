import { useEffect, useMemo, useState } from 'react';
import { getLocalMediaBlob } from '../../lib/mediaStorage';
import type {
  MediaAsset,
  MediaAssetKind,
  MediaAssetRole,
  WorkItem,
} from '../../types/jarvis';
import { formatFileSize, formatShortDate } from './socialMeta';

interface SocialMediaLibraryProps {
  items: WorkItem[];
  mediaAssets: MediaAsset[];
  onRenameAsset?: (assetId: string, newFileName: string) => Promise<void>;
  onDeleteAsset?: (asset: MediaAsset) => Promise<void>;
  onAttachDerivative?: (parentAssetId: string, role?: MediaAssetRole) => void;
  onInspectVideo?: (asset: MediaAsset) => void;
  onOpenUpload?: () => void;
}

type TypeFilterId =
  | 'all'
  | MediaAssetKind
  | 'cover'
  | 'generated';

const TYPE_FILTERS: Array<{ id: TypeFilterId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'video', label: 'Videos' },
  { id: 'image', label: 'Images' },
  { id: 'thumbnail', label: 'Thumbnails' },
  { id: 'cover', label: 'Covers' },
  { id: 'subtitle', label: 'Subtitles' },
  { id: 'generated', label: 'Generated' },
  { id: 'audio', label: 'Audio' },
  { id: 'document', label: 'Documents' },
];

const ROLE_LABELS: Record<MediaAssetRole, string> = {
  original: 'Original',
  converted: 'Converted',
  thumbnail: 'Thumbnail',
  cover: 'Cover Image',
  subtitle: 'Subtitle',
  generated: 'Generated',
};

function useResolvedMediaUrl(asset: MediaAsset | null): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let created: string | null = null;

    if (!asset) {
      setBlobUrl(null);
      return;
    }

    if (asset.storage === 'firebase_storage' || asset.storage === 'external_url') {
      setBlobUrl(null);
      return;
    }

    if (asset.storage === 'local_indexeddb' && asset.localKey) {
      void getLocalMediaBlob(asset.localKey).then((blob) => {
        if (!active || !blob) return;
        created = URL.createObjectURL(blob);
        setBlobUrl(created);
      });
    }

    return () => {
      active = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [asset?.id, asset?.storage, asset?.localKey]);

  if (!asset) return null;
  if (asset.storage === 'firebase_storage' || asset.storage === 'external_url') {
    return asset.downloadUrl ?? null;
  }
  return blobUrl;
}

function MediaCardThumb({ asset }: { asset: MediaAsset }) {
  const url = useResolvedMediaUrl(
    asset.kind === 'image' || asset.kind === 'thumbnail' || asset.kind === 'video'
      ? asset
      : null
  );

  if ((asset.kind === 'image' || asset.kind === 'thumbnail') && url) {
    return (
      <img
        src={url}
        alt={asset.fileName}
        loading="lazy"
        className="w-full h-32 rounded-md bg-surface-container-lowest object-cover"
      />
    );
  }

  if (asset.kind === 'video' && url) {
    return (
      <div className="relative w-full h-32 rounded-md bg-surface-container-lowest overflow-hidden">
        <video
          src={url}
          preload="metadata"
          muted
          className="w-full h-full object-cover"
        />
        <span
          className="material-symbols-outlined text-[28px] text-on-surface/90 absolute inset-0 m-auto w-7 h-7 drop-shadow"
          aria-hidden="true"
        >
          play_circle
        </span>
      </div>
    );
  }

  const icon =
    asset.kind === 'video'
      ? 'movie'
      : asset.kind === 'subtitle'
        ? 'subtitles'
        : asset.kind === 'audio'
          ? 'graphic_eq'
          : asset.kind === 'image' || asset.kind === 'thumbnail'
            ? 'image'
            : 'description';

  return (
    <div className="w-full h-32 rounded-md bg-surface-container-lowest flex items-center justify-center">
      <span className="material-symbols-outlined text-[32px] text-outline" aria-hidden="true">
        {icon}
      </span>
    </div>
  );
}

export function SocialMediaLibrary({
  items,
  mediaAssets,
  onRenameAsset,
  onDeleteAsset,
  onAttachDerivative,
  onInspectVideo,
  onOpenUpload,
}: SocialMediaLibraryProps) {
  const [typeFilter, setTypeFilter] = useState<TypeFilterId>('all');
  const [roleFilter, setRoleFilter] = useState<'all' | 'original' | 'derivative'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [subtitlePreview, setSubtitlePreview] = useState<string | null>(null);

  const combinedAssets = useMemo(() => {
    const map = new Map<string, MediaAsset>();
    for (const asset of mediaAssets) {
      map.set(asset.id, asset);
    }
    for (const item of items) {
      for (const asset of item.mediaAssets ?? []) {
        if (!map.has(asset.id)) {
          map.set(asset.id, { ...asset, workItemId: asset.workItemId ?? item.id });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
      const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
      return tb - ta;
    });
  }, [items, mediaAssets]);

  const workItemTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) map.set(item.id, item.title);
    return map;
  }, [items]);

  const assetById = useMemo(() => {
    const map = new Map<string, MediaAsset>();
    for (const a of combinedAssets) map.set(a.id, a);
    return map;
  }, [combinedAssets]);

  const selectedAsset = selectedId ? assetById.get(selectedId) ?? null : null;
  const selectedUrl = useResolvedMediaUrl(selectedAsset);

  useEffect(() => {
    setConfirmDelete(false);
    setDeleteError(null);
    setRenameError(null);
    setRenameValue(selectedAsset?.fileName ?? '');
    setSubtitlePreview(null);

    if (selectedAsset?.kind === 'subtitle') {
      if (selectedAsset.storage === 'local_indexeddb' && selectedAsset.localKey) {
        let active = true;
        void getLocalMediaBlob(selectedAsset.localKey).then(async (blob) => {
          if (!active || !blob) return;
          const text = await blob.text();
          if (active) setSubtitlePreview(text.slice(0, 6000));
        });
        return () => {
          active = false;
        };
      }
    }
  }, [selectedAsset?.id]);

  const visibleAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return combinedAssets.filter((a) => {
      if (typeFilter === 'cover' && a.assetRole !== 'cover') return false;
      if (typeFilter === 'generated' && a.assetRole !== 'generated') return false;
      if (
        typeFilter !== 'all' &&
        typeFilter !== 'cover' &&
        typeFilter !== 'generated' &&
        a.kind !== typeFilter
      ) {
        return false;
      }

      const isDeriv = Boolean(a.isDerivative) || Boolean(a.sourceAssetId);
      if (roleFilter === 'original' && isDeriv) return false;
      if (roleFilter === 'derivative' && !isDeriv) return false;

      if (!q) return true;
      const linkedTitle = a.workItemId
        ? (workItemTitleById.get(a.workItemId) ?? '').toLowerCase()
        : '';
      return (
        a.fileName.toLowerCase().includes(q) ||
        (a.originalFileName ?? '').toLowerCase().includes(q) ||
        a.mimeType.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        linkedTitle.includes(q)
      );
    });
  }, [combinedAssets, roleFilter, searchQuery, typeFilter, workItemTitleById]);

  const relatedDerivatives = useMemo(() => {
    if (!selectedAsset) return [];
    const idSet = new Set<string>(selectedAsset.derivativeAssetIds ?? []);
    return combinedAssets.filter(
      (a) => a.sourceAssetId === selectedAsset.id || idSet.has(a.id)
    );
  }, [combinedAssets, selectedAsset]);

  const parentOriginal = useMemo(() => {
    if (!selectedAsset?.sourceAssetId) return null;
    return assetById.get(selectedAsset.sourceAssetId) ?? null;
  }, [assetById, selectedAsset]);

  const handleSaveRename = async () => {
    if (!selectedAsset || !onRenameAsset) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError('Filename cannot be empty.');
      return;
    }
    if (trimmed === selectedAsset.fileName) return;
    setRenameBusy(true);
    setRenameError(null);
    try {
      await onRenameAsset(selectedAsset.id, trimmed);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Rename failed.');
    } finally {
      setRenameBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedAsset || !onDeleteAsset) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await onDeleteAsset(selectedAsset);
      setSelectedId(null);
      setConfirmDelete(false);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            Media Library
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Search, preview, rename metadata, inspect relationships, and manage originals and derivatives safely.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
            {visibleAssets.length} / {combinedAssets.length} assets
          </span>
          {onOpenUpload && (
            <button
              type="button"
              onClick={onOpenUpload}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:opacity-90 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                cloud_upload
              </span>
              <span>Upload</span>
            </button>
          )}
        </div>
      </div>

      {/* Search + Role filter */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1 min-w-0">
          <span
            className="material-symbols-outlined text-[18px] text-outline absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          >
            search
          </span>
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by filename, original name, MIME type, ID, or content item…"
            aria-label="Search media library"
            className="w-full pl-9 pr-3 py-2 rounded-md bg-surface-container-lowest border border-outline-variant font-body text-[13px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) =>
            setRoleFilter(e.target.value as 'all' | 'original' | 'derivative')
          }
          aria-label="Filter by asset role"
          className="rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary shrink-0"
        >
          <option value="all">All roles</option>
          <option value="original">Originals only</option>
          <option value="derivative">Derivatives only</option>
        </select>
      </div>

      {/* Type filter tabs */}
      <div
        className="flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant overflow-x-auto"
        role="tablist"
        aria-label="Filter media assets by type"
      >
        {TYPE_FILTERS.map((tab) => {
          const active = typeFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTypeFilter(tab.id)}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                active
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {visibleAssets.length === 0 ? (
        <div className="rounded-lg bg-surface-container border border-outline-variant p-8 text-center flex flex-col items-center gap-2">
          <span
            className="material-symbols-outlined text-[28px] text-outline"
            aria-hidden="true"
          >
            perm_media
          </span>
          <p className="font-label text-[13px] font-semibold text-on-surface">
            {combinedAssets.length === 0
              ? 'Your Media Library is empty'
              : 'No assets match your current search or filters'}
          </p>
          <p className="font-body text-[12px] text-on-surface-variant max-w-md">
            {combinedAssets.length === 0
              ? 'Upload MP4, MOV, M4V, WebM videos or PNG, JPG, WebP, GIF images in Video Upload to start building your library.'
              : 'Try clearing your search text or switching the type and role filters.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {visibleAssets.map((asset) => {
            const roleLabel =
              ROLE_LABELS[
                asset.assetRole ?? (asset.isDerivative ? 'generated' : 'original')
              ];
            const derivCount = combinedAssets.filter(
              (d) =>
                d.sourceAssetId === asset.id ||
                (asset.derivativeAssetIds ?? []).includes(d.id)
            ).length;
            const active = selectedId === asset.id;

            return (
              <button
                key={asset.id}
                type="button"
                onClick={() => setSelectedId(asset.id)}
                className={`text-left rounded-lg bg-surface-container border p-3 flex flex-col gap-2.5 cursor-pointer transition-colors ${
                  active
                    ? 'border-primary'
                    : 'border-outline-variant hover:border-outline'
                }`}
              >
                <MediaCardThumb asset={asset} />
                <div className="flex flex-col gap-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <p className="font-label text-[13px] font-semibold text-on-surface truncate">
                      {asset.fileName}
                    </p>
                    <span className="font-mono text-[11px] text-primary shrink-0">
                      {roleLabel}
                    </span>
                  </div>
                  <p className="font-mono text-[11px] text-on-surface-variant tabular-nums truncate">
                    {formatFileSize(asset.sizeBytes)} · {asset.mimeType}
                  </p>
                  <p className="font-mono text-[11px] text-outline truncate">
                    {asset.storage === 'firebase_storage'
                      ? 'Firebase Storage'
                      : asset.storage === 'local_indexeddb'
                        ? 'Local IndexedDB'
                        : 'External URL'}{' '}
                    · {formatShortDate(asset.createdAt)}
                    {derivCount > 0 ? ` · ${derivCount} linked` : ''}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Asset detail, preview, metadata, relationships, rename & explicit delete confirmation */}
      {selectedAsset && (
        <div
          className="fixed inset-0 z-[60] bg-black/75 flex items-center justify-center p-3 sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={`Inspect ${selectedAsset.fileName}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedId(null);
          }}
        >
          <div className="w-full max-w-[920px] max-h-[90vh] rounded-xl bg-surface-container-low border border-outline-variant shadow-2xl flex flex-col overflow-hidden">
            <header className="px-5 py-3.5 border-b border-outline-variant bg-surface-container-lowest flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <h4 className="font-title text-[16px] font-semibold text-on-surface truncate">
                  {selectedAsset.fileName}
                </h4>
                <p className="font-mono text-[11px] text-outline truncate">
                  ID: {selectedAsset.id} ·{' '}
                  {
                    ROLE_LABELS[
                      selectedAsset.assetRole ??
                        (selectedAsset.isDerivative ? 'generated' : 'original')
                    ]
                  }
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Close asset details"
                className="p-1.5 rounded-md bg-surface-container-high border border-outline-variant text-on-surface hover:border-primary cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  close
                </span>
              </button>
            </header>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5">
              {/* Preview */}
              <div className="rounded-lg bg-surface-container-lowest border border-outline-variant p-3 flex items-center justify-center min-h-[180px]">
                {selectedAsset.kind === 'video' && selectedUrl ? (
                  <video
                    src={selectedUrl}
                    controls
                    className="w-full max-h-[360px] rounded-md object-contain"
                  />
                ) : (selectedAsset.kind === 'image' || selectedAsset.kind === 'thumbnail') &&
                  selectedUrl ? (
                  <img
                    src={selectedUrl}
                    alt={selectedAsset.fileName}
                    className="max-w-full max-h-[360px] rounded-md object-contain"
                  />
                ) : selectedAsset.kind === 'subtitle' && subtitlePreview ? (
                  <pre className="w-full max-h-[260px] overflow-auto font-mono text-[11px] text-on-surface-variant whitespace-pre-wrap p-2">
                    {subtitlePreview}
                  </pre>
                ) : (
                  <p className="font-body text-[12px] text-outline">
                    {selectedAsset.storage === 'local_indexeddb'
                      ? 'Loading local preview…'
                      : 'Preview unavailable for this asset.'}
                  </p>
                )}
              </div>

              {/* Rename metadata (never modifies immutable original binary) */}
              {onRenameAsset && (
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="media-rename-input"
                    className="font-mono text-[11px] uppercase tracking-wider text-outline"
                  >
                    Display filename (metadata only — stored file stays immutable)
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      id="media-rename-input"
                      type="text"
                      value={renameValue}
                      maxLength={240}
                      onChange={(e) => setRenameValue(e.target.value)}
                      className="flex-1 min-w-[200px] rounded-md bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary"
                    />
                    <button
                      type="button"
                      disabled={
                        renameBusy ||
                        !renameValue.trim() ||
                        renameValue.trim() === selectedAsset.fileName
                      }
                      onClick={() => void handleSaveRename()}
                      className="px-4 py-2 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary disabled:opacity-45 cursor-pointer"
                    >
                      {renameBusy ? 'Saving…' : 'Rename'}
                    </button>
                  </div>
                  {renameError && (
                    <p className="font-body text-[12px] text-error" role="alert">
                      {renameError}
                    </p>
                  )}
                </div>
              )}

              {/* Metadata table */}
              <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-5 gap-y-3 rounded-lg bg-surface-container border border-outline-variant p-4 text-[12px]">
                <div>
                  <dt className="font-mono text-[11px] text-outline">Original filename</dt>
                  <dd className="font-body text-on-surface break-all">
                    {selectedAsset.originalFileName ?? selectedAsset.fileName}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">MIME type</dt>
                  <dd className="font-mono text-[11px] text-on-surface">
                    {selectedAsset.mimeType}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">File size</dt>
                  <dd className="font-body text-on-surface tabular-nums">
                    {formatFileSize(selectedAsset.sizeBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">Created</dt>
                  <dd className="font-body text-on-surface">
                    {formatShortDate(selectedAsset.createdAt)}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">Dimensions</dt>
                  <dd className="font-body text-on-surface tabular-nums">
                    {selectedAsset.width && selectedAsset.height
                      ? `${selectedAsset.width} × ${selectedAsset.height}`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">Duration</dt>
                  <dd className="font-body text-on-surface tabular-nums">
                    {selectedAsset.durationSec !== undefined
                      ? `${selectedAsset.durationSec.toFixed(2)}s`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] text-outline">Storage backend</dt>
                  <dd className="font-mono text-[11px] text-on-surface">
                    {selectedAsset.storage === 'firebase_storage'
                      ? 'Firebase Storage'
                      : selectedAsset.storage === 'local_indexeddb'
                        ? 'Local IndexedDB'
                        : 'External URL'}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="font-mono text-[11px] text-outline">Storage reference</dt>
                  <dd className="font-mono text-[11px] text-on-surface-variant break-all">
                    {selectedAsset.storagePath ??
                      selectedAsset.localKey ??
                      selectedAsset.downloadUrl ??
                      '—'}
                  </dd>
                </div>
                {selectedAsset.checksum && (
                  <div className="sm:col-span-3">
                    <dt className="font-mono text-[11px] text-outline">SHA-256 Checksum</dt>
                    <dd className="font-mono text-[11px] text-on-surface-variant break-all">
                      {selectedAsset.checksum}
                    </dd>
                  </div>
                )}
              </dl>

              {/* Relationships: Parent original <-> Linked derivatives */}
              <div className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h5 className="font-title text-[13px] font-semibold text-on-surface">
                    Asset relationships
                  </h5>
                  {!selectedAsset.isDerivative && onAttachDerivative && (
                    <button
                      type="button"
                      onClick={() => {
                        onAttachDerivative(selectedAsset.id, 'thumbnail');
                        setSelectedId(null);
                      }}
                      className="inline-flex items-center gap-1 font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                        add_link
                      </span>
                      <span>Attach derivative</span>
                    </button>
                  )}
                </div>

                {selectedAsset.sourceAssetId && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                    <span className="font-mono text-[11px] text-outline">
                      Parent original ID: {selectedAsset.sourceAssetId}
                    </span>
                    {parentOriginal && (
                      <button
                        type="button"
                        onClick={() => setSelectedId(parentOriginal.id)}
                        className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
                      >
                        Open original ({parentOriginal.fileName})
                      </button>
                    )}
                  </div>
                )}

                {relatedDerivatives.length > 0 ? (
                  <div className="divide-y divide-outline-variant/60">
                    {relatedDerivatives.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => setSelectedId(d.id)}
                        className="w-full py-2 flex items-center justify-between gap-2 text-left hover:text-primary cursor-pointer"
                      >
                        <span className="font-body text-[12px] text-on-surface truncate">
                          {d.fileName}
                        </span>
                        <span className="font-mono text-[11px] text-outline shrink-0">
                          {ROLE_LABELS[d.assetRole ?? 'generated']} · {formatFileSize(d.sizeBytes)}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  !selectedAsset.sourceAssetId && (
                    <p className="font-body text-[12px] text-on-surface-variant">
                      No converted assets, thumbnails, covers, or subtitles attached yet.
                    </p>
                  )
                )}
              </div>

              {/* Actions + Explicit Delete Confirmation */}
              <div className="flex flex-col gap-3 pt-2 border-t border-outline-variant/60">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedAsset.kind === 'video' && onInspectVideo && (
                      <button
                        type="button"
                        onClick={() => {
                          onInspectVideo(selectedAsset);
                          setSelectedId(null);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-primary font-label text-[12px] font-semibold text-primary hover:bg-surface-container-lowest cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                          troubleshoot
                        </span>
                        <span>Inspect &amp; Convert</span>
                      </button>
                    )}
                    {selectedUrl && (
                      <a
                        href={selectedUrl}
                        download={selectedAsset.fileName}
                        target={
                          selectedAsset.storage === 'firebase_storage'
                            ? '_blank'
                            : undefined
                        }
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary"
                      >
                        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                          download
                        </span>
                        <span>Download</span>
                      </a>
                    )}
                  </div>

                  {onDeleteAsset && !confirmDelete && (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-error hover:border-error cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                        delete
                      </span>
                      <span>Delete asset</span>
                    </button>
                  )}
                </div>

                {confirmDelete && (
                  <div className="rounded-lg bg-surface-container border border-error/60 p-4 flex flex-col gap-3">
                    <p className="font-body text-[13px] text-on-surface">
                      {selectedAsset.isDerivative
                        ? `Delete derivative "${selectedAsset.fileName}"? Its parent original asset will NOT be affected.`
                        : relatedDerivatives.length > 0
                          ? `Delete original asset "${selectedAsset.fileName}"? It has ${relatedDerivatives.length} linked derivative(s). Derivatives will NOT be automatically deleted.`
                          : `Permanently delete "${selectedAsset.fileName}" from storage and your library?`}
                    </p>
                    {deleteError && (
                      <p className="font-body text-[12px] text-error" role="alert">
                        {deleteError}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={deleteBusy}
                        onClick={() => void handleConfirmDelete()}
                        className="px-4 py-1.5 rounded-md bg-error text-on-error font-label text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer"
                      >
                        {deleteBusy ? 'Deleting…' : 'Confirm permanent delete'}
                      </button>
                      <button
                        type="button"
                        disabled={deleteBusy}
                        onClick={() => setConfirmDelete(false)}
                        className="px-3 py-1.5 rounded-md font-label text-[12px] font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
