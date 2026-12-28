import { useState } from 'react';
import type {
  MediaAsset,
  PlatformVariant,
  WorkItem,
  WorkPlatform,
  WorkStatus,
} from '../../types/jarvis';
import { CreatorWorkHubCard } from '../CreatorWorkHubCard';
import { VideoProductionStudio } from './VideoProductionStudio';

type CreatorStudioView = 'video' | 'hub';

interface SocialCreatorStudioProps {
  items: WorkItem[];
  busy: boolean;
  userId?: string | null;
  isLocalDevUser?: boolean;
  compact?: boolean;
  onAssetUploaded?: (asset: MediaAsset) => Promise<void>;
  onOpenLibrary?: () => void;
  onOpenQueue?: () => void;
  onOpenExpandedStudio?: () => void;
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
  initialFilterPlatform?: 'all' | WorkPlatform;
}

export function SocialCreatorStudio({
  items,
  busy,
  userId,
  isLocalDevUser = false,
  compact = false,
  onAssetUploaded,
  onOpenLibrary,
  onOpenQueue,
  onOpenExpandedStudio,
  onCreateBlank,
  onAskJarvisCreate,
  onUpdateItem,
  onDeleteItem,
  onPushToTasks,
  onDraftEmailFromWork,
  initialFilterPlatform = 'all',
}: SocialCreatorStudioProps) {
  const [view, setView] = useState<CreatorStudioView>(compact ? 'hub' : 'video');

  const variantCount = items.reduce(
    (sum, item) => sum + (item.platformVariants?.length ?? 0),
    0
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
            AI Creator Studio
          </h3>
          <p className="font-body text-[13px] text-on-surface-variant mt-0.5">
            Plan, storyboard, generate, voice, and assemble multi-platform videos — or draft and manage posts across all 8 platforms.
          </p>
        </div>
        <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
          {items.length} items · {variantCount} variants
        </span>
      </div>

      {/* Mode switcher between Phase 5 Video Production Studio and existing Creator Hub */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant"
          role="tablist"
          aria-label="Creator Studio views"
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === 'video'}
            onClick={() => {
              if (compact && onOpenExpandedStudio) {
                onOpenExpandedStudio();
                return;
              }
              setView('video');
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label text-[12px] font-semibold cursor-pointer transition-colors ${
              view === 'video'
                ? 'bg-surface-container-high text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              movie_edit
            </span>
            <span>Video Production Studio</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'hub'}
            onClick={() => setView('hub')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label text-[12px] font-semibold cursor-pointer transition-colors ${
              view === 'hub'
                ? 'bg-surface-container-high text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              edit_note
            </span>
            <span>Creator Hub &amp; Drafts</span>
          </button>
        </div>

        {compact && onOpenExpandedStudio && (
          <button
            type="button"
            onClick={onOpenExpandedStudio}
            className="font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
          >
            Open full studio
          </button>
        )}
      </div>

      {view === 'video' && !compact ? (
        <VideoProductionStudio
          userId={userId}
          isLocalDevUser={isLocalDevUser}
          items={items}
          onAssetUploaded={onAssetUploaded}
          onCreateWorkItem={onCreateBlank}
          onOpenLibrary={onOpenLibrary}
          onOpenQueue={onOpenQueue}
        />
      ) : (
        /* Reuses the existing CreatorWorkHubCard directly — zero duplicate logic */
        <CreatorWorkHubCard
          embedded
          initialFilterPlatform={initialFilterPlatform}
          items={items}
          busy={busy}
          onCreateBlank={onCreateBlank}
          onAskJarvisCreate={onAskJarvisCreate}
          onUpdateItem={onUpdateItem}
          onDeleteItem={onDeleteItem}
          onPushToTasks={onPushToTasks}
          onDraftEmailFromWork={onDraftEmailFromWork}
        />
      )}
    </div>
  );
}

// Re-export type guard helper unused warning prevention
export type { WorkStatus };
