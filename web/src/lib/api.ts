import { debugFallback } from './debug';
import type { CollectionDeletionPreview, CollectionKind } from './collectionDeletion';
import type { ReviewedVersion } from './trashReview';
import { galleryFetch, sessionProof, transferDevice } from './gallerySession';
import { decodeThumbBatchBinary, decodeTimelineSkeletonBinary } from '../../../shared/timelineBinary';
import type {
  ActiveSessionInfo, AuditLogEntry, DbSnapshotItem, DatabaseSnapshotResponse, ReceiverSetup, TriageExchange, TriageSnapshot, AiStatusResponse, AiTaskKey, AlbumNode, AuthStatusResponse, BackupArchiveItem, BackupProgress, BackupRestoreResult,
  BackupSummaryResponse, BatchActionRequest, BatchActionResult, BatchDateRequest, ChunkedUploadInitResponse,
  ClearCacheResult, ClearCacheTarget, ClientDuplicateCheckRequest, ClientDuplicateCheckResponse,
  DirBrowseResponse, DuplicateGroup, DuplicateReview, ExportRequest, FamilyUser, FolderPrivacyListResponse, FolderPrivacyRuleItem,
  ImportResult, IngestDuplicateAction, IngestRunResult, IngestWatcher, IngestWatcherCreateRequest, IngestWatcherUpdateRequest, Library,
  LibraryFolderTree, LibraryStats, LocalExportResult, LocalImportPreview, LocalImportProgress, LocationsSummaryResponse, MediaDetail,
  MediaFilterParams, MediaItem, MediaMetadataPatch, MediaType, MemoriesResponse, MoveToFolderResult, NetworkInfo,
  PersonSummary, PhotoTransformRequest, PhotoTransformResult, PublicShareResponse, PurgePreview, PurgeRequest, PurgeResult,
  RotateMediaResult, SemanticSearchFolder, SemanticSearchResponse, ShareItem, SimilarGroup, SimilarSearchCoverage, SmartAlbum, SoftwareUpdateStatus,
  SourceCleanupPreview, SourceCleanupRequest, SourceCleanupResult, StorageBreakdownResponse, SystemDiagnostics, SystemInfo, TagItem, TimelineBucketsResponse, TimelineItemsResponse, TimelineSkeletonData, TransferPairingRequest, TransferPairingResponse, UserRole,
} from './types';

export class ApiHttpError extends Error {
  status: number;
  authRequired: boolean;
  folderLocked: boolean;
  partialResult?: ImportResult;
  restoreIssues?: BatchActionResult['restoreIssues'];
  constructor(message: string, status: number, authRequired = false, folderLocked = false) {
    super(message);
    this.status = status;
    this.authRequired = authRequired;
    this.folderLocked = folderLocked;
  }
}

async function ensureResponseOk(res: Response): Promise<void> {
  if (res.ok) return;
  let msg = `请求失败 (${res.status})`;
  let authRequired = false;
  let folderLocked = false;
  let restoreIssues: BatchActionResult['restoreIssues'];
  try {
    const data = (await res.json()) as Partial<BatchActionResult> & {
      error?: string; authRequired?: boolean; folderLocked?: boolean;
    };
    if (data?.error) msg = data.error;
    if (data?.authRequired) authRequired = true;
    if (data?.folderLocked) folderLocked = true;
    // A page with no restorable files has no stats. Keep its per-file
    // receipt separate from ordinary version or permission conflicts.
    if (res.status === 409 && !authRequired && !folderLocked && Array.isArray(data?.restoreIssues) &&
        !data.ok && !data.trashUndo && (data.affected === undefined || data.affected === 0) &&
        (data.restoredIds === undefined || (Array.isArray(data.restoredIds) && !data.restoredIds.length))) {
      restoreIssues = data.restoreIssues;
    }
  } catch { /* ignore non-json */ debugFallback('api.parseErrorResponse'); }
  const error = new ApiHttpError(msg, res.status, authRequired, folderLocked);
  if (restoreIssues) error.restoreIssues = restoreIssues;
  throw error;
}

async function handleResponse<T>(res: Response): Promise<T> {
  await ensureResponseOk(res);
  return (await res.json()) as T;
}

export const apiGet = async <T>(url: string, signal?: AbortSignal): Promise<T> =>
  handleResponse<T>(await galleryFetch(url, { signal, credentials: 'same-origin' }));

export const apiGetBinary = async (url: string, signal?: AbortSignal): Promise<ArrayBuffer> => {
  const res = await galleryFetch(url, { signal, credentials: 'same-origin' });
  await ensureResponseOk(res);
  return res.arrayBuffer();
};

async function apiRequest<T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return handleResponse<T>(await galleryFetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
    signal,
  }));
}

export const apiPost = <T>(url: string, body?: unknown, signal?: AbortSignal) => apiRequest<T>('POST', url, body, signal);
export const apiPatch = <T>(url: string, body: unknown) => apiRequest<T>('PATCH', url, body);
export const apiPut = <T>(url: string, body: unknown) => apiRequest<T>('PUT', url, body);
export const apiDelete = <T>(url: string, body?: unknown) => apiRequest<T>('DELETE', url, body);

function toQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === false) continue;
    qs.set(k, v === true ? '1' : String(v));
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

