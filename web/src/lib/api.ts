import { galleryFetch, sessionProof } from './gallerySession';
import { decodeThumbBatchBinary, decodeTimelineSkeletonBinary, type DecodedThumbBatchItem } from '../../../server/src/timelineBinary';
import type {
  AiStatusResponse, AiTaskKey, AlbumNode, AuthStatusResponse, BackupArchiveItem, BackupProgress, BackupRestoreResult,
  BackupSummaryResponse, BatchActionRequest, BatchActionResult, BatchDateRequest, ChunkedUploadInitResponse,
  DirBrowseResponse, DuplicateGroup, ExportRequest, FamilyUser, FolderPrivacyListResponse, FolderPrivacyRuleItem,
  ImportResult, IngestRunResult, IngestWatcher, IngestWatcherCreateRequest, IngestWatcherUpdateRequest, Library,
  LibraryFolderTree, LibraryStats, LocalExportResult, LocalImportPreview, LocationsSummaryResponse, MediaDetail,
  MediaFilterParams, MediaItem, MediaMetadataPatch, MediaType, MemoriesResponse, MoveToFolderResult, NetworkInfo,
  PersonSummary, PhotoTransformRequest, PhotoTransformResult, PublicShareResponse, PurgeRequest, PurgeResult,
  RotateMediaResult, SemanticSearchResponse, ShareItem, SimilarGroup, SimilarSearchCoverage, SmartAlbum,
  StorageBreakdownResponse, SystemInfo, TagItem, TimelineBucketsResponse, TimelineItemsResponse, TimelineSkeletonData, UserRole,
} from './types';

export class ApiHttpError extends Error {
  status: number;
  authRequired: boolean;
  constructor(message: string, status: number, authRequired = false) {
    super(message);
    this.status = status;
    this.authRequired = authRequired;
  }
}

async function ensureResponseOk(res: Response): Promise<void> {
  if (res.ok) return;
  let msg = `请求失败 (${res.status})`;
  let authRequired = false;
  try {
    const data = (await res.json()) as { error?: string; authRequired?: boolean };
    if (data?.error) msg = data.error;
    if (data?.authRequired) authRequired = true;
  } catch { /* ignore non-json */ }
  throw new ApiHttpError(msg, res.status, authRequired);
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

async function apiRequest<T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<T> {
  return handleResponse<T>(await galleryFetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  }));
}

export const apiPost = <T>(url: string, body?: unknown) => apiRequest<T>('POST', url, body);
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

