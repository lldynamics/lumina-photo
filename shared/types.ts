export type MediaType = 'photo' | 'video';

export type UserRole = 'admin' | 'member' | 'viewer';

export interface FamilyUser {
  ownedAlbumIds?: number[];
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  allowedLibraryIds: number[] | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthStatusResponse {
  authRequired: boolean;
  authenticated: boolean;
  hasPasscode: boolean;
  setupRequired?: boolean;
  setupAllowed?: boolean;
  usernameRequired?: boolean;
  hasUsers?: boolean;
  isLoopback: boolean;
  requireOnLoopback: boolean;
  envManaged: boolean;
  currentUser?: {
    id: number | null;
    username: string;
    displayName: string;
    role: UserRole;
    allowedLibraryIds: number[] | null;
  } | null;
}

export interface Library {
  id: number;
  name: string;
  rootPath: string;
  /** @deprecated Compatibility key only. It cannot determine filesystem access. */
  isReadonly: boolean;
  isOnline?: boolean;
  missingCount?: number;
  originalCount?: number;
  lastScanAt: string | null;
  createdAt: string;
  itemCount: number;
  totalBytes: number;
}

export interface CapturePeriod {
  startYear: number | null;
  endYear: number | null;
  season: 'spring' | 'summer' | 'autumn' | 'winter' | null;
}

export interface HistoricalDatePatch {
  estimatedDate?: (CapturePeriod & { basis?: string | null }) | null;
  scanDate?: string | null;
}

export interface MediaMetadataPatch extends HistoricalDatePatch {
  expectedSourceVersion?: string;
  isFavorite?: boolean;
  isOrganized?: boolean;
  rating?: number;
  notes?: string | null;
  takenAt?: string;
  /** Editor's time zone for the calendar date of this instant. */
  timeZone?: string;
}

export interface MediaItem {
  sourceVersion?: string;
  contentKey?: string;
  estimatedDate?: CapturePeriod | null;
  id: number;
  libraryId: number;
  filename: string;
  mediaType: MediaType;
  width: number;
  height: number;
  durationMs: number | null;
  takenAt: string;
  takenAtTs: number;
  monthBucket: string;
  dayBucket: string;
  thumbhash: string | null;
  thumbReady: boolean;
  isMissing?: boolean;
  hasLivePhoto: boolean;
  isFavorite: boolean;
  rating: number;
  isOrganized: boolean;
  isScreenshot: boolean;
  isHDR?: boolean;
  fileSize: number;
  mtimeMs?: number;
  locationName?: string | null;
  deletedAt: string | null;
}

export interface MediaAlbumRef {
  id: number;
  name: string;
}

export type TagSpace = 'shared' | 'protected' | 'personal';

export interface MediaTagRef {
  space?: TagSpace;
  id: number;
  path: string;
  color: string | null;
}

export interface MediaDetail extends MediaItem {
  estimateBasis: string | null;
  scanDate: string | null;
  relPath: string;
  folderPath: string;
  ext: string;
  mimeType: string;
  timeSource: string;
  orientation: number;
  phash?: string | null;
  livePhotoRelPath: string | null;
  livePhotoSize: number | null;
  cameraMake: string | null;
  cameraModel: string | null;
  lensModel: string | null;
  focalLength: string | null;
  aperture: string | null;
  shutterSpeed: string | null;
  iso: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  gpsLat: number | null;
  gpsLng: number | null;
  locationName: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  albums: MediaAlbumRef[];
  tags: MediaTagRef[];
  ocrText?: string | null;
  hasEmbedding?: boolean;
  hasOriginalBackup?: boolean;
  faces?: MediaFaceItem[];
}

export interface PhotoCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PhotoTransformRequest {
  expectedSourceVersion?: string;
  rotate?: 0 | 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  crop?: PhotoCropRect | null;
  saveMode?: 'replace' | 'copy';
}

export interface PhotoTransformResult {
  ok: boolean;
  saveMode: 'replace' | 'copy';
  media: MediaDetail;
  originalBackup?: string | null;
  createdMediaId?: number;
}

export interface TimelineBucket {
  bucket: string; // YYYY-MM
  count: number;
  photoCount: number;
  videoCount: number;
  latestTakenAtTs: number;
  earliestTakenAtTs: number;
  sumAspectRatio?: number;
}

export interface TimelineBucketsResponse {
  totalCount: number;
  buckets: TimelineBucket[];
  locked?: boolean;
  lockedBy?: {
    libraryId: number;
    folderPath: string;
  } | null;
}

export type TimelineGroupBy = 'month' | 'day';

export interface TimelineSkeletonHeader {
  version: 1;
  mode: 'full' | 'fallback';
  groupBy?: TimelineGroupBy;
  totalCount: number;
  buckets: TimelineBucket[];
  locked?: boolean;
  lockedBy?: {
    libraryId: number;
    folderPath: string;
  } | null;
}

export interface TimelineSkeletonData {
  header: TimelineSkeletonHeader;
  ids: Uint32Array;
  ratios: Uint16Array;
}

// An ordered NAS-only selection. Each prefix character is one reviewed
// card (k = kept, s = skipped, f = favorite pending, t = trash pending).
// An unmarked suffix has not been browsed yet.
export interface TriageSnapshot {
  ids: number[];
  versions: Record<string, string>;
  /** Local web selection only. NAS snapshots carry complete versions. */
  selectionRevision?: number;
  marks: string;
  preferred?: number;
  batchSize: 0 | 20;
  batchStart: number;
  review: boolean;
}

export interface TriageExchange {
  revision: string | null;
  savedAt?: number;
  removed: number;
  draft?: TriageSnapshot;
  /** Counts when the draft was saved. Resume rechecks current visibility. */
  summary?: { count: number; viewed: number };
}

export interface TimelineItemsResponse {
  items: MediaItem[];
}

export type ThumbBatchItemStatus = 'ok' | 'pending' | 'denied' | 'missing';

export interface ThumbBatchEntryMeta {
  id: number;
  mtimeMs: number;
  byteLength: number;
  status: ThumbBatchItemStatus;
}

export interface ThumbBatchHeader {
  version: 1;
  items: ThumbBatchEntryMeta[];
}

export interface MediaFilterParams {
  tagId?: number;
  requireTagId?: boolean;
  groupPhotosOnly?: boolean;
  outsideAlbumsOnly?: boolean;
  city?: string;
  /** Browsing All Photos only. Never saved as a smart album condition. */
  allPhotosView?: boolean;
  /** Internal mobile sync scope. Never parsed from a query or a saved rule. */
  includeUnlockedForSync?: true;
  /** Internal checked-trash verification scope. Never parsed from a query or a saved rule. */
  includeExcludedForVerify?: true;
  matchNone?: boolean;
  namedLocationOnly?: boolean;
  mediaType?: MediaType;
  favoriteOnly?: boolean;
  inboxOnly?: boolean;
  minRating?: number;
  albumId?: number;
  includeSubAlbums?: boolean;
  tagPath?: string;
  libraryId?: number;
  folderPath?: string;
  includeSubfolders?: boolean;
  search?: string;
  trashedOnly?: boolean;
  screenshotsOnly?: boolean;
  minFileSizeBytes?: number;
  maxFileSizeBytes?: number;
  rawOnly?: boolean;
  hasLivePhotoOnly?: boolean;
  location?: string;
  minLat?: number;
  maxLat?: number;
  minLng?: number;
  maxLng?: number;
  overviewBucket?: string;
  dateFrom?: string;
  dateTo?: string;
  recentDays?: number;
  personId?: number;
  allowedLibraryIds?: number[];
  unlockedFolderKeys?: string[];
}

export interface AlbumNode {
  id: number;
  name: string;
  description: string | null;
  parentId: number | null;
  coverMediaId: number | null;
  sortOrder: number;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
  children: AlbumNode[];
}

export interface TagItem {
  space?: TagSpace;
  id: number;
  path: string;
  color: string | null;
  itemCount: number;
  createdAt: string;
}

export interface ShareItem {
  id: number;
  token: string;
  title: string;
  shareType: 'album' | 'selection' | 'folder';
  albumId: number | null;
  libraryId?: number | null;
  folderPath?: string | null;
  hasPasscode: boolean;
  allowDownload: boolean;
  stripExif?: boolean;
  expiresAt: string | null;
  createdAt: string;
  itemCount: number;
  sharePath: string;
  qrSvg?: string;
  qrBaseUrl?: string;
}

export interface PublicShareResponse {
  page: number;
  pageCount: number;
  token: string;
  title: string;
  shareType: 'album' | 'selection' | 'folder';
  requiresPasscode: boolean;
  unlocked: boolean;
  allowDownload: boolean;
  stripExif?: boolean;
  expiresAt: string | null;
  itemCount: number;
  items: MediaItem[];
}

export interface ScanProgressEvent {
  status: 'idle' | 'scanning' | 'thumbnails';
  libraryId: number | null;
  libraryName: string | null;
  scannedFiles: number;
  newFiles: number;
  updatedFiles: number;
  removedFiles: number;
  relocatedFiles?: number;
  thumbnailsDone: number;
  thumbnailsTotal: number;
  currentFile: string | null;
  message?: string;
  watchWarnings?: Array<{ libraryId: number; message: string }>;
}

export interface LanAddressInfo {
  interfaceName: string;
  ip: string;
  url: string;
  qrSvg: string;
  isLikelyContainerBridge?: boolean;
}

export interface NetworkInfo {
  port: number;
  hostname: string;
  mdnsUrl: string | null;
  localUrl: string | null;
  tlsEnabled: boolean;
  inContainer?: boolean;
  publicUrl: string | null;
  publicQrSvg: string | null;
  lanAddresses: LanAddressInfo[];
  tailscaleAddress?: LanAddressInfo | null;
}

export interface LibraryStats {
  totalMedia: number;
  allPhotosCount?: number;
  photoCount: number;
  videoCount: number;
  favoriteCount: number;
  inboxCount: number;
  trashCount: number;
  trashBytes: number;
  totalBytes: number;
}

export type DiskLevel = 'ok' | 'warning' | 'blocked' | 'unknown';

export interface SystemInfo {
  diskLevel: DiskLevel;
  version: string;
  platform: string;
  arch: string;
  hostname: string;
  dataDir: string;
  stats: LibraryStats;
  scan: ScanProgressEvent;
}

export type ClearCacheTarget = 'thumbsLg' | 'videoPreviews';

export interface ClearCacheResult {
  freedBytes: number;
  removedFiles: number;
  targets: ClearCacheTarget[];
}

export interface SoftwareUpdateStatus {
  version: string;
  commit: string | null;
  committedAt: string | null;
  platform: string;
  arch: string;
  installation: 'macos' | 'container' | 'source';
  release: {
    version: string;
    publishedAt: string;
    checkedAt: string;
    comparison: 'available' | 'current' | 'ahead' | 'unknown' | 'laterCommit';
    notes: string;
    url: string;
    download: { name: string; url: string; sha256: string | null } | null;
  } | null;
}

export interface SystemDiagnostics {
  version: string;
  commit: string | null;
  platform: string;
  arch: string;
  nodeVersion: string;
  inContainer: boolean;
  uptimeSec: number;
  memoryRssMb: number;
  scanConcurrency: number;
  scanIntervalMin: number;
  aiThrottleMs: number;
  aiQuietHours: string | null;
  autoBackupIntervalHours: number;
  autoBackupKeep: number;
  trashMode: 'custom-dir' | 'os-trash';
  trashDir: string | null;
  cacheBytes: {
    thumbsSm: number;
    thumbsLg: number;
    videoPreviews: number;
  };
  mediaTools: {
    ffmpeg: boolean;
    ffprobe: boolean;
    heifConvert: boolean;
    dcrawEmu: boolean;
    sips: boolean;
    hwEncoder: 'videotoolbox' | 'vaapi' | 'qsv' | 'nvenc' | null;
    vaapiDeviceAvailable: boolean;
  };
}

export interface DirBrowseEntry {
  name: string;
  path: string;
  isReadable: boolean;
}

export interface DirBrowseResponse {
  currentPath: string | null;
  parentPath: string | null;
  quickRoots: DirBrowseEntry[];
  entries: DirBrowseEntry[];
}

export interface DuplicateMediaItem extends MediaItem {
  relPath: string;
  folderPath: string;
  libraryName: string;
}

export interface DuplicateGroup {
  quickHash: string;
  fullHash?: string | null;
  fileSize: number;
  count: number;
  items: DuplicateMediaItem[];
}

export interface DuplicateReview {
  ids: number[]; // First entry is the proposed keeper.
  contentKey: string;
}

export interface SimilarSearchCoverage {
  eligible: number;
  candidates: number;
  candidateLimit: number;
  neighbors: number;
  groupLimit: number;
}

export interface SimilarGroup {
  groupId: string;
  anchorPhash: string;
  maxDistance: number;
  count: number;
  items: DuplicateMediaItem[];
}

export interface MemoryYearGroup {
  year: number;
  yearsAgo: number;
  dayBucket: string;
  count: number;
  items: MediaItem[];
}

export type FolderExclusionScope = 'none' | 'global' | 'allPhotos';

export interface FolderAlbumNode {
  libraryId: number;
  name: string;
  folderPath: string;
  directCount: number;
  totalCount: number;
  coverMediaId: number | null;
  children: FolderAlbumNode[];
  exclusionScope?: FolderExclusionScope;
  effectiveAllPhotosOnly?: boolean;
  isExcluded?: boolean;
  effectiveExcluded?: boolean;
  isLocked?: boolean;
  effectiveLocked?: boolean;
  isUnlocked?: boolean;
  lockedByPath?: string | null;
}

export interface LibraryFolderTree {
  libraryId: number;
  libraryName: string;
  rootPath: string;
  totalCount: number;
  directCount: number;
  children: FolderAlbumNode[];
  exclusionScope?: FolderExclusionScope;
  isExcluded?: boolean;
  isLocked?: boolean;
  isUnlocked?: boolean;
}

export interface FolderPrivacyRuleItem {
  libraryId: number;
  libraryName: string;
  folderPath: string;
  exclusionScope: FolderExclusionScope;
  isExcluded: boolean;
  isLocked: boolean;
  isUnlocked: boolean;
  lockUpdatedAt: string | null;
  updatedAt: string;
}

export interface FolderPrivacyListResponse {
  rules: FolderPrivacyRuleItem[];
  unlockedCount: number;
}

export interface ImportDuplicateInfo {
  filename: string;
  sourcePath?: string;
  fileSize: number;
  existingMediaId: number;
  existingLibrary: string;
  existingPath: string;
}

export interface ClientDuplicateCheckItem {
  key: string;
  filename: string;
  fileSize: number;
  quickHash: string;
  fullHash?: string;
  liveFileSize?: number;
  liveQuickHash?: string;
  liveFullHash?: string;
}

export interface ClientDuplicateMatch extends ImportDuplicateInfo {
  key: string;
}

export interface ClientDuplicateCheckRequest {
  libraryId?: number | null;
  targetFolderPath?: string;
  items: ClientDuplicateCheckItem[];
}

export interface ClientDuplicateCheckResponse {
  duplicates: ClientDuplicateMatch[];
  needFullHashKeys: string[];
}

export interface LocalImportProgress {
  jobId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  phase: 'discovering' | 'importing' | 'done';
  processed: number;
  total: number;
  importedCount: number;
  duplicateCount: number;
  errorCount: number;
  importedBytes: number;
  currentFile: string | null;
  result?: (ImportResult & { stats: LibraryStats }) | null;
  error?: string | null;
}

export interface LocalImportPreview {
  sourcePath: string;
  totalFiles: number;
  newFilesCount: number;
  newFilesBytes: number;
  duplicateCount: number;
  duplicateBytes: number;
  unsupportedCount: number;
  unsupportedFiles: string[];
  errors: string[];
  duplicates: ImportDuplicateInfo[];
  sampleNewFiles: Array<{
    relPath: string;
    filename: string;
    fileSize: number;
    mediaType: MediaType;
  }>;
}

export interface ImportResult {
  /** One receipt per multipart input in original request order, including both members of a Live Photo. */
  fileResults?: Array<{ index: number; status: 'imported' | 'duplicate' | 'failed' | 'unsupported'; error?: string }>;
  totalScanned: number;
  importedCount: number;
  duplicateCount: number;
  trashedDuplicateCount?: number;
  skippedUnsupported: number;
  unsupportedFiles: string[];
  errorCount: number;
  importedBytes: number;
  duplicates: ImportDuplicateInfo[];
  /** Client-side album targets beyond the bounded detail list. */
  additionalDuplicateIds?: number[];
  errors: string[];
}

export interface MoveToFolderResult {
  movedCount: number;
  copiedCount: number;
  skippedCount: number;
  errors: string[];
}

export type ExportQuality = 'original' | 'high' | 'medium';

export interface ExportRequest {
  expectedCount?: number;
  scope: 'selection' | 'folder' | 'filter';
  mediaIds?: number[];
  libraryId?: number;
  folderPath?: string;
  includeSubfolders?: boolean;
  filter?: MediaFilterParams;
  quality: ExportQuality;
  preserveFolders: boolean;
  includeLiveVideo: boolean;
  zipName?: string;
  destPath?: string;
  skipExisting?: boolean;
}

export interface LocalExportResult {
  exportedCount: number;
  skippedExistingCount: number;
  totalBytes: number;
  destPath: string;
  errors: string[];
}

export type BatchActionType =
  | 'favorite'
  | 'unfavorite'
  | 'rate'
  | 'addToAlbum'
  | 'removeFromAlbum'
  | 'addTag'
  | 'removeTag'
  | 'markOrganized'
  | 'unmarkOrganized'
  | 'trash'
  | 'restore';

export interface BatchActionRequest {
  tagId?: number;
  expectedTagPath?: string;
  expectedEditPages?: string[];
  requireAll?: boolean;
  expectedSourceVersions?: Record<string, string>;
  mediaIds: number[] | 'all_trashed';
  action: BatchActionType;
  rating?: number;
  albumId?: number;
  tagPath?: string;
}

export interface TrashRestoreIssue {
  mediaId: number;
  reason: 'offline' | 'missing' | 'system-trash' | 'changed' | 'unreadable';
}

export interface TrashUndo {
  mediaIds: number[];
  operationId: string;
}

export interface BatchActionResult {
  ok: boolean;
  affected: number;
  stats: LibraryStats;
  restoredIds?: number[];
  trashUndo?: TrashUndo;
  restoreIssues?: TrashRestoreIssue[];
}

export interface PurgeRequest {
  mediaIds: number[] | 'all_trashed';
  confirm: boolean;
  planId?: string;
}

export interface PurgePreview {
  planId: string;
  count: number;
  bytes: number;
}

export interface PurgeResult {
  purgedCount: number;
  /** Bytes moved without a retained source copy. Actual OS trash reclamation may occur later. */
  freedBytes: number;
  retainedBytes: number;
  errors: string[];
}

export interface MemoriesResponse {
  memories: MemoryYearGroup[];
  isNearbyFallback: boolean;
}

export interface LocationCluster {
  locationName: string;
  count: number;
  avgLat: number | null;
  avgLng: number | null;
  coverMediaId: number | null;
  coverMtimeMs?: number;
  latestTakenAt: string;
}

export interface GpsPointCluster {
  key: string;
  lat: number;
  lng: number;
  bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  count: number;
  locationName: string | null;
  coverMediaId: number | null;
  coverMtimeMs?: number;
}

export interface LocationsSummaryResponse {
  totalWithGps: number;
  totalWithLocation: number;
  totalCities: number;
  cities: LocationCluster[];
  points: GpsPointCluster[];
}

export interface SmartAlbum {
  id: number;
  name: string;
  icon: string;
  filter: MediaFilterParams;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BatchDateRequest extends HistoricalDatePatch {
  expectedEditPages?: string[];
  requireAll?: boolean;
  mediaIds: number[];
  mode: 'offset' | 'set' | 'keep';
  offsetMinutes?: number;
  takenAt?: string;
  /** Evaluate each resulting instant in this zone, including DST changes. */
  timeZone?: string;
  incrementSeconds?: number;
  locationName?: string | null;
}

export interface StorageMediaItem extends MediaItem {
  relPath: string;
  folderPath: string;
  libraryName: string;
  ext: string;
  livePhotoSize: number | null;
}

export interface StorageBreakdownResponse {
  totalBytes: number;
  totalCount: number;
  photoBytes: number;
  photoCount: number;
  videoBytes: number;
  videoCount: number;
  screenshotBytes: number;
  screenshotCount: number;
  rawBytes: number;
  rawCount: number;
  livePhotoBytes: number;
  trashBytes: number;
  trashCount: number;
  retainedBytes?: number;
  retainedPlanId?: string;
  retainedDirCount?: number;
  unverifiedOriginals?: string[];
  byLibrary: Array<{
    libraryId: number;
    name: string;
    totalBytes: number;
    itemCount: number;
  }>;
  largestItems: StorageMediaItem[];
}

export interface RotateMediaResult {
  originalBackup: string;
  media: MediaDetail;
  rotatedAngle: number;
}

export interface MediaFaceItem {
  id: number;
  mediaId: number;
  personId: number | null;
  personName: string | null;
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  confidence: number;
}

export interface PersonSummary {
  id: number;
  name: string | null;
  displayName: string;
  coverFaceId: number | null;
  faceCount: number;
  mediaCount: number;
  isHidden: boolean;
  sampleFaceIds: number[];
  latestTakenAt: string | null;
}

export type AiTaskKey = 'clip' | 'face' | 'ocr';

export interface AiTaskStatus {
  key: AiTaskKey;
  running: boolean;
  paused: boolean;
  modelLoaded: boolean;
  processed: number;
  total: number;
  pending: number;
  /** Photos already detected but still waiting for face grouping. Included in pending. */
  pendingClustering?: number;
  currentFile: string | null;
  lastError: string | null;
  downloadProgress?: number | null;
  downloadMessage?: string | null;
}

export interface ClipModelCacheStatus {
  modelId: string;
  cacheDir: string;
  visionCached: boolean;
  textCached: boolean;
  cached: boolean;
  sizeBytes: number;
  downloading: boolean;
  receivedBytes?: number;
  bytesPerSecond?: number;
  downloadProgress: number | null;
  downloadMessage: string | null;
  lastError: string | null;
}

export interface AiStatusResponse {
  vectorLoadProgress?: number | null;
  enabled: boolean;
  hfMirror: 'official' | 'mirror';
  ocrScope: 'screenshots' | 'all';
  modelId: string;
  clipModel: ClipModelCacheStatus;
  totalPhotos: number;
  tasks: {
    clip: AiTaskStatus;
    face: AiTaskStatus;
    ocr: AiTaskStatus;
  };
  peopleCount: number;
  facesCount: number;
  ocrWithTextCount: number;
}

export interface SemanticSearchFolder {
  libraryId: number;
  folderPath: string;
  includeSubfolders: boolean;
}

export interface SemanticSearchItem {
  media: MediaItem;
  score: number;
}

export interface SemanticSearchResponse {
  query: string;
  model: string;
  indexedCount: number;
  totalPhotos: number;
  elapsedMs: number;
  items: SemanticSearchItem[];
}

export interface ChunkedUploadInitResponse {
  uploadId: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
}

export interface BackupArchiveItem {
  indexedCount?: number;
  identityCoverage?: { identified: number; unverified: number };
  filename: string;
  sizeBytes: number;
  createdAt: string;
  downloadUrl: string;
}

export interface BackupProgress {
  active: boolean;
  mode?: 'backup' | 'restore';
  phase: 'preparing' | 'fingerprinting' | 'packing' | 'restoring' | 'matching';
  done: number;
  total: number;
}

export interface BackupSummaryResponse {
  dbBytes: number;
  cacheBytes: {
    thumbsSm: number;
    thumbsLg: number;
    faces: number;
    videoPreviews: number;
    aiModels: number;
    total: number;
  };
  counts: {
    totalMedia: number;
    favorites: number;
    rated: number;
    albums: number;
    smartAlbums: number;
    tags: number;
    people: number;
    ocrWithText: number;
    users: number;
  };
  backups: BackupArchiveItem[];
}

export interface BackupRestoreResult {
  ok: boolean;
  planId?: string;
  restoredMediaMeta: number;
  restoredOriginals: number;
  skippedOriginals: number;
  personConflicts: number;
  matchedFaces: number;
  preservedFaces: number;
  missingMedia: number;
  ambiguousMedia: number;
  restoredAlbums: number;
  albumConflicts: number;
  restoredTags: number;
  skippedPrivateMedia: number;
  legacyPrivacy: boolean;
  skippedTags: number;
  skippedTagLinks: number;
  restoredSmartAlbums: number;
  restoredPeople: number;
  restoredFaces: number;
  skippedFaces: number;
  safetyBackupFilename: string;
}

export type IngestStructureMode = 'flat' | 'preserve' | 'by_month';
export type IngestDuplicateAction = 'keep' | 'trash';

export interface IngestWatcherProgress {
  phase: 'inspecting' | 'discovering' | 'importing' | 'handoff' | 'cleaning';
  processed: number;
  total: number;
  importedCount: number;
  duplicateCount: number;
  errorCount: number;
  importedBytes: number;
  currentFile: string | null;
  startedAt: string;
}

export interface SourceCleanupCandidateItem {
  relPath: string;
  filename: string;
  fileSize: number;
  isLivePhoto: boolean;
  existingMediaId: number;
  existingLibrary: string;
  existingPath: string;
}

export interface SourceCleanupPreview {
  planId?: string;
  sourcePath: string;
  blockedByActiveTransfer: boolean;
  activeTransferReason: string | null;
  pendingTransferRequests: number;
  youngFileCount: number;
  verifiedDuplicateCount: number;
  verifiedDuplicateBytes: number;
  verifiedDuplicates: SourceCleanupCandidateItem[];
  unbackedMediaCount: number;
  unbackedMediaBytes: number;
  verifiedRetainedCount: number;
  verifiedRetainedBytes: number;
  unverifiedRetainedCount: number;
  unverifiedRetainedBytes: number;
  emptyDirCount: number;
  otherFileCount: number;
  errors: string[];
}

export interface SourceCleanupRequest {
  planId?: string;
  confirm: boolean;
  cleanDuplicates?: boolean;
  cleanRetained?: boolean;
  pruneEmptyDirs?: boolean;
}

export interface SourceCleanupResult {
  trashedDuplicateCount: number;
  trashedDuplicateBytes: number;
  skippedDuplicateCount: number;
  cleanedRetainedCount: number;
  cleanedRetainedBytes: number;
  unverifiedRetainedCount: number;
  removedEmptyDirCount: number;
  errorCount: number;
  errors: string[];
}

export interface IngestRunLogItem {
  id: number;
  watcherId: number;
  ranAt: string;
  status: string;
  importedCount: number;
  duplicateCount: number;
  trashedDuplicateCount: number;
  errorCount: number;
  importedBytes: number;
  errorMessage: string | null;
}

export interface IngestWatcher {
  id: number;
  name: string;
  sourcePath: string;
  targetLibraryId: number;
  targetLibraryName: string;
  targetFolderPath: string;
  structureMode: IngestStructureMode;
  duplicateAction: IngestDuplicateAction;
  autoIndexAi: boolean;
  pollIntervalSec: number;
  enabled: boolean;
  isSourceOnline: boolean;
  isTargetOnline: boolean;
  isRunning: boolean;
  keptDuplicateCount?: number;
  pendingTransferCount?: number;
  progress?: IngestWatcherProgress | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  totalImported: number;
  totalDuplicates: number;
  recentRuns?: IngestRunLogItem[];
  createdAt: string;
  updatedAt: string;
}

export interface IngestWatcherCreateRequest {
  name?: string;
  sourcePath: string;
  targetLibraryId: number;
  targetFolderPath?: string;
  structureMode?: IngestStructureMode;
  duplicateAction?: IngestDuplicateAction;
  autoIndexAi?: boolean;
  pollIntervalSec?: number;
  enabled?: boolean;
}

export interface IngestWatcherUpdateRequest {
  name?: string;
  targetLibraryId?: number;
  targetFolderPath?: string;
  structureMode?: IngestStructureMode;
  duplicateAction?: IngestDuplicateAction;
  autoIndexAi?: boolean;
  pollIntervalSec?: number;
  enabled?: boolean;
}

export interface IngestRunResult {
  watcher: IngestWatcher;
  deferred?: boolean;
  deferredReason?: string;
  cancelled?: boolean;
  cleanedRetainedCount?: number;
  removedEmptyDirCount?: number;
  totalScanned: number;
  importedCount: number;
  duplicateCount: number;
  trashedDuplicateCount: number;
  skippedUnsupported: number;
  errorCount: number;
  importedBytes: number;
  errors: string[];
}

export interface TransferPairingRequest {
  endpoint: string;
  galleryOrigin?: string;
  token?: string;
  generateToken?: boolean;
  watcherId?: number | null;
}

export interface ReceiverSetup {
  state: 'unavailable' | 'unseen' | 'stale' | 'unbound' | 'mismatch' | 'matched';
  observedAt: number | null;
  primaryReady: boolean;
  backupMounted: boolean;
  syntheticOnly: boolean;
}

export interface TransferPairingResponse {
  targetLabel?: string | null;
  endpoint: string;
  token: string;
  pairingUri: string;
  qrSvg: string;
  exportDir: string | null;
  envSnippet: string;
  /** Node --env-file input. Older versions supply only the shell command. */
  envFile?: string;
}

export interface ActiveSessionInfo {
  tokenHash: string;
  userId: number | null;
  username: string;
  displayName: string;
  role: UserRole;
  userAgent: string;
  ip: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  isCurrent: boolean;
}

export interface AuditLogEntry {
  id: number;
  createdAt: string;
  actorUserId: number | null;
  actorUsername: string;
  actorRole: string;
  action: string;
  target: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

export interface DbSnapshotItem {
  legacyCLI?: boolean;
  status: 'verified' | 'unchecked' | 'missing' | 'invalid';
  checkedAt?: string;
  revision?: string;
  name: string;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  schemaVersion: number;
  appVersion: string;
  automatic: boolean;
  verified: boolean;
  sourcePath: string;
  counts: Record<string, number>;
}

export interface BackupHealth {
  originals: { indexed: number; bytes: number; missing: number };
  receipts: { verified: number; pending: number; failures: number; lastVerifiedAt: number | null };
  storage: { dataFree: number | null; backupFree: number | null; sameVolume: boolean | null; low: boolean };
  schedule: { intervalHours: number; keep: number; nextDueAt: string | null; lastFailure: string | null };
  metadata: { intervalHours: number; lastAutomaticAt: string | null };
  rehearsal: { at: string; ok: boolean; revision: string } | null;
  running: boolean;
}

export interface DatabaseSnapshotResponse {
  items: DbSnapshotItem[];
  health: BackupHealth;
}
