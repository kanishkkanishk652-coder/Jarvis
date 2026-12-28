import type { MediaAsset, MediaAssetRole, WorkItem } from '../../types/jarvis';
import { MediaIntelligencePanel } from './MediaIntelligencePanel';
import { MediaUploadPanel } from './MediaUploadPanel';

interface SocialVideoUploadProps {
  userId?: string | null;
  isLocalDevUser?: boolean;
  items?: WorkItem[];
  mediaAssets?: MediaAsset[];
  initialParentAssetId?: string | null;
  initialRole?: MediaAssetRole;
  inspectAsset?: MediaAsset | null;
  onClearInspectAsset?: () => void;
  onAssetUploaded?: (asset: MediaAsset) => Promise<void>;
  onSaveDerivative?: (params: {
    file: File;
    role: MediaAssetRole;
    parentAssetId: string;
    workItemId?: string;
  }) => Promise<void>;
  onOpenLibrary?: () => void;
}

export function SocialVideoUpload({
  userId,
  isLocalDevUser = false,
  items = [],
  mediaAssets = [],
  initialParentAssetId,
  initialRole,
  inspectAsset,
  onClearInspectAsset,
  onAssetUploaded = async () => {},
  onSaveDerivative,
  onOpenLibrary,
}: SocialVideoUploadProps) {
  return (
    <div className="flex flex-col gap-6">
      <MediaUploadPanel
        userId={userId}
        isLocalDevUser={isLocalDevUser}
        items={items}
        mediaAssets={mediaAssets}
        initialParentAssetId={initialParentAssetId}
        initialRole={initialRole}
        onAssetUploaded={onAssetUploaded}
        onOpenLibrary={onOpenLibrary}
      />
      <MediaIntelligencePanel
        userId={userId}
        isLocalDevUser={isLocalDevUser}
        sourceAsset={inspectAsset}
        onClearSourceAsset={onClearInspectAsset}
        onSaveDerivative={onSaveDerivative}
      />
    </div>
  );
}