// Older servers ignore tagId. Only a server that recognizes the guard may
// lift matchNone, and a genuinely empty intersection must always stay empty.
function tagFilterGuard({ tagId, matchNone }: MediaFilterParams) {
  return {
    matchNone: tagId === undefined ? matchNone : true,
    requireTagId: tagId !== undefined && Number.isSafeInteger(tagId) && tagId > 0 && !matchNone ? true : undefined,
  };
}

function exportPayload(payload: ExportRequest): ExportRequest {
  const { filter } = payload;
  if (!filter) return payload;
  const tagPath = filter.tagId === undefined ? filter.tagPath : undefined;
  return { ...payload, filter: { ...filter, tagPath, ...tagFilterGuard(filter) } };
}

export function buildFilterQuery(f: MediaFilterParams): string {
  const hasBox = f.minLat !== undefined && f.maxLat !== undefined && f.minLng !== undefined && f.maxLng !== undefined;
  return toQuery({
    allPhotosView: f.allPhotosView,
    ...tagFilterGuard(f),
    type: f.mediaType || undefined,
    favorite: f.favoriteOnly,
    inbox: f.inboxOnly,
    trashed: f.trashedOnly,
    screenshots: f.screenshotsOnly,
    groupPhotosOnly: f.groupPhotosOnly,
    outsideAlbumsOnly: f.outsideAlbumsOnly,
    city: f.city || undefined,
    rawOnly: f.rawOnly,
    hasLivePhotoOnly: f.hasLivePhotoOnly,
    minRating: f.minRating || undefined,
    minFileSizeBytes: f.minFileSizeBytes || undefined,
    maxFileSizeBytes: f.maxFileSizeBytes || undefined,
    recentDays: f.recentDays || undefined,
    albumId: f.albumId,
    includeSubAlbums: f.includeSubAlbums === false ? '0' : undefined,
    tagPath: f.tagId === undefined ? f.tagPath || undefined : undefined,
    tagId: f.tagId,
    location: f.location || undefined,
    namedLocationOnly: f.namedLocationOnly,
    minLat: hasBox ? f.minLat : undefined,
    maxLat: hasBox ? f.maxLat : undefined,
    minLng: hasBox ? f.minLng : undefined,
    maxLng: hasBox ? f.maxLng : undefined,
    overviewBucket: f.overviewBucket || undefined,
    dateFrom: f.dateFrom || undefined,
    dateTo: f.dateTo || undefined,
    libraryId: f.libraryId,
    folderPath: f.folderPath,
    includeSubfolders: f.includeSubfolders,
    search: f.search || undefined,
    personId: f.personId || undefined,
  });
}

function appendQuery(filter: MediaFilterParams, extra: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams(buildFilterQuery(filter));
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) params.set(k, String(v));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function vectorQuery(limit: number, folder?: SemanticSearchFolder, q?: string): URLSearchParams {
  const params = new URLSearchParams();
  if (q !== undefined) params.set('q', q);
  params.set('limit', String(limit));
  if (folder) {
    params.set('libraryId', String(folder.libraryId));
    params.set('folderPath', folder.folderPath);
    params.set('includeSubfolders', folder.includeSubfolders ? '1' : '0');
  }
  return params;
}