export function buildFilterQuery(f: MediaFilterParams): string {
  const hasBox = f.minLat !== undefined && f.maxLat !== undefined && f.minLng !== undefined && f.maxLng !== undefined;
  return toQuery({
    matchNone: f.matchNone,
    type: f.mediaType || undefined,
    favorite: f.favoriteOnly,
    inbox: f.inboxOnly,
    trashed: f.trashedOnly,
    screenshots: f.screenshotsOnly,
    rawOnly: f.rawOnly,
    hasLivePhotoOnly: f.hasLivePhotoOnly,
    minRating: f.minRating || undefined,
    minFileSizeBytes: f.minFileSizeBytes || undefined,
    maxFileSizeBytes: f.maxFileSizeBytes || undefined,
    recentDays: f.recentDays || undefined,
    albumId: f.albumId,
    includeSubAlbums: f.includeSubAlbums === false ? '0' : undefined,
    tagPath: f.tagPath || undefined,
    location: f.location || undefined,
    minLat: hasBox ? f.minLat!.toFixed(6) : undefined,
    maxLat: hasBox ? f.maxLat!.toFixed(6) : undefined,
    minLng: hasBox ? f.minLng!.toFixed(6) : undefined,
    maxLng: hasBox ? f.maxLng!.toFixed(6) : undefined,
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

export const api = {
  getAuthStatus: () => apiGet<AuthStatusResponse>('/api/auth/status'),
  loginAdmin: (passcode: string, username?: string) =>
    apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/login', {
      passcode, ...(username?.trim() ? { username: username.trim() } : {}),
    }),
  logoutAdmin: () => apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/logout'),
  updateAdminPasscode: (payload: { newPasscode?: string | null; requireOnLoopback?: boolean; currentPasscode?: string }) =>
    apiPost<{ ok: boolean; status: AuthStatusResponse }>('/api/auth/passcode', payload),
  getUsers: () => apiGet<{ users: FamilyUser[] }>('/api/users'),
  createUser: (payload: { username: string; displayName: string; role: UserRole; passcode: string; allowedLibraryIds?: number[] | null }) =>
    apiPost<{ user: FamilyUser }>('/api/users', payload),
  updateUser: (id: number, patch: { displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null; isActive?: boolean }) =>
    apiPatch<{ user: FamilyUser }>(`/api/users/${id}`, patch),
  deleteUser: (id: number) => apiDelete<{ ok: boolean }>(`/api/users/${id}`),

  getSystemInfo: (signal?: AbortSignal) => apiGet<SystemInfo>('/api/system/info', signal),
  getNetworkInfo: () => apiGet<NetworkInfo>('/api/system/network'),
  browseDirs: (dirPath?: string) => apiGet<DirBrowseResponse>(`/api/system/browse-dirs${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`),

  getLibraries: (signal?: AbortSignal) => apiGet<{ libraries: Library[] }>('/api/libraries', signal),
  addLibrary: (rootPath: string, name?: string) => apiPost<{ library: Library }>('/api/libraries', { rootPath, name }),
  deleteLibrary: (id: number) => apiDelete<{ ok: boolean }>(`/api/libraries/${id}`),
  verifyLibraryIndex: (id: number) => apiPost<{ ok: boolean }>(`/api/libraries/${id}/scan?verifyIndex=1`),
  scanLibrary: (id: number, forcePrune = false) => apiPost<{ ok: boolean }>(`/api/libraries/${id}/scan${forcePrune ? '?forcePrune=1' : ''}`),
  scanAll: () => apiPost<{ ok: boolean }>('/api/libraries/scan-all'),

  getTimelineBuckets: (filter: MediaFilterParams, signal?: AbortSignal) =>
    apiGet<TimelineBucketsResponse>(`/api/timeline/buckets${buildFilterQuery(filter)}`, signal),
  getTimelineSkeleton: async (filter: MediaFilterParams, signal?: AbortSignal, groupBy: 'month' | 'day' = 'month'): Promise<TimelineSkeletonData> =>
    decodeTimelineSkeletonBinary(await apiGetBinary(`/api/timeline/skeleton${appendQuery(filter, { groupBy: groupBy === 'day' ? 'day' : undefined })}`, signal)),
  getTimelineItemsByIds: (ids: number[], filter: MediaFilterParams, signal?: AbortSignal) =>
    apiGet<TimelineItemsResponse>(`/api/timeline/items${appendQuery(filter, { ids: ids.join(',') })}`, signal),
  getSmallThumbBatch: async (ids: number[], signal?: AbortSignal): Promise<DecodedThumbBatchItem[]> =>
    decodeThumbBatchBinary(await apiGetBinary(`/api/media/thumbs/sm-batch?ids=${ids.join(',')}`, signal)),
  getBucketMedia: (bucket: string, filter: MediaFilterParams, signal?: AbortSignal, page: { offset?: number; cursor?: string; direction?: 'prev' | 'next' } = {}) =>
    apiGet<{ bucket: string; items: MediaItem[]; nextCursor: string | null }>(`/api/timeline/bucket/${encodeURIComponent(bucket)}${appendQuery(filter, page)}`, signal),
  getTimelineSelection: (filter: MediaFilterParams, range?: [string, string], signal?: AbortSignal, groupBy: 'month' | 'day' = 'month') =>
    apiGet<{ buckets: Array<{ bucket: string; ids: number[] }> }>(`/api/timeline/selection${appendQuery(filter, { groupBy, firstBucket: range?.[0], lastBucket: range?.[1] })}`, signal),
  getDuplicates: (signal?: AbortSignal) => apiGet<{ groups: DuplicateGroup[] }>('/api/timeline/duplicates', signal),
  getSimilar: (maxDistance = 8, signal?: AbortSignal) =>
    apiGet<{ groups: SimilarGroup[]; missingPhashCount: number; coverage: SimilarSearchCoverage }>(`/api/timeline/similar?maxDistance=${maxDistance}`, signal),
  getSimilarGroups: (maxDistance = 8, signal?: AbortSignal) => api.getSimilar(maxDistance, signal),
  getMemories: (signal?: AbortSignal) => apiGet<MemoriesResponse>('/api/timeline/memories', signal),
  getLocations: (signal?: AbortSignal) => apiGet<LocationsSummaryResponse>('/api/timeline/locations', signal),
  getStorage: (params?: { type?: MediaType; minMb?: number; screenshots?: boolean; rawOnly?: boolean; limit?: number }, signal?: AbortSignal) =>
    apiGet<StorageBreakdownResponse>(`/api/timeline/storage${toQuery({
      type: params?.type, minMb: params?.minMb || undefined, screenshots: params?.screenshots, rawOnly: params?.rawOnly, limit: params?.limit || undefined,
    })}`, signal),
  cleanRetainedBackups: () => apiPost<{ cleanedCount: number; freedBytes: number; errors: string[] }>('/api/timeline/storage/clean-retained'),

  splitLivePhoto: (id: number) => apiPost<{ media: MediaDetail; videoIndexed: boolean }>(`/api/media/${id}/split-live`),
  getMediaDetail: (id: number, signal?: AbortSignal) => apiGet<MediaDetail>(`/api/media/${id}`, signal),
  updateMedia: (id: number, patch: MediaMetadataPatch) => apiPatch<MediaDetail>(`/api/media/${id}`, patch),
  batchMedia: (req: BatchActionRequest) => apiPost<BatchActionResult>('/api/media/batch', req),
  batchDate: (req: BatchDateRequest) => apiPost<{ ok: boolean; affected: number }>('/api/media/batch-date', req),
  rotateMedia: (id: number, angle: 90 | 180 | 270) => apiPost<RotateMediaResult>(`/api/media/${id}/rotate`, { angle }),
  transformMedia: (id: number, payload: PhotoTransformRequest) => apiPost<PhotoTransformResult>(`/api/media/${id}/transform`, payload),
  revertMediaOriginal: (id: number) => apiPost<{ ok: boolean; media: MediaDetail }>(`/api/media/${id}/revert-original`, {}),
  purgeMedia: (req: PurgeRequest) => apiPost<PurgeResult>('/api/media/purge', req),

  getSmartAlbums: (signal?: AbortSignal) => apiGet<{ smartAlbums: SmartAlbum[] }>('/api/smart-albums', signal),
  createSmartAlbum: (payload: { name: string; icon?: string; filter: MediaFilterParams }) =>
    apiPost<{ id: number; smartAlbums: SmartAlbum[] }>('/api/smart-albums', payload),
  updateSmartAlbum: (id: number, payload: { name?: string; icon?: string; filter?: MediaFilterParams }) =>
    apiPatch<{ smartAlbums: SmartAlbum[] }>(`/api/smart-albums/${id}`, payload),
  deleteSmartAlbum: (id: number) => apiDelete<{ ok: boolean; smartAlbums: SmartAlbum[] }>(`/api/smart-albums/${id}`),

  getAlbums: (signal?: AbortSignal) => apiGet<{ albums: AlbumNode[] }>('/api/albums', signal),
  createAlbum: (name: string, parentId?: number | null, description?: string) =>
    apiPost<{ id: number; albums: AlbumNode[] }>('/api/albums', { name, parentId, description }),
  updateAlbum: (id: number, patch: { name?: string; parentId?: number | null; coverMediaId?: number | null }) =>
    apiPatch<{ albums: AlbumNode[] }>(`/api/albums/${id}`, patch),
  deleteAlbum: (id: number) => apiDelete<{ ok: boolean; albums: AlbumNode[] }>(`/api/albums/${id}`),
  addAlbumMedia: (albumId: number, mediaIds: number[]) => apiPost<{ ok: boolean; albums: AlbumNode[] }>(`/api/albums/${albumId}/media`, { mediaIds }),
  removeAlbumMedia: (albumId: number, mediaIds: number[]) => apiDelete<{ ok: boolean; albums: AlbumNode[] }>(`/api/albums/${albumId}/media`, { mediaIds }),

  getTags: (signal?: AbortSignal) => apiGet<{ tags: TagItem[] }>('/api/tags', signal),
  createTag: (path: string, color?: string | null) => apiPost<{ id: number; tags: TagItem[] }>('/api/tags', { path, color }),
  updateTag: (id: number, patch: { path?: string; color?: string | null }) => apiPatch<{ tags: TagItem[] }>(`/api/tags/${id}`, patch),
  deleteTag: (id: number) => apiDelete<{ ok: boolean; tags: TagItem[] }>(`/api/tags/${id}`),

  getShares: () => apiGet<{ shares: ShareItem[] }>('/api/shares'),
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
  deleteFolderAlbum: (libraryId: number, folderPath: string, mode: 'empty_only' | 'trash_contents') =>
    apiPost<{ trashedMediaCount: number; removedDir: boolean; libraries: LibraryFolderTree[]; stats: LibraryStats }>('/api/folder-albums/delete', { libraryId, folderPath, mode }),
  moveMediaToFolder: (mediaIds: number[], targetLibraryId: number, targetFolderPath: string, mode: 'move' | 'copy' = 'move') =>
    apiPost<MoveToFolderResult & { libraries: LibraryFolderTree[]; stats: LibraryStats }>('/api/media/move-to-folder', { mediaIds, targetLibraryId, targetFolderPath, mode }),

  uploadImport: (formData: FormData): Promise<ImportResult & { stats: LibraryStats }> => api.uploadImportWithProgress(formData),
  uploadImportWithProgress: (formData: FormData, onProgress?: (loaded: number, total: number) => void): Promise<ImportResult & { stats: LibraryStats }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/import/upload');
      const proof = sessionProof();
      if (proof) xhr.setRequestHeader('Authorization', 'Lumina ' + proof);
      xhr.withCredentials = true;
      if (onProgress) xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(ev.loaded, ev.total); };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300) resolve(parsed as ImportResult & { stats: LibraryStats });
          else reject(new ApiHttpError(parsed?.error || `上传失败 (${xhr.status})`, xhr.status));
        } catch { reject(new Error(`解析上传响应失败 (${xhr.status})`)); }
      };
      xhr.onerror = () => reject(new Error('网络中断，上传失败'));
      xhr.send(formData);
    }),

  previewLocalImport: (sourcePath: string) => apiPost<LocalImportPreview>('/api/import/local/preview', { sourcePath }),
  executeLocalImport: (payload: {
    sourcePath: string; targetLibraryId: number; targetFolderPath: string;
    structureMode: 'flat' | 'preserve' | 'by_month'; transferMode: 'copy' | 'move'; skipDuplicates: boolean;
  }) => apiPost<ImportResult & { stats: LibraryStats }>('/api/import/local/execute', payload),

  prepareZipExport: (payload: ExportRequest) => apiPost<{ jobId: string; downloadUrl: string; count: number; warnings: string[] }>('/api/export/prepare', payload),
  executeLocalExport: (payload: ExportRequest) => apiPost<LocalExportResult>('/api/export/local', payload),

  getPublicShare: (token: string, page = 1) => apiGet<PublicShareResponse>(`/api/public/shares/${encodeURIComponent(token)}?page=${page}`),
  unlockPublicShare: (token: string, passcode: string) => apiPost<{ unlocked: boolean }>(`/api/public/shares/${encodeURIComponent(token)}/unlock`, { passcode }),

  getAiStatus: (signal?: AbortSignal) => apiGet<AiStatusResponse>('/api/ai/status', signal),
  updateAiSettings: (patch: { hfMirror?: 'official' | 'mirror'; ocrScope?: 'screenshots' | 'all' }) => apiPatch<AiStatusResponse>('/api/ai/settings', patch),
  downloadClipModel: () => apiPost<AiStatusResponse>('/api/ai/models/clip/download', {}),
  clearClipModelCache: () => apiDelete<AiStatusResponse>('/api/ai/models/clip/cache'),
  startAiTask: (task: AiTaskKey | 'all', reindex = false) => apiPost<AiStatusResponse>('/api/ai/start', { task, reindex }),
  stopAiTask: (task: AiTaskKey | 'all') => apiPost<AiStatusResponse>('/api/ai/stop', { task }),
  semanticSearch: (q: string, limit = 60, signal?: AbortSignal) => apiGet<SemanticSearchResponse>(`/api/ai/search?q=${encodeURIComponent(q)}&limit=${limit}`, signal),
  findSimilarVisual: (mediaId: number, limit = 30, signal?: AbortSignal) => apiGet<SemanticSearchResponse>(`/api/ai/similar-visual/${mediaId}?limit=${limit}`, signal),

  getPeople: (includeHidden = false) => apiGet<{ people: PersonSummary[] }>(`/api/people?includeHidden=${includeHidden ? '1' : '0'}`),
  updatePerson: (id: number, patch: { name?: string | null; coverFaceId?: number; isHidden?: boolean }) => apiPatch<{ person: PersonSummary }>(`/api/people/${id}`, patch),
  mergePeople: (sourcePersonIds: number[], targetPersonId: number) => apiPost<{ ok: boolean; people: PersonSummary[] }>('/api/people/merge', { sourcePersonIds, targetPersonId }),
  reclusterPeople: (threshold?: number) => apiPost<{ assignedFaces: number; newPeople: number; people: PersonSummary[] }>('/api/people/recluster', { threshold }),
  reassignFace: (faceId: number, payload: { personId?: number | null; newPersonName?: string }) =>
    apiPost<{ ok: boolean; personId: number; mediaId: number; people: PersonSummary[] }>(`/api/faces/${faceId}/reassign`, payload),

  initChunkedUpload: (payload: {
    sourceKey?: string; filename: string; fileSize: number; mtimeMs?: number; libraryId?: number; targetFolderPath?: string;
    organizeByMonth?: boolean; skipDuplicates?: boolean; chunkSize?: number; chunkHashes: string[];
  }) => apiPost<ChunkedUploadInitResponse>('/api/import/chunked/init', payload),
  uploadChunk: async (uploadId: string, chunkIndex: number, blob: Blob) => handleResponse<{ ok: boolean; chunkIndex: number; receivedBytes: number }>(
    await galleryFetch(`/api/import/chunked/${encodeURIComponent(uploadId)}/${chunkIndex}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob, credentials: 'same-origin',
    }),
  ),
  completeChunkedUpload: (uploadId: string, companionId?: string, operationId?: string) =>
    apiPost<ImportResult & { stats: LibraryStats }>(`/api/import/chunked/${encodeURIComponent(uploadId)}/complete`, { companionId, operationId }),

  getBackupSummary: () => apiGet<BackupSummaryResponse>('/api/backup/summary'),
  getBackupProgress: () => apiGet<BackupProgress>('/api/backup/progress'),
  cancelBackup: () => apiPost<{ ok: boolean }>('/api/backup/cancel', {}),
  createBackup: () => apiPost<{ backup: BackupArchiveItem; summary: BackupSummaryResponse }>('/api/backup/create', {}),
  deleteBackup: (filename: string) => apiDelete<{ ok: boolean; summary: BackupSummaryResponse }>(`/api/backup/${encodeURIComponent(filename)}`),
  restoreBackupByFilename: (filename: string, preview = false, splitPeople = false) =>
    apiPost<BackupRestoreResult>('/api/backup/restore', { filename, confirm: !preview, preview, splitPeople }),
  restoreBackupFromFile: async (file: File, preview = false, splitPeople = false) => {
    const fd = new FormData();
    fd.append(preview ? 'preview' : 'confirm', '1');
    if (splitPeople) fd.append('splitPeople', '1');
    fd.append('file', file, file.name);
    return handleResponse<BackupRestoreResult>(await galleryFetch('/api/backup/restore', { method: 'POST', body: fd, credentials: 'same-origin' }));
  },

  getFolderPrivacyRules: () => apiGet<FolderPrivacyListResponse>('/api/folder-privacy/rules'),
  updateFolderPrivacyRule: (payload: {
    libraryId: number; folderPath?: string; isExcluded?: boolean; lockAction?: 'set' | 'change' | 'remove';
    currentPasscode?: string; newPasscode?: string; forceAdminReset?: boolean;
  }) => apiPut<{ ok: boolean; rules: FolderPrivacyRuleItem[]; unlockedCount: number; libraries: LibraryFolderTree[] }>('/api/folder-privacy/rule', payload),
  unlockFolder: (libraryId: number, folderPath: string, passcode: string) =>
    apiPost<{ ok: boolean; unlocked: boolean; nextLockedBy?: { libraryId: number; folderPath: string } | null; libraries: LibraryFolderTree[] }>('/api/folder-privacy/unlock', { libraryId, folderPath, passcode }),
  lockFolder: (payload?: { libraryId?: number; folderPath?: string; all?: boolean }) =>
    apiPost<{ ok: boolean; libraries: LibraryFolderTree[] }>('/api/folder-privacy/lock', payload ?? { all: true }),

  getIngestWatchers: () => apiGet<{ watchers: IngestWatcher[] }>('/api/ingest/watchers'),
  createIngestWatcher: (payload: IngestWatcherCreateRequest) => apiPost<{ watcher: IngestWatcher; watchers: IngestWatcher[] }>('/api/ingest/watchers', payload),
  updateIngestWatcher: (id: number, patch: IngestWatcherUpdateRequest) => apiPatch<{ watcher: IngestWatcher; watchers: IngestWatcher[] }>(`/api/ingest/watchers/${id}`, patch),
  deleteIngestWatcher: (id: number) => apiDelete<{ ok: boolean; watchers: IngestWatcher[] }>(`/api/ingest/watchers/${id}`),
  runIngestWatcher: (id: number) => apiPost<IngestRunResult>(`/api/ingest/watchers/${id}/run`, {}),
};
