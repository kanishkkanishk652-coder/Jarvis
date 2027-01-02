import { useEffect, useState } from 'react';
import type {
  MediaAsset,
  MediaAssetRole,
  PlatformVariant,
  PublishingJob,
  SocialAccount,
  SocialAnalytics,
  WorkItem,
  WorkPlatform,
  WorkStatus,
} from '../../types/jarvis';
import { SocialAccountsPanel } from './SocialAccountsPanel';
import { SocialAnalyticsPanel } from './SocialAnalyticsPanel';
import { SocialContentCalendar } from './SocialContentCalendar';
import { SocialCreatorStudio } from './SocialCreatorStudio';
import { SocialDashboard } from './SocialDashboard';
import { SocialMediaLibrary } from './SocialMediaLibrary';
import {
  SOCIAL_SECTIONS,
  type SocialSectionId,
} from './socialMeta';
import { SocialPublishingHistory } from './SocialPublishingHistory';
import { SocialPublishingQueue } from './SocialPublishingQueue';
import {
  startFirebaseMediaUpload,
  startLocalMediaSave,
  validateMediaFile,
} from '../../lib/mediaStorage';
import { SocialSettingsPanel } from './SocialSettingsPanel';
import { SocialVideoUpload } from './SocialVideoUpload';
import { fetchPublishingOverview } from '../../lib/publishingApi';
import { fetchSocialAccountsStatus } from '../../lib/socialOAuth';
import type { PublishingQueueOverview } from '../../types/publishing';

interface SocialCommandCenterProps {
  items: WorkItem[];
  busy: boolean;
  userId?: string | null;
  isLocalDevUser?: boolean;
  accounts?: SocialAccount[];
  mediaAssets?: MediaAsset[];
  publishingJobs?: PublishingJob[];
  analytics?: SocialAnalytics[];
  workspaceConnected?: boolean;
  onOpenApiKeysModal?: () => void;
  onAssetUploaded?: (asset: MediaAsset) => Promise<void>;
  onRenameMediaAsset?: (assetId: string, newFileName: string) => Promise<void>;
  onDeleteMediaAsset?: (asset: MediaAsset) => Promise<void>;
  onCreateBlank: (payload: {
    platform: WorkPlatform;
    format: string;
    title: string;
    content: string;
    tags: string;
    status?: WorkStatus;
    platformVariants?: PlatformVariant[];
    thumbnailAssetId?: string;
    subtitleAssetId?: string;
    derivativeAssetIds?: string[];
  }) => void | Promise<void>;
  onAskJarvisCreate: (payload: {
    platform: WorkPlatform;
    format: string;
    topic: string;
  }) => void;
  onUpdateItem: (
    id: string,
    patch: Partial<Pick<WorkItem, 'title' | 'content' | 'tags' | 'status' | 'format' | 'platform'>>
  ) => void;
  onDeleteItem: (id: string) => void;
  onPushToTasks: (item: WorkItem) => void;
  onDraftEmailFromWork: (item: WorkItem) => void;
}