export const api = {
  getAuthStatus: () => apiGet<AuthStatusResponse>('/api/auth/status'),
  setupAdmin: (username: string, passcode: string) =>
    apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/setup', { username, passcode }),
  loginAdmin: (passcode: string, username?: string) =>
    apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/login', {
      passcode, ...(username?.trim() ? { username: username.trim() } : {}),
    }),
  logoutAdmin: () => apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/logout'),
  updateAdminPasscode: (payload: { newPasscode?: string | null; requireOnLoopback?: boolean; currentPasscode?: string }) =>
    apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/passcode', payload),
  getUsers: (signal?: AbortSignal) => apiGet<{ users: FamilyUser[] }>('/api/users', signal),
  createUser: (payload: { username: string; displayName: string; role: UserRole; passcode: string; allowedLibraryIds?: number[] | null }) =>
    apiPost<{ user: FamilyUser }>('/api/users', payload),
  updateUser: (id: number, patch: { displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null; isActive?: boolean }) =>
    apiPatch<{ user: FamilyUser }>(`/api/users/${id}`, patch),
  deleteUser: (id: number, albums: number[] = []) => apiDelete<{ ok: boolean }>(`/api/users/${id}?transferAlbums=${albums.join(',')}`),

  getSystemInfo: (signal?: AbortSignal) => apiGet<SystemInfo>('/api/system/info', signal),
  getSoftwareUpdates: (signal?: AbortSignal) => apiGet<SoftwareUpdateStatus>('/api/system/updates', signal),
  checkSoftwareUpdates: (signal?: AbortSignal) => apiPost<SoftwareUpdateStatus>('/api/system/updates/check', undefined, signal),
  getSystemDiagnostics: (refresh = false, signal?: AbortSignal) =>
    apiGet<SystemDiagnostics>(`/api/system/diagnostics${refresh ? '?refresh=1' : ''}`, signal),
  clearSystemCache: (targets: ClearCacheTarget[]) =>
    apiPost<ClearCacheResult>('/api/system/clear-cache', { targets }),
  getNetworkInfo: (signal?: AbortSignal) => apiGet<NetworkInfo>('/api/system/network', signal),
  browseDirs: (dirPath?: string, signal?: AbortSignal) =>
    apiGet<DirBrowseResponse>(`/api/system/browse-dirs${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`, signal),

  getLibraries: (signal?: AbortSignal) => apiGet<{ libraries: Library[] }>('/api/libraries', signal),
  addLibrary: (rootPath: string, name?: string) => apiPost<{ library: Library }>('/api/libraries', { rootPath, name }),
  deleteLibrary: (id: number) => apiDelete<{ ok: boolean }>(`/api/libraries/${id}`),
  verifyLibraryIndex: (id: number) => apiPost<{ ok: boolean }>(`/api/libraries/${id}/scan?verifyIndex=1`),
  scanLibrary: (id: number, forcePrune = false) => apiPost<{ ok: boolean }>(`/api/libraries/${id}/scan${forcePrune ? '?forcePrune=1' : ''}`),
  scanAll: () => apiPost<{ ok: boolean }>('/api/libraries/scan-all'),

  getTriageProgress: (signal?: AbortSignal, summary = false) =>
    apiGet<TriageExchange>('/api/mobile/pick-draft' + (summary ? '?summary=1' : ''), signal),
  saveTriageProgress: (draft: TriageSnapshot | null, revision: string | null, signal?: AbortSignal) =>
    apiPost<TriageExchange>('/api/mobile/pick-draft', { revision, draft, summary:true }, signal),
  getTimelineBuckets: (filter: MediaFilterParams, signal?: AbortSignal) =>
    apiGet<TimelineBucketsResponse>(`/api/timeline/buckets${buildFilterQuery(filter)}`, signal),
  getTimelineSkeleton: async (filter: MediaFilterParams, signal?: AbortSignal, groupBy: 'month' | 'day' = 'month'): Promise<TimelineSkeletonData> =>
    decodeTimelineSkeletonBinary(await apiGetBinary(`/api/timeline/skeleton${appendQuery(filter, { groupBy: groupBy === 'day' ? 'day' : undefined })}`, signal)),
  checkTimelineItems: async (ids: number[], versions: Record<string,string>, signal?: AbortSignal, selectionRevision?: number) => {
    try {
      const result = await apiPost<{removed:number[]}>('/api/timeline/check-items', { ids, versions, selectionRevision }, signal);
      if (!Array.isArray(result?.removed)) throw new Error('无法核对挑片范围，请重试');
      return result.removed;
    } catch (error) {
      if (error instanceof ApiHttpError && error.status === 404) return undefined;
      throw error;
    }
  },
  getTimelineItemsByIds: (ids: number[], filter: MediaFilterParams, signal?: AbortSignal, contentKey?: '1' | 'verify', selectionRevision?: number) =>
    apiGet<TimelineItemsResponse>(`/api/timeline/items${appendQuery(filter, { ids: ids.join(','), contentKey, selectionRevision })}`, signal),
  getSmallThumbBatch: async (ids: number[], signal?: AbortSignal) => {
    const res = await galleryFetch(`/api/media/thumbs/sm-batch?ids=${ids.join(',')}`, { signal, credentials: 'same-origin' });
    await ensureResponseOk(res);
    const batch = decodeThumbBatchBinary(await res.arrayBuffer());
    return Object.assign(batch, { persistAllowed: res.headers.get('X-Lumina-Persist-Allowed') === '1' });
  },
  getBucketMedia: (bucket: string, filter: MediaFilterParams, signal?: AbortSignal, page: { offset?: number; cursor?: string; direction?: 'prev' | 'next' } = {}) =>
    apiGet<{ bucket: string; items: MediaItem[]; nextCursor: string | null }>(`/api/timeline/bucket/${encodeURIComponent(bucket)}${appendQuery(filter, page)}`, signal),
  getPickSelection: (filter: MediaFilterParams, signal?: AbortSignal) =>
    apiGet<{ buckets: Array<{ bucket: string; ids: number[] }>; selectionRevision?: number }>(
      `/api/timeline/selection${appendQuery(filter, { picking: 1 })}`, signal),
  getTimelineSelection: (filter: MediaFilterParams, range?: [string, string], signal?: AbortSignal, groupBy: 'month' | 'day' = 'month') =>
    apiGet<{ buckets: Array<{ bucket: string; ids: number[] }> }>(`/api/timeline/selection${appendQuery(filter, { groupBy, firstBucket: range?.[0], lastBucket: range?.[1] })}`, signal),
  getDuplicates: (signal?: AbortSignal) => apiGet<{ groups: DuplicateGroup[] }>('/api/timeline/duplicates', signal),
  getSimilar: (maxDistance = 8, signal?: AbortSignal) =>
    apiGet<{ groups: SimilarGroup[]; missingPhashCount: number; coverage: SimilarSearchCoverage }>(`/api/timeline/similar?maxDistance=${maxDistance}`, signal),
  getMemories: (signal?: AbortSignal) => apiGet<MemoriesResponse>('/api/timeline/memories?allPhotosView=1', signal),
  getLocations: (signal?: AbortSignal) => apiGet<LocationsSummaryResponse>('/api/timeline/locations', signal),
  getLocationClusters: (params: { minLat: number; maxLat: number; minLng: number; maxLng: number; zoom: number }, signal?: AbortSignal) =>
    apiGet<{ points: LocationsSummaryResponse['points']; totalInView: number; cellDeg: number }>(
      `/api/timeline/locations/clusters${toQuery(params)}`,
      signal,
    ),
  getStorage: (params?: { type?: MediaType; minMb?: number; screenshots?: boolean; rawOnly?: boolean; limit?: number; skipRetained?: boolean }, signal?: AbortSignal) =>
    apiGet<StorageBreakdownResponse>(`/api/timeline/storage${toQuery({
      type: params?.type, minMb: params?.minMb || undefined, screenshots: params?.screenshots, rawOnly: params?.rawOnly, limit: params?.limit || undefined, skipRetained: params?.skipRetained ? 1 : undefined,
    })}`, signal),
  cleanRetainedBackups: (planId: string) => apiPost<{ cleanedCount: number; freedBytes: number; errors: string[] }>('/api/timeline/storage/clean-retained',{planId}),

  splitLivePhoto: (id: number) => apiPost<{ media: MediaDetail; videoIndexed: boolean }>(`/api/media/${id}/split-live?spaces=1`),
  getMediaDetail: (id: number, signal?: AbortSignal) => apiGet<MediaDetail>(`/api/media/${id}?spaces=1`, signal),
  updateMedia: (id: number, patch: MediaMetadataPatch) => apiPatch<MediaDetail>(`/api/media/${id}?spaces=1`,
    patch.takenAt === undefined ? patch : { ...patch, timeZone: patch.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone }),
  batchMedia: (req: BatchActionRequest) => apiPost<BatchActionResult>('/api/media/batch',
    req.action === 'restore' || req.action === 'trash' ? req : { requireAll: true, ...req }),
  trashChecked: (expected: ReviewedVersion[], keeper?: ReviewedVersion) =>
    apiPost<BatchActionResult>('/api/media/batch', {
      action: keeper ? 'trashCompared' : 'trashChecked', mediaIds: expected.map(item => item.id), expected, keeper,
    }),
  restoreChecked: (expected: ReviewedVersion[]) =>
    apiPost<BatchActionResult>('/api/media/batch', {
      action: 'restoreChecked', mediaIds: expected.map(item => item.id), expected,
    }),
  trashDuplicates: (mediaIds: number[], groups: DuplicateReview[]) =>
    apiPost<BatchActionResult>('/api/media/batch', { action:'trashDuplicates', mediaIds, groups }),
  undoTrash: (receipt: NonNullable<BatchActionResult['trashUndo']>) =>
    apiPost<BatchActionResult>('/api/media/batch', { ...receipt, action:'undoTrash' }),
  previewBatchDate: (mediaIds: number[], signal?: AbortSignal) =>
    apiPost<{ expectedEditPages: string[]; sampleItem: MediaItem }>('/api/media/batch-date/preview', { mediaIds }, signal),
  batchDate: (req: BatchDateRequest & { expectedEditPages: string[] }) =>
    apiPost<{ ok: boolean; affected: number }>('/api/media/batch-date', {
      ...req, requireAll: true,
      timeZone: req.mode === 'keep' ? undefined : req.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  rotateMedia: (id: number, angle: 90 | 180 | 270) => apiPost<RotateMediaResult>(`/api/media/${id}/rotate?spaces=1`, { angle }),
  transformMedia: (id: number, payload: PhotoTransformRequest) => apiPost<PhotoTransformResult>(`/api/media/${id}/transform?spaces=1`, payload),
  revertMediaOriginal: (id: number) => apiPost<{ ok: boolean; media: MediaDetail }>(`/api/media/${id}/revert-original?spaces=1`, {}),
  previewPurge: (mediaIds: PurgeRequest['mediaIds'], signal?: AbortSignal) =>
    apiPost<PurgePreview>('/api/media/purge/preview', { mediaIds }, signal),
  purgeMedia: (req: PurgeRequest & { planId: string }) => apiPost<PurgeResult>('/api/media/purge', req),

  getSmartAlbums: (signal?: AbortSignal) => apiGet<{ smartAlbums: SmartAlbum[] }>('/api/smart-albums', signal),
  createSmartAlbum: (payload: { name: string; icon?: string; filter: MediaFilterParams }) =>
    apiPost<{ id: number; smartAlbums: SmartAlbum[] }>('/api/smart-albums', payload),
  updateSmartAlbum: (id: number, payload: { name?: string; icon?: string; filter?: MediaFilterParams }) =>
    apiPatch<{ smartAlbums: SmartAlbum[] }>(`/api/smart-albums/${id}`, payload),
  deleteSmartAlbum: (id: number) => apiDelete<{ ok: boolean; smartAlbums: SmartAlbum[] }>(`/api/smart-albums/${id}`),

  getAlbums: (signal?: AbortSignal) => apiGet<{ albums: AlbumNode[] }>('/api/albums', signal),
  createAlbum: (name: string, parentId?: number | null, description?: string) =>
    apiPost<{ id: number; albums: AlbumNode[] }>('/api/albums', { name, parentId, description }),
  createAlbumFromSelection: (name: string, mediaIds: number[]) =>
    apiPost<{ id: number; addedCount: number; albums: AlbumNode[] }>('/api/albums', { name, mediaIds }),
  updateAlbum: (id: number, patch: { name?: string; parentId?: number | null; coverMediaId?: number | null }) =>
    apiPatch<{ albums: AlbumNode[] }>(`/api/albums/${id}`, patch),
  previewCollectionDeletion: (kind: CollectionKind, id: number, spaces = false) =>
    apiGet<CollectionDeletionPreview>(`/api/${kind}${kind === 'tags' && spaces ? '/spaces' : ''}/${id}/delete-preview`),
  deleteAlbum: (id: number, expectedVersion: string) =>
    apiDelete<{ ok: boolean; albums: AlbumNode[] }>(`/api/albums/${id}?expectedVersion=${encodeURIComponent(expectedVersion)}`),
  addAlbumMedia: (albumId: number, mediaIds: number[]) => apiPost<{ ok: boolean; albums: AlbumNode[] }>(`/api/albums/${albumId}/media`, { mediaIds }),

  getTags: (signal?: AbortSignal) => apiGet<{ tags: TagItem[]; tagSpacesSupported?: boolean }>('/api/tags?spaces=1', signal),
  createTag: (path: string, color?: string | null, space?: 'shared' | 'personal') =>
    apiPost<{ id: number; tags: TagItem[] }>(space ? '/api/tags/spaces' : '/api/tags', { path, color, space }),
  updateTag: (id: number, patch: { path?: string; color?: string | null }, spaces = false) =>
    apiPatch<{ tags: TagItem[] }>(`/api/tags/${spaces ? 'spaces/' : ''}${id}`, patch),
  deleteTag: (id: number, expectedVersion: string, spaces = false) =>
    apiDelete<{ ok: boolean; tags: TagItem[] }>(`/api/tags/${spaces ? 'spaces/' : ''}${id}?expectedVersion=${encodeURIComponent(expectedVersion)}`),

  getShares: (signal?: AbortSignal) => apiGet<{ shares: ShareItem[] }>('/api/shares', signal),
  createShare: (payload: {
    title?: string; shareType: 'album' | 'selection' | 'folder'; albumId?: number; libraryId?: number;
    folderPath?: string; mediaIds?: number[]; passcode?: string; allowDownload?: boolean; stripExif?: boolean; expiresInHours?: number | null;
  }) => apiPost<{ share: ShareItem }>('/api/shares', payload),
  deleteShare: (id: number) => apiDelete<{ ok: boolean }>(`/api/shares/${id}`),

  getFolderAlbumTree: (signal?: AbortSignal) => apiGet<{ libraries: LibraryFolderTree[] }>('/api/folder-albums/tree', signal),
  createFolderAlbum: (libraryId: number, parentPath: string, name: string) =>
    apiPost<{ libraryId: number; folderPath: string; libraries: LibraryFolderTree[] }>('/api/folder-albums/create', { libraryId, parentPath, name }),
  renameFolderAlbum: (libraryId: number, folderPath: string, newName: string) =>
    apiPost<{ folderPath: string; libraries: LibraryFolderTree[] }>('/api/folder-albums/rename', { libraryId, folderPath, newName }),
  moveFolderAlbum: (libraryId: number, folderPath: string, targetLibraryId: number, targetParentPath: string) =>
    apiPost<{ libraryId: number; folderPath: string; libraries: LibraryFolderTree[] }>('/api/folder-albums/move-folder', { libraryId, folderPath, targetLibraryId, targetParentPath }),
  setFolderAlbumCover: (libraryId: number, folderPath: string, coverMediaId: number | null) =>
    apiPost<{ ok: boolean; libraries: LibraryFolderTree[] }>('/api/folder-albums/cover', { libraryId, folderPath, coverMediaId }),
  previewFolderDeletion: (libraryId: number, folderPath: string) =>
    apiPost<{ planId: string; count: number }>('/api/folder-albums/delete/preview', { libraryId, folderPath }),
  deleteFolderAlbum: (libraryId: number, folderPath: string, mode: 'empty_only' | 'trash_contents', planId: string) =>
    apiPost<{ trashedMediaCount: number; removedDir: boolean; libraries: LibraryFolderTree[]; stats: LibraryStats }>('/api/folder-albums/delete/checked', { libraryId, folderPath, mode, planId }),
  moveMediaToFolder: (mediaIds: number[], targetLibraryId: number, targetFolderPath: string, mode: 'move' | 'copy' = 'move') =>
    apiPost<MoveToFolderResult & { libraries: LibraryFolderTree[]; stats: LibraryStats }>('/api/media/move-to-folder', { mediaIds, targetLibraryId, targetFolderPath, mode }),

  checkImportDuplicates: (payload: ClientDuplicateCheckRequest, signal?: AbortSignal) =>
    apiPost<ClientDuplicateCheckResponse>('/api/import/check-duplicates', payload, signal),
  getUploadCapacity: (target: {
    libraryId: number; targetFolderPath: string; files?: { filename: string; relativeDir?: string }[];
  }, signal: AbortSignal) =>
    apiPost<{ freeBytes: number | null; reserveBytes: number; conflicts?: number[]; caseInsensitive?: boolean }>(
      '/api/import/capacity', target, signal,
    ),
  uploadImportWithProgress: (
    formData: FormData,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<ImportResult & { stats: LibraryStats }> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/import/upload');
      xhr.setRequestHeader('X-Lumina-Device', transferDevice());
      const proof = sessionProof();
      if (proof) xhr.setRequestHeader('Authorization', 'Lumina ' + proof);
      xhr.withCredentials = true;
      const onAbort = () => xhr.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      if (onProgress) xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(ev.loaded, ev.total); };
      xhr.onload = () => {
        cleanup();
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
        } catch {
          if (xhr.status >= 200 && xhr.status < 300) {
            reject(new Error(`解析上传响应失败 (${xhr.status})`));
            return;
          }
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as unknown as ImportResult & { stats: LibraryStats });
        } else {
          const error = new ApiHttpError(
            typeof parsed?.error === 'string' && parsed.error ? parsed.error : `上传失败 (${xhr.status})`,
            xhr.status,
            Boolean(parsed?.authRequired),
            Boolean(parsed?.folderLocked),
          );
          const partial = parsed?.partialResult as ImportResult | undefined;
          if (xhr.status === 507 && Array.isArray(partial?.fileResults)) error.partialResult = partial;
          reject(error);
        }
      };
      xhr.onerror = () => { cleanup(); reject(new Error('网络中断，上传失败')); };
      xhr.onabort = () => {
        cleanup();
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        reject(err);
      };
      xhr.send(formData);
    }),

  previewLocalImport: (sourcePath: string, signal?: AbortSignal) =>
    apiPost<LocalImportPreview>('/api/import/local/preview', { sourcePath }, signal),
  executeLocalImport: (payload: {
    sourcePath: string; targetLibraryId: number; targetFolderPath: string;
    structureMode: 'flat' | 'preserve' | 'by_month'; transferMode: 'copy' | 'move'; skipDuplicates: boolean;
    duplicateAction?: IngestDuplicateAction;
    albumId?: number | null; tagPaths?: string[]; autoIndexAi?: boolean;
  }) => apiPost<ImportResult & { stats: LibraryStats }>('/api/import/local/execute', payload),
  startLocalImport: (payload: {
    sourcePath: string; targetLibraryId: number; targetFolderPath: string;
    structureMode: 'flat' | 'preserve' | 'by_month'; transferMode: 'copy' | 'move'; skipDuplicates: boolean;
    duplicateAction?: IngestDuplicateAction;
    albumId?: number | null; tagPaths?: string[]; autoIndexAi?: boolean;
  }, signal?: AbortSignal) => apiPost<LocalImportProgress>('/api/import/local/start', payload, signal),
  getLocalImportJob: (jobId: string, signal?: AbortSignal) =>
    apiGet<LocalImportProgress>(`/api/import/local/jobs/${encodeURIComponent(jobId)}`, signal),
  cancelLocalImportJob: (jobId: string) =>
    apiPost<{ ok: boolean; job: LocalImportProgress }>(`/api/import/local/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  previewLocalCleanup: (sourcePath: string, signal?: AbortSignal) =>
    apiPost<SourceCleanupPreview>('/api/import/local/cleanup/preview', { sourcePath }, signal),
  executeLocalCleanup: (sourcePath: string, payload: SourceCleanupRequest, signal?: AbortSignal) =>
    apiPost<SourceCleanupResult>('/api/import/local/cleanup', { sourcePath, ...payload }, signal),

  prepareZipExport: (payload: ExportRequest, signal?: AbortSignal) => apiPost<{ jobId: string; downloadUrl: string; count: number; warnings: string[] }>('/api/export/prepare', exportPayload(payload), signal),
  executeLocalExport: (payload: ExportRequest, signal?: AbortSignal) => apiPost<LocalExportResult>('/api/export/local', exportPayload(payload), signal),

  getPublicShare: (token: string, page = 1) => apiGet<PublicShareResponse>(`/api/public/shares/${encodeURIComponent(token)}?page=${page}`),
  unlockPublicShare: (token: string, passcode: string) => apiPost<{ unlocked: boolean }>(`/api/public/shares/${encodeURIComponent(token)}/unlock`, { passcode }),

  getAiStatus: (signal?: AbortSignal) => apiGet<AiStatusResponse>('/api/ai/status', signal),
  updateAiSettings: (patch: { hfMirror?: 'official' | 'mirror'; ocrScope?: 'screenshots' | 'all' }) => apiPatch<AiStatusResponse>('/api/ai/settings', patch),
  cancelClipDownload: () => apiPost<AiStatusResponse>('/api/ai/models/clip/download/cancel', {}),
  downloadClipModel: () => apiPost<AiStatusResponse>('/api/ai/models/clip/download', {}),
  clearClipModelCache: () => apiDelete<AiStatusResponse>('/api/ai/models/clip/cache'),
  startAiTask: (task: AiTaskKey | 'all', reindex = false) => apiPost<AiStatusResponse>('/api/ai/start', { task, reindex }),
  stopAiTask: (task: AiTaskKey | 'all') => apiPost<AiStatusResponse>('/api/ai/stop', { task }),
  semanticSearch: (q: string, limit = 60, signal?: AbortSignal, folder?: SemanticSearchFolder) =>
    apiGet<SemanticSearchResponse>(`/api/ai/search?${vectorQuery(limit, folder, q)}`, signal),
  findSimilarVisual: (mediaId: number, limit = 30, signal?: AbortSignal, folder?: SemanticSearchFolder) =>
    apiGet<SemanticSearchResponse>(`/api/ai/similar-visual/${mediaId}?${vectorQuery(limit, folder)}`, signal),

  getPeople: (includeHidden = false, signal?: AbortSignal) => apiGet<{ people: PersonSummary[] }>(`/api/people?includeHidden=${includeHidden ? '1' : '0'}`, signal),
  personFaces: (id: number, after = 0, signal?: AbortSignal) =>
    apiGet<{ faces: { id: number; mediaId: number }[]; more: boolean }>(`/api/people/${id}/faces?after=${after}`, signal),
  moveFaces: (id: number, faceIds: number[], target: { newPersonName: string } | { targetPersonId: number }) =>
    apiPost<{ personId: number; moved: number }>(`/api/people/${id}/move`, { faceIds, ...target }),
  updatePerson: (id: number, patch: { name?: string | null; coverFaceId?: number; isHidden?: boolean }) => apiPatch<{ person: PersonSummary }>(`/api/people/${id}`, patch),
  mergePeople: (sourcePersonIds: number[], targetPersonId: number) => apiPost<{ ok: boolean; people: PersonSummary[] }>('/api/people/merge', { sourcePersonIds, targetPersonId }),
  reclusterPeople: (threshold?: number) => apiPost<{ assignedFaces: number; newPeople: number; people: PersonSummary[] }>('/api/people/recluster', { threshold }),
  reassignFace: (faceId: number, payload: { personId?: number | null; newPersonName?: string }) =>
    apiPost<{ ok: boolean; personId: number; mediaId: number; people: PersonSummary[] }>(`/api/faces/${faceId}/reassign`, payload),

  initChunkedUpload: (payload: {
    sourceKey?: string; filename: string; fileSize: number; mtimeMs?: number; libraryId?: number; targetFolderPath?: string;
    organizeByMonth?: boolean; structureMode?: 'flat' | 'preserve' | 'by_month'; relativeDir?: string;
    skipDuplicates?: boolean; chunkSize?: number; chunkHashes: string[];
  }, signal?: AbortSignal) => apiPost<ChunkedUploadInitResponse>('/api/import/chunked/init', payload, signal),
  uploadChunk: (
    uploadId: string,
    chunkIndex: number,
    blob: Blob,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; chunkIndex: number; receivedBytes: number }> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/import/chunked/${encodeURIComponent(uploadId)}/${chunkIndex}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      const proof = sessionProof();
      if (proof) xhr.setRequestHeader('Authorization', 'Lumina ' + proof);
      xhr.withCredentials = true;
      const onAbort = () => xhr.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          onProgress(ev.loaded, ev.lengthComputable && ev.total > 0 ? ev.total : blob.size);
        };
      }
      xhr.onload = () => {
        cleanup();
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
        } catch {
          if (xhr.status >= 200 && xhr.status < 300) {
            reject(new Error(`解析分片上传响应失败 (${xhr.status})`));
            return;
          }
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as unknown as { ok: boolean; chunkIndex: number; receivedBytes: number });
        } else {
          reject(new ApiHttpError(
            typeof parsed?.error === 'string' && parsed.error ? parsed.error : `分片上传失败 (${xhr.status})`,
            xhr.status,
            Boolean(parsed?.authRequired),
            Boolean(parsed?.folderLocked),
          ));
        }
      };
      xhr.onerror = () => { cleanup(); reject(new Error('网络中断，分片上传失败')); };
      xhr.onabort = () => {
        cleanup();
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        reject(err);
      };
      xhr.send(blob);
    }),
  cancelChunkedUpload: (uploadId: string) =>
    apiDelete<{ ok: boolean; uploadId: string }>(`/api/import/chunked/${encodeURIComponent(uploadId)}`),
  completeChunkedUpload: (
    uploadId: string,
    companionId?: string,
    operationId?: string,
    signal?: AbortSignal,
    opts?: { albumId?: number | null; tagPaths?: readonly string[]; autoIndexAi?: boolean; holdNameConflicts?: boolean },
  ) =>
    apiPost<ImportResult & { stats: LibraryStats }>(
      `/api/import/chunked/${encodeURIComponent(uploadId)}/complete`,
      {
        companionId,
        operationId,
        ...(opts?.albumId ? { albumId: opts.albumId } : {}),
        ...(opts?.tagPaths?.length ? { tagPaths: opts.tagPaths } : {}),
        ...(opts?.autoIndexAi ? { autoIndexAi: true } : {}),
        ...(opts?.holdNameConflicts ? { holdNameConflicts: true } : {}),
      },
      signal,
    ),

  getBackupSummary: (signal?: AbortSignal) => apiGet<BackupSummaryResponse>('/api/backup/summary', signal),
  getBackupProgress: () => apiGet<BackupProgress>('/api/backup/progress'),
  cancelBackup: () => apiPost<{ ok: boolean }>('/api/backup/cancel', {}),
  createBackup: () => apiPost<{ backup: BackupArchiveItem; summary: BackupSummaryResponse }>('/api/backup/create', {}),
  deleteBackup: (filename: string) => apiDelete<{ ok: boolean; summary: BackupSummaryResponse }>(`/api/backup/${encodeURIComponent(filename)}`),
  restoreBackupByFilename: (filename: string, preview = false, splitPeople = false, planId?:string) =>
    apiPost<BackupRestoreResult>('/api/backup/restore', { filename, confirm: !preview, preview, splitPeople, planId }),
  restoreBackupFromFile: async (file: File, preview = false, splitPeople = false, planId?:string) => {
    const fd = new FormData();
    fd.append(preview ? 'preview' : 'confirm', '1');
    if (planId) fd.append('planId',planId);
    if (splitPeople) fd.append('splitPeople', '1');
    fd.append('file', file, file.name);
    return handleResponse<BackupRestoreResult>(await galleryFetch('/api/backup/restore', { method: 'POST', body: fd, credentials: 'same-origin' }));
  },

  getFolderPrivacyRules: (signal?: AbortSignal) => apiGet<FolderPrivacyListResponse>('/api/folder-privacy/rules', signal),
  updateFolderPrivacyRule: (payload: {
    libraryId: number; folderPath?: string; exclusionScope?: FolderPrivacyRuleItem['exclusionScope']; lockAction?: 'set' | 'change' | 'remove';
    currentPasscode?: string; newPasscode?: string; forceAdminReset?: boolean;
  }) => apiPut<{ ok: boolean; rules: FolderPrivacyRuleItem[]; unlockedCount: number; libraries: LibraryFolderTree[] }>('/api/folder-privacy/rule', payload),
  unlockFolder: (libraryId: number, folderPath: string, passcode: string) =>
    apiPost<{ ok: boolean; unlocked: boolean; nextLockedBy?: { libraryId: number; folderPath: string } | null; libraries: LibraryFolderTree[] }>('/api/folder-privacy/unlock', { libraryId, folderPath, passcode }),
  lockFolder: (payload?: { libraryId?: number; folderPath?: string; all?: boolean }) =>
    apiPost<{ ok: boolean; libraries: LibraryFolderTree[] }>('/api/folder-privacy/lock', payload ?? { all: true }),

  getBackupService: () => apiGet<{ endpoint: string | null }>('/api/ingest/backup-service'),
  getReceiverSetup: (id: number, signal?: AbortSignal) => apiGet<ReceiverSetup>('/api/ingest/watchers/' + id + '/receiver-setup', signal),
  getIngestWatchers: (signal?: AbortSignal) => apiGet<{ watchers: IngestWatcher[] }>('/api/ingest/watchers', signal),
  createIngestWatcher: (payload: IngestWatcherCreateRequest) => apiPost<{ watcher: IngestWatcher; watchers: IngestWatcher[] }>('/api/ingest/watchers', payload),
  updateIngestWatcher: (id: number, patch: IngestWatcherUpdateRequest) => apiPatch<{ watcher: IngestWatcher; watchers: IngestWatcher[] }>(`/api/ingest/watchers/${id}`, patch),
  deleteIngestWatcher: (id: number) => apiDelete<{ ok: boolean; watchers: IngestWatcher[] }>(`/api/ingest/watchers/${id}`),
  runIngestWatcher: (id: number) => apiPost<IngestRunResult>(`/api/ingest/watchers/${id}/run`, {}),
  cancelIngestWatcher: (id: number) => apiPost<{ ok: boolean; cancelled: boolean }>(`/api/ingest/watchers/${id}/cancel`, {}),
  previewIngestCleanup: (id: number, signal?: AbortSignal) =>
    apiPost<SourceCleanupPreview>(`/api/ingest/watchers/${id}/cleanup/preview`, {}, signal),
  executeIngestCleanup: (id: number, payload: SourceCleanupRequest, signal?: AbortSignal) =>
    apiPost<SourceCleanupResult & { watcher: IngestWatcher }>(`/api/ingest/watchers/${id}/cleanup`, payload, signal),
  createTransferPairing: (payload: TransferPairingRequest) =>
    apiPost<TransferPairingResponse>('/api/ingest/transfer-pairing', payload),

  getActiveSessions: (signal?: AbortSignal) => apiGet<{ sessions: ActiveSessionInfo[] }>('/api/auth/sessions', signal),
  revokeActiveSession: (tokenHash: string) =>
    apiDelete<{ ok: boolean }>(`/api/auth/sessions/${encodeURIComponent(tokenHash)}`),
  revokeOtherSessions: () => apiPost<{ ok: boolean; revokedCount: number }>('/api/auth/sessions/revoke-others', {}),

  getAuditLogs: (params?: { limit?: number; beforeId?: number; action?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.beforeId) qs.set('beforeId', String(params.beforeId));
    if (params?.action) qs.set('action', params.action);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiGet<{ items: AuditLogEntry[]; hasMore: boolean }>(`/api/system/audit-logs${suffix}`, signal);
  },

  getDatabaseSnapshots: (signal?: AbortSignal) => apiGet<DatabaseSnapshotResponse>('/api/backup/snapshots', signal),
  createDatabaseSnapshot: (label?: string) =>
    apiPost<DbSnapshotItem>('/api/backup/snapshots', label ? { label } : {}),
  verifyDatabaseSnapshots: () => apiPost<{ items: DbSnapshotItem[] }>('/api/backup/snapshots/verify'),
  rehearseDatabaseSnapshot: (name: string, revision: string) =>
    apiPost<DbSnapshotItem>('/api/backup/snapshots/' + encodeURIComponent(name) + '/rehearse', { revision }),
  deleteDatabaseSnapshot: (name: string, revision: string) =>
    apiDelete<{ ok: boolean }>('/api/backup/snapshots/' + encodeURIComponent(name), { revision }),
};
