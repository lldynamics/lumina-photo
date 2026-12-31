import type { ReactNode } from 'react';
import type { CatalogChange } from '../../lib/catalogRefresh';
import type { VideoQualityTier } from '../../lib/format';
import type { SlideshowIntervalSec } from '../../lib/preferences';
import type {
  AlbumNode,
  BatchActionResult,
  LibraryFolderTree,
  LibraryStats,
  MediaDetail,
  MediaFilterParams,
  MediaItem,
  TagItem,
} from '../../lib/types';

export interface LightboxProps {
  items: MediaItem[];
  trashFilter?: MediaFilterParams;
  currentId: number;
  onClose: () => void;
  onChangeId: (id: number) => void;
  onNearBoundary?: (direction: 'prev' | 'next') => void;
  onMutated: (opts: { change: CatalogChange; structural?: boolean; stats?: LibraryStats }) => void;
  onItemPatched?: (updated: MediaDetail) => void;
  onItemCreated?: (created: MediaDetail, sourceId: number) => void;
  onItemTrashed?: (id: number, result: BatchActionResult) => void;
  notifications?: ReactNode;
  onNotify?: (msg: string) => void;
  initialCropOpen?: boolean;
  onClearInitialCrop?: () => void;
  onMoveToFolder?: (
    mediaId: number,
    targetLibraryId: number,
    targetFolderPath: string,
  ) => Promise<void>;
  onSetFolderCover?: (libraryId: number, folderPath: string, mediaId: number) => Promise<void>;
  onJumpToPerson?: (personId: number) => void;
  onFindVisualSimilar?: (item: MediaItem) => void;
  folderTrees?: LibraryFolderTree[];
  albums?: AlbumNode[];
  tags?: TagItem[];
  tagSpacesSupported?: boolean;
  shareToken?: string;
  allowDownload?: boolean;
  readOnly?: boolean;
  defaultSlideshowIntervalSec?: SlideshowIntervalSec;
  defaultShowFaceBoxes?: boolean;
  defaultVideoQuality?: VideoQualityTier;
  ambientBackdrop?: boolean;
  onSlideshowIntervalChange?: (sec: SlideshowIntervalSec) => void;
  onVideoQualityChange?: (quality: VideoQualityTier) => void;
}

// The server independently enforces each operation. A public link must
// explicitly grant downloads. It never grants private details or editing.
export function lightboxCapabilities({
  shareToken,
  allowDownload,
  readOnly,
}: Pick<LightboxProps, 'shareToken' | 'allowDownload' | 'readOnly'>) {
  const canInspect = shareToken === undefined;
  const canDownload = allowDownload ?? canInspect;
  return {
    canInspect,
    canEdit: canInspect && !readOnly,
    canDownload,
    canViewOriginal: canInspect || canDownload,
  } as const;
}

export type LightboxCapabilities = ReturnType<typeof lightboxCapabilities>;