export function SocialCommandCenter({
  items,
  busy,
  userId,
  isLocalDevUser = false,
  accounts = [],
  mediaAssets = [],
  publishingJobs = [],
  analytics = [],
  workspaceConnected = false,
  onOpenApiKeysModal,
  onAssetUploaded,
  onRenameMediaAsset,
  onDeleteMediaAsset,
  onCreateBlank,
  onAskJarvisCreate,
  onUpdateItem,
  onDeleteItem,
  onPushToTasks,
  onDraftEmailFromWork,
}: SocialCommandCenterProps) {
  const [activeSection, setActiveSection] = useState<SocialSectionId>('studio');
  const [expanded, setExpanded] = useState(false);
  const [attachParentId, setAttachParentId] = useState<string | null>(null);
  const [attachRole, setAttachRole] = useState<MediaAssetRole>('original');
  const [inspectAsset, setInspectAsset] = useState<MediaAsset | null>(null);
  const [liveConnectedCount, setLiveConnectedCount] = useState<number | null>(null);
  const [liveOverview, setLiveOverview] = useState<PublishingQueueOverview | null>(null);

  useEffect(() => {
    let active = true;
    fetchPublishingOverview()
      .then((res) => {
        if (active && res?.ok) setLiveOverview(res);
      })
      .catch(() => {
        // Keep null fallback if backend is unreachable
      });
    fetchSocialAccountsStatus()
      .then((res) => {
        if (active && res?.ok && Array.isArray(res.accounts)) {
          setLiveConnectedCount(res.accounts.filter((a) => a.connected).length);
        }
      })
      .catch(() => {
        // Keep fallback count from Firestore prop
      });
    return () => {
      active = false;
    };
  }, [userId]);

  const handleSaveDerivative = async (params: {
    file: File;
    role: MediaAssetRole;
    parentAssetId: string;
    workItemId?: string;
  }) => {
    if (!onAssetUploaded) return;
    const target = isLocalDevUser ? 'local_indexeddb' : 'firebase_storage';
    const check = validateMediaFile(params.file, { target, role: params.role });
    if (!check.ok) throw new Error(check.reason);
    const effectiveUid = userId || 'local-dev-user';
    const handle =
      target === 'firebase_storage'
        ? startFirebaseMediaUpload({
            file: params.file,
            userId: effectiveUid,
            validated: check,
            role: params.role,
            parentAssetId: params.parentAssetId,
            workItemId: params.workItemId,
            onProgress: () => {},
          })
        : startLocalMediaSave({
            file: params.file,
            userId: effectiveUid,
            validated: check,
            role: params.role,
            parentAssetId: params.parentAssetId,
            workItemId: params.workItemId,
            onProgress: () => {},
          });
    const saved = await handle.promise;
    await onAssetUploaded(saved);
  };

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  const draftsCount = items.filter(
    (i) => i.status === 'idea' || i.status === 'drafted'
  ).length;
  const readyCount = items.filter((i) => i.status === 'ready').length;
  const publishedCount = items.filter((i) => i.status === 'published').length;
  const connectedCount = liveConnectedCount ?? accounts.filter((a) => a.status === 'connected').length;

  const openSectionExpanded = (section: SocialSectionId) => {
    setActiveSection(section);
    setExpanded(true);
  };

  const renderSection = (section: SocialSectionId) => {
    switch (section) {
      case 'dashboard':
        return (
          <SocialDashboard
            items={items}
            accounts={accounts}
            jobs={publishingJobs}
            liveOverview={liveOverview}
            liveConnectedCount={liveConnectedCount}
            onNavigate={setActiveSection}
            onOpenApiKeysModal={onOpenApiKeysModal}
            onAskJarvisCreate={onAskJarvisCreate}
          />
        );
      case 'accounts':
        return (
          <SocialAccountsPanel
            accounts={accounts}
            onConnectedCountChange={setLiveConnectedCount}
          />
        );
      case 'studio':
        return (
          <SocialCreatorStudio
            items={items}
            busy={busy}
            userId={userId}
            isLocalDevUser={isLocalDevUser}
            onAssetUploaded={onAssetUploaded}
            onOpenLibrary={() => setActiveSection('media-library')}
            onOpenQueue={() => setActiveSection('queue')}
            onCreateBlank={onCreateBlank}
            onAskJarvisCreate={onAskJarvisCreate}
            onUpdateItem={onUpdateItem}
            onDeleteItem={onDeleteItem}
            onPushToTasks={onPushToTasks}
            onDraftEmailFromWork={onDraftEmailFromWork}
          />
        );
      case 'video-upload':
        return (
          <SocialVideoUpload
            userId={userId}
            isLocalDevUser={isLocalDevUser}
            items={items}
            mediaAssets={mediaAssets}
            initialParentAssetId={attachParentId}
            initialRole={attachRole}
            inspectAsset={inspectAsset}
            onClearInspectAsset={() => setInspectAsset(null)}
            onAssetUploaded={onAssetUploaded}
            onSaveDerivative={handleSaveDerivative}
            onOpenLibrary={() => setActiveSection('media-library')}
          />
        );
      case 'media-library':
        return (
          <SocialMediaLibrary
            items={items}
            mediaAssets={mediaAssets}
            onRenameAsset={onRenameMediaAsset}
            onDeleteAsset={onDeleteMediaAsset}
            onInspectVideo={(asset) => {
              setInspectAsset(asset);
              setActiveSection('video-upload');
            }}
            onAttachDerivative={(parentId, targetRole) => {
              setAttachParentId(parentId);
              setAttachRole(targetRole ?? 'thumbnail');
              setActiveSection('video-upload');
            }}
            onOpenUpload={() => {
              setAttachParentId(null);
              setAttachRole('original');
              setActiveSection('video-upload');
            }}
          />
        );
      case 'calendar':
        return (
          <SocialContentCalendar items={items} onNavigate={setActiveSection} />
        );
      case 'queue':
        return (
          <SocialPublishingQueue
            items={items}
            jobs={publishingJobs}
            onNavigate={setActiveSection}
          />
        );
      case 'history':
        return (
          <SocialPublishingHistory items={items} jobs={publishingJobs} />
        );
      case 'analytics':
        return (
          <SocialAnalyticsPanel
            accounts={accounts}
            analytics={analytics}
            onNavigate={setActiveSection}
          />
        );
      case 'settings':
        return (
          <SocialSettingsPanel
            workspaceConnected={workspaceConnected}
            liveOverview={liveOverview}
            liveConnectedCount={liveConnectedCount}
            onOpenApiKeysModal={onOpenApiKeysModal}
          />
        );
    }
  };

  const compactNavItems: SocialSectionId[] = [
    'dashboard',
    'studio',
    'calendar',
    'queue',
    'accounts',
  ];

  return (
    <>
      {/* Embedded card preserving existing xl:col-span-4 Jarvis Command Center layout */}
      <div
        id="work-hub"
        className="rounded-xl bg-surface-container-low border border-outline-variant p-5 flex flex-col gap-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="material-symbols-outlined text-[20px] text-primary shrink-0"
              aria-hidden="true"
            >
              rocket_launch
            </span>
            <div className="min-w-0">
              <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface truncate">
                Social Command Center
              </h2>
              <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                {items.length} items · {draftsCount} drafts · {readyCount} ready · {connectedCount} connected
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-primary"
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              open_in_full
            </span>
            <span>Expand</span>
          </button>
        </div>

        {/* Compact quick-section switcher */}
        <div
          className="flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant overflow-x-auto"
          role="tablist"
          aria-label="Social Command Center sections"
        >
          {compactNavItems.map((id) => {
            const def = SOCIAL_SECTIONS.find((s) => s.id === id);
            if (!def) return null;
            const active = activeSection === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(id)}
                className={`px-2.5 py-1.5 rounded-md font-label text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                  active
                    ? 'bg-surface-container-high text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {def.shortLabel}
              </button>
            );
          })}
        </div>

        {/* Inline compact content */}
        {activeSection === 'studio' ? (
          <SocialCreatorStudio
            items={items}
            busy={busy}
            compact
            userId={userId}
            isLocalDevUser={isLocalDevUser}
            onAssetUploaded={onAssetUploaded}
            onOpenLibrary={() => openSectionExpanded('media-library')}
            onOpenQueue={() => openSectionExpanded('queue')}
            onOpenExpandedStudio={() => openSectionExpanded('studio')}
            onCreateBlank={onCreateBlank}
            onAskJarvisCreate={onAskJarvisCreate}
            onUpdateItem={onUpdateItem}
            onDeleteItem={onDeleteItem}
            onPushToTasks={onPushToTasks}
            onDraftEmailFromWork={onDraftEmailFromWork}
          />
        ) : activeSection === 'dashboard' ? (
          <SocialDashboard
            items={items}
            accounts={accounts}
            jobs={publishingJobs}
            liveOverview={liveOverview}
            liveConnectedCount={liveConnectedCount}
            onNavigate={openSectionExpanded}
          />
        ) : (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-4 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-label text-[13px] font-semibold text-on-surface">
                  {SOCIAL_SECTIONS.find((s) => s.id === activeSection)?.label}
                </p>
                <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
                  {SOCIAL_SECTIONS.find((s) => s.id === activeSection)?.description}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer shrink-0"
              >
                Open full view
              </button>
            </div>
            <p className="font-mono text-[11px] text-outline tabular-nums">
              {publishedCount} published · {readyCount} ready · {connectedCount} connected accounts
            </p>
          </div>
        )}

        {/* Quick access row for all 10 sections */}
        <div className="pt-2 border-t border-outline-variant/60 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {SOCIAL_SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              onClick={() => openSectionExpanded(sec.id)}
              className="font-label text-[11px] text-on-surface-variant hover:text-primary cursor-pointer"
            >
              {sec.shortLabel}
            </button>
          ))}
        </div>
      </div>

      {/* Expanded full-width responsive Social Command Center workspace */}
      {expanded && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-2 sm:p-4 lg:p-6"
          role="dialog"
          aria-modal="true"
          aria-label="Social Command Center"
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpanded(false);
          }}
        >
          <div className="w-full max-w-[1380px] h-[92vh] rounded-xl bg-surface-container-low border border-outline-variant shadow-2xl flex flex-col overflow-hidden">
            {/* Modal Header */}
            <header className="px-5 py-3.5 border-b border-outline-variant bg-surface-container-lowest flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className="material-symbols-outlined text-[22px] text-primary shrink-0"
                  aria-hidden="true"
                >
                  rocket_launch
                </span>
                <div className="min-w-0">
                  <h2 className="font-headline text-[18px] leading-[22px] font-semibold text-on-surface truncate">
                    Social Command Center
                  </h2>
                  <p className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                    {items.length} content items · {connectedCount} connected accounts
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setExpanded(false)}
                aria-label="Close Social Command Center"
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  close
                </span>
                <span className="hidden sm:inline">Close</span>
              </button>
            </header>

            {/* Body: Responsive rail + main pane */}
            <div className="flex-1 min-h-0 flex flex-col md:flex-row">
              {/* Mobile horizontal tabs */}
              <nav
                aria-label="Social Command Center sections"
                className="md:hidden flex items-center gap-1 px-3 py-2 border-b border-outline-variant bg-surface-container-lowest overflow-x-auto shrink-0"
              >
                {SOCIAL_SECTIONS.map((sec) => {
                  const active = activeSection === sec.id;
                  return (
                    <button
                      key={sec.id}
                      type="button"
                      onClick={() => setActiveSection(sec.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-md font-label text-[12px] font-semibold whitespace-nowrap cursor-pointer ${
                        active
                          ? 'bg-surface-container-high text-primary'
                          : 'text-on-surface-variant hover:text-on-surface'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        {sec.icon}
                      </span>
                      <span>{sec.shortLabel}</span>
                    </button>
                  );
                })}
              </nav>

              {/* Desktop sidebar nav */}
              <nav
                aria-label="Social Command Center sections"
                className="hidden md:flex md:w-56 lg:w-60 shrink-0 flex-col gap-1 p-3 border-r border-outline-variant bg-surface-container-lowest overflow-y-auto"
              >
                {SOCIAL_SECTIONS.map((sec) => {
                  const active = activeSection === sec.id;
                  return (
                    <button
                      key={sec.id}
                      type="button"
                      onClick={() => setActiveSection(sec.id)}
                      aria-current={active ? 'page' : undefined}
                      className={`flex items-center gap-2.5 px-3 py-2.5 rounded-md text-left font-label text-[13px] font-semibold transition-colors cursor-pointer ${
                        active
                          ? 'bg-surface-container-high text-primary'
                          : 'text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface'
                      }`}
                    >
                      <span
                        className="material-symbols-outlined text-[18px] shrink-0"
                        style={active ? { fontVariationSettings: "'FILL' 1" } : undefined}
                        aria-hidden="true"
                      >
                        {sec.icon}
                      </span>
                      <span className="truncate">{sec.label}</span>
                    </button>
                  );
                })}
              </nav>

              {/* Active section canvas */}
              <div className="flex-1 min-w-0 overflow-y-auto p-4 sm:p-6">
                {renderSection(activeSection)}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
