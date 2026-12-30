import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../../config.js';
import type { ScanProgressEvent } from '../../types.js';
import type { DiscoveredFile } from '../libraryWalk.js';

// One scan owns its decision state. Read mutable manager state through callbacks
// so cancellation, remounts and folder transfers remain visible across awaits.
export interface ScanSession {
  readonly db: DatabaseSync;
  readonly cfg: AppConfig;
  readonly libraryId: number;
  readonly rootPath: string;
  readonly progress: ScanProgressEvent;
  stillMounted(): boolean;
  stopped(): boolean;
  mediaRemoved(ids: number[]): void;
}

export interface PendingUpsert {
  existingId: number | null;
  file: PairedDiscoveredFile;
  precomputedQuickHash?: string | null;
}

export interface PairedDiscoveredFile extends DiscoveredFile {
  motionHash?: string;
  motionMtime?: number;
  motionRevision?: string;
  livePhotoRelPath: string | null;
  livePhotoSize: number | null;
}

export type PendingLivePair = {
  photo: DiscoveredFile;
  movie: DiscoveredFile;
  movieId: number;
  motionHash: string;
};

export interface ExistingMediaSummary {
  fileKey: string | null;
  fileRevision: string | null;
  createdAt: string;
  liveSplit: boolean;
  legacyDateCheck: boolean;
  motionHash: string | null;
  motionMtime: number | null;
  motionRevision: string | null;
  id: number;
  relPath: string;
  folderPath: string;
  filename: string;
  fileSize: number;
  mtimeMs: number;
  quickHash: string | null;
  fullHash: string | null;
  livePhotoRelPath: string | null;
  livePhotoSize: number | null;
  deletedAt: string | null;
  missingSince: string | null;
  updatedAt: string;
}
