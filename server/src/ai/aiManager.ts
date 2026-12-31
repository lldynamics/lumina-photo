import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import { DownloadMeter } from './downloadMeter.js';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isWithinQuietHours, msUntilQuietHoursStart, type AppConfig } from '../config.js';
import { diskSpace, DISK_MESSAGE, isDiskFull } from '../services/diskSpace.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { catalogRevision } from '../db/catalogRevisions.js';
import {
  buildAllowedLibraryCondition,
  buildScopedMediaFilter,
  buildWhereClause,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
  repairPeopleCovers,
  syncMediaFts,
} from '../db/queries.js';
import { HEIC_EXTS, RAW_EXTS } from '../media/formats.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES, fileIdentity, fileRevision } from '../media/hash.js';
import { ensureLargePreview, getLargeThumbPath, getSmallThumbPath } from '../media/imagePipeline.js';
import { rootAvailable } from '../media/libraryRoots.js';
import {
  buildPrivacySqlCondition,
  FolderPrivacyUnavailableError,
  isMediaIdLockedForRequest,
  isPathCoveredByRule,
  listFolderPrivacyRules,
} from '../media/folderPrivacy.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import type {
  AiStatusResponse,
  AiTaskKey,
  AiTaskStatus,
  MediaItem,
  PersonSummary,
  SemanticSearchFolder,
  SemanticSearchItem,
  SemanticSearchResponse,
} from '../types.js';
import { DEFAULT_CLIP_MODEL_ID, Siglip2Engine, type SemanticEmbeddingEngine } from './clipEngine.js';
import {
  clusterFacesAsync,
  FaceInputsChanged,
  createFaceCentroidCache,
  HumanWasmFaceEngine,
  serializeFaceEmbedding,
  type FaceDetectionEngine,
} from './faceEngine.js';
import { OcrInitializationError, TesseractOcrEngine, type OcrEngine } from './ocrEngine.js';
import {
  AiPermissionError,
  ensureFaceThumb,
  getFaceMediaId,
  getPeople,
  mergePeople,
  listPersonFaces,
  movePersonFaces,
  reassignFace,
  updatePerson,
} from './peopleService.js';
import { bufferToFloat32, cosineSimilarity, float32ToBuffer, VectorIndex } from './vectorMath.js';

export { AiPermissionError } from './peopleService.js';

export interface AiManagerOverrides {
  clipEngine?: SemanticEmbeddingEngine;
  faceEngine?: FaceDetectionEngine;
  ocrEngine?: OcrEngine;
}

interface InternalTaskState {
  running: boolean;
  automatic: boolean;
  controller?: AbortController;
  stopRequested: boolean;
  currentFile: string | null;
  currentFileLibraryId: number | null;
  currentFileFolderPath: string | null;
  lastError: string | null;
  downloadProgress: number | null;
  downloadMessage: string | null;
  promise: Promise<void> | null;
  cancelIfQueued?: () => void;
}

interface MediaRevision {
  mtimeMs: number;
  fileSize: number;
  indexedRevision: string | null;
}

interface PendingAiMedia extends MediaRevision {
  id: number;
  libraryId: number;
  takenAtTs: number;
  folderPath: string;
  filename: string;
  rootPath: string;
  rootIdentity: string | null;
  relPath: string;
  ext: string;
  mediaType: 'photo' | 'video';
  durationMs: number | null;
}

const mediaRevision = (row: Record<string, unknown>): MediaRevision => ({
  mtimeMs: toNumber(row.mtime_ms),
  fileSize: toNumber(row.file_size),
  indexedRevision: row.indexed_file_revision == null ? null : String(row.indexed_file_revision),
});

function mediaRevisionMatches(row: Record<string, unknown>, expected: MediaRevision): boolean {
  const current = mediaRevision(row);
  return (
    current.mtimeMs === expected.mtimeMs &&
    current.fileSize === expected.fileSize &&
    current.indexedRevision === expected.indexedRevision
  );
}

const newTaskState = (): InternalTaskState => ({
  running: false,
  automatic: false,
  stopRequested: false,
  currentFile: null,
  currentFileLibraryId: null,
  currentFileFolderPath: null,
  lastError: null,
  downloadProgress: null,
  downloadMessage: null,
  promise: null,
});

const TASK_FLAG_BY_KEY: Record<AiTaskKey, 'clip_done' | 'face_done' | 'ocr_done'> = {
  clip: 'clip_done',
  face: 'face_done',
  ocr: 'ocr_done',
};

export class AiManager {
  private readonly db: DatabaseSync;
  private readonly cfg: AppConfig;
  private readonly clipEngine: SemanticEmbeddingEngine;
  private readonly faceEngine: FaceDetectionEngine;
  private readonly ocrEngine: OcrEngine;
  private vectorIndex = new VectorIndex();
  private vectorsReady = false;
  private vectorLoad: Promise<void> | null = null;
  private vectorAbort = new AbortController();
  private vectorLoadProgress: number | null = null;

  private hfMirror: 'official' | 'mirror' = 'official';
  private ocrScope: 'screenshots' | 'all' = 'screenshots';
  private stoppedAll = false;
  private readonly failuresByTask = {
    ocr: new Map<number, { revision: string; attempts: number }>(),
    face: new Map<number, { revision: string; attempts: number }>(),
    clip: new Map<number, { revision: string; attempts: number }>(),
  };
  private resumeAfterMaintenance: Map<AiTaskKey, boolean> | null = null;
  private autoIndexDeferred = false;
  private clusterQueue: Promise<void> = Promise.resolve();
  private executionChain: Promise<void> = Promise.resolve();
  private subscribers = new Set<(status: AiStatusResponse) => void>();
  private lastStatusEmitTs = 0;
  private pendingEmitTimer: NodeJS.Timeout | null = null;
  private clipDownloadState = {
    controller: null as AbortController | null,
    meter: new DownloadMeter(),
    downloading: false,
    downloadProgress: null as number | null,
    downloadMessage: null as string | null,
    lastError: null as string | null,
    promise: null as Promise<void> | null,
  };
  private tasks: Record<AiTaskKey, InternalTaskState> = {
    clip: newTaskState(),
    face: newTaskState(),
    ocr: newTaskState(),
  };

  private faceCentroidCache = createFaceCentroidCache();
  private hiddenIndexedCache: { rev: string; ids: Set<number> } | null = null;
  private statusCountsCache: {
    rev: string;
    privacy: string;
    fetchedAt: number;
    byScope: Map<
      string,
      { photos: number; clipDone: number; faceDone: number; pendingClustering: number; ocrTotal: number; ocrDone: number; ocrWithText: number; faces: number; people: number }
    >;
  } | null = null;
  private inFlightFaceThumbs = new Map<number, Promise<string | null>>();
  private idleDisposeTimer: NodeJS.Timeout | null = null;
  private quietHoursTimer: NodeJS.Timeout | null = null;
  private throttleWakers = new Set<() => void>();
  private activeQueries = 0;
  private searchProgressOwner: symbol | null = null;
  private static readonly IDLE_MODEL_TTL_MS = 10 * 60_000;

  constructor(db: DatabaseSync, cfg: AppConfig, overrides: AiManagerOverrides = {}) {
    this.db = db;
    this.cfg = cfg;
    this.clipEngine = overrides.clipEngine ?? new Siglip2Engine(cfg);
    this.faceEngine = overrides.faceEngine ?? new HumanWasmFaceEngine();
    this.ocrEngine = overrides.ocrEngine ?? new TesseractOcrEngine(cfg);
    this.loadSettings();
    this.clipEngine.setHfMirror?.(this.hfMirror);
  }

  private loadSettings(): void {
    try {
      const readSetting = (key: string) =>
        (this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
      const mirror = readSetting('ai_hf_mirror');
      if (mirror === 'mirror' || mirror === 'official') this.hfMirror = mirror;
      const scope = readSetting('ai_ocr_scope');
      if (scope === 'screenshots' || scope === 'all') this.ocrScope = scope;
    } catch { /* ignore initial boot table missing cases */ debugFallback('aiManager.loadSettings'); }
  }

  private saveSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  private invalidateFaceCentroidCache(): void {
    this.faceCentroidCache.loaded = false;
    this.faceCentroidCache.centroids.clear();
  }

  private resetTaskProgress(st: InternalTaskState): void {
    st.currentFile = null;
    st.currentFileLibraryId = null;
    st.currentFileFolderPath = null;
    st.downloadProgress = null;
    st.downloadMessage = null;
  }

  private touchClipActivity(): void {
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer);
      this.idleDisposeTimer = null;
    }
    if (this.stoppedAll) return;
    this.idleDisposeTimer = setTimeout(() => {
      this.idleDisposeTimer = null;
      if (this.stoppedAll) return;
      if (
        this.tasks.clip.running ||
        this.clipDownloadState.downloading ||
        this.activeQueries > 0
      ) {
        this.touchClipActivity();
        return;
      }
      void this.clipEngine.dispose().catch(() => debugFallback('aiManager.disposeClip'));
    }, AiManager.IDLE_MODEL_TTL_MS);
    this.idleDisposeTimer.unref();
  }

  private getDbRevision(): string {
    const row = this.db.prepare('SELECT total_changes() AS w, data_version AS r FROM pragma_data_version').get() as {
      w: number | bigint;
      r: number | bigint;
    };
    return `${row.w}/${row.r}`;
  }

  private getHiddenIndexedMediaIds(): Set<number> | null {
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    if (!privCond.clause) {
      this.hiddenIndexedCache = null;
      return null;
    }
    const rev = this.getDbRevision();
    if (this.hiddenIndexedCache?.rev === rev) return this.hiddenIndexedCache.ids;
    const rows = this.db
      .prepare(
        `SELECT me.media_id FROM media_embeddings me JOIN media m ON m.id = me.media_id
         WHERE m.deleted_at IS NULL AND me.model = ? AND NOT (${privCond.clause})`,
      )
      .all(this.clipEngine.modelId, ...privCond.params) as Array<{ media_id: number | bigint }>;
    const ids = new Set(rows.map((r) => toNumber(r.media_id)));
    this.hiddenIndexedCache = { rev, ids };
    return ids;
  }

  onStatusChange(cb: (status: AiStatusResponse) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  private emitStatus(force = true): void {
    if (this.subscribers.size === 0) return;
    const now = Date.now();
    const minIntervalMs = 1500;
    if (!force && now - this.lastStatusEmitTs < minIntervalMs) {
      if (!this.pendingEmitTimer) {
        this.pendingEmitTimer = setTimeout(() => {
          this.pendingEmitTimer = null;
          this.emitStatus(false);
        }, Math.max(50, minIntervalMs - (now - this.lastStatusEmitTs)));
        this.pendingEmitTimer.unref();
      }
      return;
    }
    if (this.pendingEmitTimer) {
      clearTimeout(this.pendingEmitTimer);
      this.pendingEmitTimer = null;
    }
    this.lastStatusEmitTs = now;
    const anyRunning = this.tasks.clip.running || this.tasks.face.running || this.tasks.ocr.running;
    let status: AiStatusResponse;
    try {
      status = this.getStatus(undefined, { allowStaleMs: !force && anyRunning ? 4000 : 0 });
    } catch (error) {
      if (error instanceof FolderPrivacyUnavailableError) return;
      throw error;
    }
    for (const cb of this.subscribers) {
      try { cb(status); } catch { /* ignore subscriber errors */ debugFallback('aiManager.notifySubscriber'); }
    }
  }

  updateSettings(patch: { hfMirror?: 'official' | 'mirror'; ocrScope?: 'screenshots' | 'all' }): AiStatusResponse {
    if (patch.hfMirror === 'official' || patch.hfMirror === 'mirror') {
      this.hfMirror = patch.hfMirror;
      this.clipEngine.setHfMirror?.(this.hfMirror);
      this.saveSetting('ai_hf_mirror', this.hfMirror);
    }
    if (patch.ocrScope === 'screenshots' || patch.ocrScope === 'all') {
      this.ocrScope = patch.ocrScope;
      this.saveSetting('ai_ocr_scope', this.ocrScope);
    }
    const status = this.getStatus();
    this.emitStatus();
    return status;
  }

  removeMediaVectors(mediaIds: number[]): void {
    for (const id of mediaIds) this.vectorIndex.remove(id);
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
    this.statusCountsCache = null;
  }

  updateMediaLibraryIds(mediaIds: number[], libraryId: number): void {
    if (mediaIds.length === 0) return;
    this.vectorIndex.updateLibraryIds(mediaIds, libraryId);
    this.hiddenIndexedCache = null;
  }

  reloadMediaVectors(mediaIds: number[]): void {
    if (mediaIds.length === 0) return;
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
    if (!this.vectorsReady && !this.vectorLoad) return;
    const rows = this.db
      .prepare(
        `SELECT me.media_id, me.dim, me.vector, m.library_id FROM media_embeddings me JOIN media m ON m.id = me.media_id
         WHERE me.model = ? AND m.deleted_at IS NULL AND me.media_id IN (SELECT value FROM json_each(?))`,
      )
      .all(this.clipEngine.modelId, JSON.stringify(mediaIds)) as Array<{
      media_id: number | bigint;
      dim: number | bigint;
      vector: Uint8Array;
      library_id: number | bigint;
    }>;
    for (const row of rows) {
      const dim = toNumber(row.dim);
      if (!(row.vector instanceof Uint8Array) || dim <= 0 || row.vector.byteLength !== dim * 4) continue;
      this.vectorIndex.upsert(toNumber(row.media_id), bufferToFloat32(row.vector), toNumber(row.library_id));
    }
  }

  reloadVectorsFromDb(): void {
    this.vectorAbort.abort();
    this.vectorIndex = new VectorIndex();
    this.vectorAbort = new AbortController();
    this.vectorsReady = false;
    this.vectorLoad = null;
    this.vectorLoadProgress = null;
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
    this.statusCountsCache = null;
  }

  private async ensureVectorIndex(): Promise<void> {
    while (!this.vectorsReady) {
      if (this.stoppedAll) throw new Error('语义索引服务已停止');
      if (!this.vectorLoad) {
        const index = this.vectorIndex;
        this.vectorLoad = index
          .loadFromDb(this.db, this.clipEngine.modelId, this.vectorAbort.signal, (done, total) => {
            this.vectorLoadProgress = total ? Math.min(100, Math.round((100 * done) / total)) : 100;
            this.emitStatus(false);
          })
          .then(() => {
            if (this.vectorIndex === index) this.vectorsReady = true;
          })
          .catch((error) => {
            if (this.vectorIndex === index) this.vectorIndex.clear();
            throw error;
          })
          .finally(() => {
            if (this.vectorIndex === index) {
              this.vectorLoad = null;
              this.vectorLoadProgress = null;
              this.emitStatus(false);
            }
          });
      }
      await this.vectorLoad;
    }
  }

  getStatus(allowedLibraryIds?: number[] | null, opts?: { allowStaleMs?: number }): AiStatusResponse {
    // Always verify folder privacy policy availability first (fail-closed 503 if unreadable)
    const privacyRules = listFolderPrivacyRules(this.db);
    const privacy = catalogRevision(this.db, ['privacy']);
    const rev = this.getDbRevision();
    const nowTs = Date.now();
    const allowStaleMs = opts?.allowStaleMs ?? 0;
    const scopeKey = `${this.ocrScope}:${Array.isArray(allowedLibraryIds) ? [...allowedLibraryIds].sort((a, b) => a - b).join(',') : 'all'}`;
    const cacheValid =
      this.statusCountsCache !== null &&
      this.statusCountsCache.privacy === privacy &&
      (this.statusCountsCache.rev === rev || (allowStaleMs > 0 && nowTs - this.statusCountsCache.fetchedAt < allowStaleMs));
    let counts = cacheValid ? this.statusCountsCache!.byScope.get(scopeKey) : undefined;

    if (!counts) {
      const scope = buildScopedMediaFilter(this.db, 'm', allowedLibraryIds);
      const photo = "m.media_type = 'photo'";
      const visual = "m.media_type IN ('photo', 'video')";
      const ocrEligible = this.ocrScope === 'screenshots' ? `${photo} AND m.is_screenshot = 1` : photo;
      const totals = this.db
        .prepare(
          `SELECT COUNT(*) FILTER (WHERE ${visual}) AS photos,
                  COUNT(*) FILTER (WHERE ${visual} AND ai.clip_done = 1) AS clip_done,
                  COUNT(*) FILTER (WHERE ${visual} AND ai.face_done = 1) AS face_done,
                  COUNT(*) FILTER (WHERE ${ocrEligible}) AS ocr_total,
                  COUNT(*) FILTER (WHERE ${ocrEligible} AND ai.ocr_done = 1) AS ocr_done,
                  COUNT(*) FILTER (WHERE TRIM(ai.ocr_text) != '') AS ocr_with_text
           FROM media m LEFT JOIN media_ai_state ai ON ai.media_id = m.id
           WHERE m.deleted_at IS NULL ${scope.andSql}`,
        )
        .get(...scope.params)!;
      const faces = this.db
        .prepare(
          `SELECT COUNT(*) AS faces, COUNT(DISTINCT p.id) FILTER (WHERE p.is_hidden = 0) AS people,
                  COUNT(DISTINCT mf.media_id) FILTER (WHERE mf.person_id IS NULL AND ${visual}
                    AND length(mf.embedding) > 0
                    AND EXISTS (SELECT 1 FROM media_ai_state a WHERE a.media_id = mf.media_id AND a.face_done = 1)
                  ) AS pending_clustering
           FROM media_faces mf JOIN media m ON m.id = mf.media_id LEFT JOIN people p ON p.id = mf.person_id
           WHERE m.deleted_at IS NULL ${scope.andSql}`,
        )
        .get(...scope.params)!;

      counts = {
        photos: toNumber(totals.photos),
        clipDone: toNumber(totals.clip_done),
        faceDone: toNumber(totals.face_done),
        pendingClustering: toNumber(faces.pending_clustering),
        ocrTotal: toNumber(totals.ocr_total),
        ocrDone: toNumber(totals.ocr_done),
        ocrWithText: toNumber(totals.ocr_with_text),
        faces: toNumber(faces.faces),
        people: toNumber(faces.people),
      };
      if (!this.statusCountsCache || this.statusCountsCache.rev !== rev || this.statusCountsCache.privacy !== privacy) {
        this.statusCountsCache = { rev, privacy, fetchedAt: nowTs, byScope: new Map() };
      } else {
        this.statusCountsCache.fetchedAt = nowTs;
      }
      if (!this.statusCountsCache.byScope.has(scopeKey) && this.statusCountsCache.byScope.size >= 32) {
        const oldest = this.statusCountsCache.byScope.keys().next().value;
        if (oldest !== undefined) this.statusCountsCache.byScope.delete(oldest);
      }
      this.statusCountsCache.byScope.set(scopeKey, counts);
    }

    const totalPhotos = counts.photos;
    const buildTask = (key: AiTaskKey, processed: number, total: number, modelLoaded: boolean): AiTaskStatus => {
      const st = this.tasks[key];
      const pending = Math.max(0, total - processed);
      const isPrivateFile =
        st.currentFileLibraryId !== null &&
        privacyRules.some(
          (r) => (r.isLocked || r.isExcluded) && isPathCoveredByRule(st.currentFileLibraryId!, st.currentFileFolderPath ?? '', r),
        );
      const visibleCurrentFile = isPrivateFile
        ? null
        : Array.isArray(allowedLibraryIds)
          ? st.currentFileLibraryId !== null && allowedLibraryIds.includes(st.currentFileLibraryId)
            ? st.currentFile
            : null
          : st.currentFile;
      return {
        key,
        running: st.running,
        paused: !st.running && pending > 0 && st.stopRequested,
        modelLoaded,
        processed,
        total,
        pending,
        currentFile: visibleCurrentFile,
        lastError: st.lastError ? '处理失败，请查看服务器日志' : null,
        downloadProgress: st.downloadProgress,
        downloadMessage: st.downloadMessage,
      };
    };

    const modelId = this.clipEngine.modelId || DEFAULT_CLIP_MODEL_ID;
    const diskInfo = this.clipEngine.getCacheInfo?.() ?? {
      cacheDir: path.join(this.cfg.aiModelsDir, 'transformers', ...modelId.split('/')),
      visionCached: this.clipEngine.isLoaded(),
      textCached: this.clipEngine.isLoaded(),
      cached: this.clipEngine.isLoaded(),
      sizeBytes: 0,
    };

    return {
      enabled: true,
      vectorLoadProgress: this.vectorLoadProgress,
      hfMirror: this.hfMirror,
      ocrScope: this.ocrScope,
      modelId,
      clipModel: {
        modelId,
        cacheDir: Array.isArray(allowedLibraryIds) ? '' : diskInfo.cacheDir,
        visionCached: diskInfo.visionCached,
        textCached: diskInfo.textCached,
        cached: diskInfo.cached,
        sizeBytes: diskInfo.sizeBytes,
        downloading: this.clipDownloadState.downloading,
        receivedBytes: this.clipDownloadState.meter.receivedBytes,
        bytesPerSecond: this.clipDownloadState.downloading ? this.clipDownloadState.meter.bytesPerSecond() : 0,
        downloadProgress: this.clipDownloadState.downloadProgress,
        downloadMessage: this.clipDownloadState.downloadMessage,
        lastError: this.clipDownloadState.lastError,
      },
      totalPhotos,
      tasks: {
        clip: buildTask('clip', counts.clipDone, totalPhotos, this.clipEngine.isLoaded()),
        face: {
          ...buildTask('face', counts.faceDone - counts.pendingClustering, totalPhotos, this.faceEngine.isLoaded()),
          pendingClustering: counts.pendingClustering,
        },
        ocr: buildTask('ocr', counts.ocrDone, counts.ocrTotal, this.ocrEngine.isLoaded()),
      },
      peopleCount: counts.people,
      facesCount: counts.faces,
      ocrWithTextCount: counts.ocrWithText,
    };
  }

  async downloadClipModel(allowedLibraryIds?: number[] | null): Promise<AiStatusResponse> {
    if (this.stoppedAll || this.clipDownloadState.downloading) return this.getStatus(allowedLibraryIds);
    const controller = new AbortController();
    Object.assign(this.clipDownloadState, {
      controller, meter: new DownloadMeter(),
      downloading: true,
      downloadProgress: 0,
      downloadMessage: this.hfMirror === 'mirror' ? '正在连接国内加速镜像 (hf-mirror.com)...' : '正在连接官方源 (huggingface.co)...',
      lastError: null,
    });
    this.emitStatus(true);

    this.clipDownloadState.promise = (async () => {
      try {
        await this.clipEngine.prefetch?.((pct, msg, received = 0) => {
          if (controller.signal.aborted) return;
          this.clipDownloadState.meter.record(received);
          this.clipDownloadState.downloadProgress = pct;
          this.clipDownloadState.downloadMessage = msg;
          this.emitStatus(false);
        }, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        this.clipDownloadState.lastError = (err as Error).message || 'SigLIP2 模型下载失败';
      } finally {
        // A cancelled queue entry can exit after the user has already retried.
        if (this.clipDownloadState.controller === controller) this.finishClipDownload();
      }
    })();

    return this.getStatus(allowedLibraryIds);
  }

  cancelClipDownload(): AiStatusResponse {
    const controller = this.clipDownloadState.controller;
    if (controller) {
      controller.abort();
      this.finishClipDownload();
    }
    return this.getStatus(null);
  }

  private finishClipDownload() {
    Object.assign(this.clipDownloadState, {
      controller: null,
      downloading: false,
      downloadProgress: null,
      downloadMessage: null,
      promise: null,
    });
    this.touchClipActivity();
    this.emitStatus(true);
  }

  async clearClipModelCache(allowedLibraryIds?: number[] | null): Promise<AiStatusResponse> {
    if (this.clipDownloadState.downloading) throw new AiPermissionError('SigLIP2 模型正在下载中，请稍后再清理', 409);
    if (this.tasks.clip.running) await this.stopTask('clip');
    await this.clipEngine.clearCache?.();
    this.clipDownloadState.lastError = null;
    this.emitStatus(true);
    return this.getStatus(allowedLibraryIds);
  }

  private async resolveAnalysisImageSource(
    row: {
      id: number;
      rootPath: string;
      rootIdentity: string | null;
      relPath: string;
      ext: string;
      mediaType?: 'photo' | 'video';
      durationMs?: number | null;
    },
    preferThumb: boolean,
    allowSmFallbackWhenOffline = false,
  ): Promise<{ filePath: string; cleanup: () => Promise<void>; offline?: false } | { offline: true } | null> {
    const smThumb = getSmallThumbPath(this.cfg, row.id);
    const lgThumb = getLargeThumbPath(this.cfg, row.id);
    const rootOnline = rootAvailable(row.rootPath, row.rootIdentity);
    let absPath: string | null = null;
    if (rootOnline) {
      try {
        const candidate = resolveSafeMediaPath(row.rootPath, row.relPath);
        if (fs.existsSync(candidate)) absPath = candidate;
      } catch {
        absPath = null;
      }
    }

    const noop = async () => {};
    const isVideo = row.mediaType === 'video';
    const decodeOriginal = async () => {
      if (!absPath) return null;
      const extLower = row.ext.toLowerCase();
      if (isVideo || HEIC_EXTS.has(extLower) || RAW_EXTS.has(extLower)) {
        const filePath = await ensureLargePreview(
          this.cfg,
          row.id,
          absPath,
          extLower,
          isVideo ? 'video' : 'photo',
          row.durationMs ?? null,
          { libraryRoot: row.rootPath, checkAccess: noop },
        );
        return { filePath, cleanup: noop };
      }
      return { filePath: absPath, cleanup: noop };
    };

    if ((allowSmFallbackWhenOffline || row.ext.toLowerCase() === 'bmp') && fs.existsSync(lgThumb)) {
      return { filePath: lgThumb, cleanup: noop };
    }
    if (preferThumb || row.ext.toLowerCase() === 'bmp') {
      if (fs.existsSync(smThumb)) return { filePath: smThumb, cleanup: noop };
      if (fs.existsSync(lgThumb)) return { filePath: lgThumb, cleanup: noop };
      return rootOnline ? decodeOriginal() : { offline: true };
    }
    if (isVideo) {
      if (fs.existsSync(lgThumb)) return { filePath: lgThumb, cleanup: noop };
      if (absPath) return decodeOriginal();
      if (!rootOnline) return allowSmFallbackWhenOffline && fs.existsSync(smThumb) ? { filePath: smThumb, cleanup: noop } : { offline: true };
      return fs.existsSync(smThumb) ? { filePath: smThumb, cleanup: noop } : null;
    }
    if (absPath) return decodeOriginal();
    if (fs.existsSync(lgThumb)) return { filePath: lgThumb, cleanup: noop };
    if (!rootOnline) return allowSmFallbackWhenOffline && fs.existsSync(smThumb) ? { filePath: smThumb, cleanup: noop } : { offline: true };
    return fs.existsSync(smThumb) ? { filePath: smThumb, cleanup: noop } : null;
  }

  private wakeThrottles(): void {
    for (const wake of [...this.throttleWakers]) wake();
  }

  private sleepInterruptible(ms: number, shouldStop: () => boolean): Promise<void> {
    if (ms <= 0 || shouldStop()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.throttleWakers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.throttleWakers.add(finish);
    });
  }

  private scheduleQuietHoursAutoIndex(now = new Date()): void {
    if (this.stoppedAll || !this.cfg.aiQuietHours || this.quietHoursTimer) return;
    const delayMs = msUntilQuietHoursStart(this.cfg.aiQuietHours, now);
    this.quietHoursTimer = setTimeout(() => {
      this.quietHoursTimer = null;
      if (this.stoppedAll) return;
      void this.queueAutoIndexForNewMedia().catch(() => debugFallback('aiManager.quietHoursIndex'));
    }, delayMs);
    this.quietHoursTimer.unref?.();
  }

  async queueAutoIndexForNewMedia(now?: Date): Promise<AiTaskKey[]> {
    if (this.stoppedAll) return [];
    if (this.resumeAfterMaintenance) {
      this.autoIndexDeferred = true;
      return [];
    }
    if (this.cfg.aiQuietHours && !isWithinQuietHours(this.cfg.aiQuietHours, now)) {
      this.scheduleQuietHoursAutoIndex(now);
      return [];
    }
    if (this.quietHoursTimer) {
      clearTimeout(this.quietHoursTimer);
      this.quietHoursTimer = null;
    }
    const triggered: AiTaskKey[] = [];
    const status = this.getStatus();
    const candidates: AiTaskKey[] = ['ocr', 'face'];
    if (status.clipModel.cached) candidates.push('clip');
    for (const key of candidates) {
      const task = status.tasks[key];
      if (!task.running && !task.paused && task.pending > 0) {
        await this.startTask(key, { automatic: true });
        triggered.push(key);
      }
    }
    return triggered;
  }

  async startTask(
    task: AiTaskKey | 'all',
    opts: { reindex?: boolean; allowedLibraryIds?: number[] | null; automatic?: boolean } = {},
  ): Promise<AiStatusResponse> {
    if (this.stoppedAll) return this.getStatus(opts.allowedLibraryIds);
    if (this.resumeAfterMaintenance) throw new AiPermissionError('正在恢复图库，请稍后重试', 409);
    const keys: AiTaskKey[] = task === 'all' ? ['ocr', 'face', 'clip'] : [task];

    for (const k of keys) {
      const state = this.tasks[k];
      if (state.running) continue;
      if (!opts.automatic) this.failuresByTask[k].clear();
      if (opts.reindex) {
        this.db.prepare(`UPDATE media_ai_state SET ${TASK_FLAG_BY_KEY[k]} = 0, updated_at = ?`).run(new Date().toISOString());
      }
      state.stopRequested = false;
      state.automatic = Boolean(opts.automatic);
      const controller = state.controller = new AbortController();
      state.lastError = null;
      this.resetTaskProgress(state);
      if (k === 'clip') this.searchProgressOwner = null;
      state.running = true;

      let startedExecuting = false;
      let cancelled = false;
      let cancelQueued!: () => void;
      const queuedCancelPromise = new Promise<void>((resolve) => {
        cancelQueued = resolve;
      });
      state.cancelIfQueued = () => {
        if (!startedExecuting) {
          cancelled = true;
          state.running = false;
          delete state.controller;
          state.promise = null;
          delete state.cancelIfQueued;
          cancelQueued();
        }
      };

      const scheduled = this.executionChain
        .then(async () => {
          if (cancelled || this.stoppedAll) return;
          startedExecuting = true;
          await this.runLoop(k, state.automatic, controller.signal);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          state.lastError = (err as Error).message || String(err);
          console.warn(`[ai:${k}] task failed:`, state.lastError);
        })
        .finally(() => {
          if (cancelled) return;
          state.running = false;
          this.resetTaskProgress(state);
          state.promise = null;
          delete state.controller;
          delete state.cancelIfQueued;
          this.emitStatus();
        });

      state.promise = Promise.race([scheduled, queuedCancelPromise]);
      this.executionChain = scheduled.catch(() => undefined);
    }
    this.emitStatus();
    return this.getStatus(opts.allowedLibraryIds);
  }

  async stopTask(task: AiTaskKey | 'all', allowedLibraryIds?: number[] | null): Promise<AiStatusResponse> {
    const keys: AiTaskKey[] = task === 'all' ? ['clip', 'face', 'ocr'] : [task];
    const waits: Promise<void>[] = [];
    for (const k of keys) {
      const state = this.tasks[k];
      this.resumeAfterMaintenance?.delete(k);
      state.stopRequested = true;
      state.controller?.abort();
      state.cancelIfQueued?.();
      if (state.promise) waits.push(state.promise);
    }
    this.wakeThrottles();
    await Promise.allSettled(waits);
    this.emitStatus();
    return this.getStatus(allowedLibraryIds);
  }

  private fetchPendingBatch(
    key: AiTaskKey,
    after: Pick<PendingAiMedia, 'id' | 'takenAtTs'> | null,
    offlineLibraryIds: ReadonlySet<number>,
    excludeIds?: ReadonlySet<number>,
  ): PendingAiMedia[] {
    const filters = [`COALESCE(ai.${TASK_FLAG_BY_KEY[key]}, 0) = 0`];
    if (key === 'ocr' && this.ocrScope === 'screenshots') filters.push('m.is_screenshot = 1');
    const params: Array<string | number> = [];
    // Respect global folder privacy boundaries (exclude locked & excluded folders) so private faces never
    // co-cluster into public people and progress matches getStatus().
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    if (privCond.clause) {
      filters.push(privCond.clause);
      params.push(...(privCond.params as Array<string | number>));
    }
    if (after) {
      filters.push('(m.taken_at_ts, m.id) < (?, ?)');
      params.push(after.takenAtTs, after.id);
    }
    if (offlineLibraryIds.size) {
      filters.push('m.library_id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...offlineLibraryIds]));
    }
    if (excludeIds?.size) {
      filters.push('m.id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...excludeIds]));
    }

    const mediaFilter = key === 'ocr' ? "m.media_type = 'photo'" : "m.media_type IN ('photo', 'video')";
    const rows = this.db
      .prepare(
        `SELECT m.id, m.library_id, m.folder_path, m.filename, l.root_path, l.root_identity, m.rel_path, m.ext,
                m.media_type, m.duration_ms, m.mtime_ms, m.file_size, m.indexed_file_revision, m.taken_at_ts
         FROM media m JOIN libraries l ON l.id = m.library_id LEFT JOIN media_ai_state ai ON ai.media_id = m.id
         WHERE m.deleted_at IS NULL AND m.missing_since IS NULL AND ${mediaFilter} AND ${filters.join(' AND ')}
         ORDER BY m.taken_at_ts DESC, m.id DESC LIMIT 20`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ...mediaRevision(r),
      id: toNumber(r.id),
      libraryId: toNumber(r.library_id),
      takenAtTs: toNumber(r.taken_at_ts),
      folderPath: String(r.folder_path ?? ''),
      filename: String(r.filename),
      rootPath: String(r.root_path),
      rootIdentity: r.root_identity == null ? null : String(r.root_identity),
      relPath: String(r.rel_path),
      ext: String(r.ext),
      mediaType: r.media_type === 'video' ? 'video' : 'photo',
      durationMs: r.duration_ms == null ? null : toNumber(r.duration_ms),
    }));
  }

  private commitIfRevisionCurrent(mediaId: number, expected: MediaRevision, fn: (nowIso: string) => void): boolean {
    const nowIso = new Date().toISOString();
    let committed = false;
    withTransaction(this.db, () => {
      const scope = buildScopedMediaFilter(this.db, 'm');
      const row = this.db.prepare(`SELECT m.mtime_ms, m.file_size, m.indexed_file_revision FROM media m
        WHERE m.id = ? AND m.deleted_at IS NULL AND m.missing_since IS NULL ${scope.andSql}`).get(mediaId, ...scope.params);
      if (!row || !mediaRevisionMatches(row, expected)) return;
      fn(nowIso);
      committed = true;
    });
    return committed;
  }

  private upsertAiStateDone(mediaId: number, flag: 'clip_done' | 'face_done' | 'ocr_done', nowIso: string, ocrText?: string | null): void {
    if (flag === 'ocr_done') {
      this.db
        .prepare(
          `INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at) VALUES (?, 0, 0, 1, ?, ?)
           ON CONFLICT(media_id) DO UPDATE SET ocr_done = 1, ocr_text = excluded.ocr_text, updated_at = excluded.updated_at`,
        )
        .run(mediaId, ocrText ?? null, nowIso);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO media_ai_state (media_id, ${flag}, updated_at) VALUES (?, 1, ?)
         ON CONFLICT(media_id) DO UPDATE SET ${flag} = 1, updated_at = excluded.updated_at`,
      )
      .run(mediaId, nowIso);
  }

  private markClipDone(mediaId: number, vec: Float32Array | null, expected: MediaRevision): void {
    const committed = this.commitIfRevisionCurrent(mediaId, expected, (nowIso) => {
      if (vec && vec.length > 0) {
        this.db
          .prepare(
            `INSERT INTO media_embeddings (media_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(media_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vector = excluded.vector, updated_at = excluded.updated_at`,
          )
          .run(mediaId, this.clipEngine.modelId, vec.length, float32ToBuffer(vec), nowIso);
      }
      this.upsertAiStateDone(mediaId, 'clip_done', nowIso);
    });
    if (committed && vec && vec.length > 0 && (this.vectorsReady || this.vectorLoad)) {
      const current = this.db.prepare('SELECT library_id FROM media WHERE id = ?').get(mediaId);
      this.vectorIndex.upsert(mediaId, vec, toNumber(current?.library_id));
    }
  }

  private markFaceDone(
    mediaId: number,
    faces: Array<{ boxX: number; boxY: number; boxW: number; boxH: number; confidence: number; embedding: Float32Array }>,
    expected: MediaRevision,
    primaryHash?: string,
  ): void {
    const staleFaceIds: number[] = [];
    const committed = this.commitIfRevisionCurrent(mediaId, expected, (nowIso) => {
      if (primaryHash) this.db.prepare('UPDATE media SET full_hash=? WHERE id=? AND full_hash IS NULL').run(primaryHash, mediaId);
      const prevFaces = this.db
        .prepare(
          `SELECT mf.id, mf.person_id, mf.box_x, mf.box_y, mf.box_w, mf.box_h, mf.embedding, p.name AS person_name, p.is_hidden
           FROM media_faces mf LEFT JOIN people p ON p.id = mf.person_id WHERE mf.media_id = ?`,
        )
        .all(mediaId) as Array<{
        id: number | bigint;
        person_id: number | bigint | null;
        box_x: number;
        box_y: number;
        box_w: number;
        box_h: number;
        embedding: Uint8Array;
        person_name: string | null;
        is_hidden: number | bigint | null;
      }>;

      const hadNamedPrev = prevFaces.some((pf) => Boolean(pf.person_name?.trim()));
      const remove = this.db.prepare('DELETE FROM media_faces WHERE id=? AND media_id=?');
      for (const previous of prevFaces) {
        if (previous.person_name?.trim() || previous.is_hidden) continue;
        remove.run(previous.id, mediaId);
        staleFaceIds.push(toNumber(previous.id));
      }
      const updateNamed = this.db.prepare(
        'UPDATE media_faces SET box_x=?, box_y=?, box_w=?, box_h=?, confidence=?, embedding=? WHERE id=? AND media_id=?',
      );
      const ins = this.db.prepare(
        'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const candidates = prevFaces
        .filter((p) => p.person_id !== null && (p.person_name?.trim() || p.is_hidden))
        .flatMap((p) => {
          const vector = bufferToFloat32(p.embedding);
          return faces.flatMap((face, index) => {
            const distance = Math.hypot(
              face.boxX + face.boxW / 2 - Number(p.box_x) - Number(p.box_w) / 2,
              face.boxY + face.boxH / 2 - Number(p.box_y) - Number(p.box_h) / 2,
            );
            const similarity = vector.length === face.embedding.length ? cosineSimilarity(vector, face.embedding) : 0;
            if (similarity < 0.62 && distance >= 0.14) return [];
            return [{ index, oldId: toNumber(p.id), score: similarity >= 0.62 ? 2 + similarity - distance * 0.1 : 1 - distance }];
          });
        })
        .sort((a, b) => b.score - a.score || a.oldId - b.oldId || a.index - b.index);

      const assignments = new Map<number, number>();
      const usedFaces = new Set<number>();
      for (const c of candidates) {
        if (!assignments.has(c.index) && !usedFaces.has(c.oldId)) {
          assignments.set(c.index, c.oldId);
          usedFaces.add(c.oldId);
        }
      }
      for (const [index, f] of faces.entries()) {
        const oldId = assignments.get(index);
        if (oldId !== undefined) {
          updateNamed.run(f.boxX, f.boxY, f.boxW, f.boxH, f.confidence, serializeFaceEmbedding(f.embedding), oldId, mediaId);
          staleFaceIds.push(oldId);
        } else {
          ins.run(mediaId, null, f.boxX, f.boxY, f.boxW, f.boxH, f.confidence, serializeFaceEmbedding(f.embedding), nowIso);
        }
      }
      const affected = prevFaces.flatMap(f => f.person_id === null ? [] : [toNumber(f.person_id)]);
      if (affected.length) {
        this.db.prepare(`DELETE FROM people WHERE id IN (SELECT value FROM json_each(?))
          AND is_hidden = 0 AND COALESCE(TRIM(name), '') = ''
          AND NOT EXISTS (SELECT 1 FROM edit_face_origins e WHERE e.person_id = people.id)
          AND NOT EXISTS (SELECT 1 FROM media_faces WHERE person_id=people.id)`)
          .run(JSON.stringify(affected));
        repairPeopleCovers(this.db, { nowIso, personIds: affected });
      }
      this.upsertAiStateDone(mediaId, 'face_done', nowIso);
      if (hadNamedPrev) syncMediaFts(this.db, mediaId);
    });

    if (committed) this.invalidateFaceCentroidCache();
    for (const fid of staleFaceIds) {
      fs.promises.unlink(path.join(this.cfg.facesCacheDir, `${fid}.webp`)).catch(() => debugFallback('aiManager.removeFaceThumbnail'));
    }
  }

  private markOcrDone(mediaId: number, text: string | null, expected: MediaRevision): void {
    const cleaned = text?.trim() || null;
    this.commitIfRevisionCurrent(mediaId, expected, (nowIso) => {
      this.upsertAiStateDone(mediaId, 'ocr_done', nowIso, cleaned);
      syncMediaFts(this.db, mediaId);
    });
  }

  private async runLoop(key: AiTaskKey, automatic: boolean, signal: AbortSignal): Promise<void> {
    const failed = this.failuresByTask[key];
    const outsideWindow = () => {
      if (!automatic || !this.cfg.aiQuietHours || isWithinQuietHours(this.cfg.aiQuietHours, new Date())) return false;
      this.scheduleQuietHoursAutoIndex();
      return true;
    };
    if (outsideWindow()) return;
    const st = this.tasks[key];
    const space = diskSpace(this.cfg);
    let unprocessedFacesSinceCluster = 0;
    let clusterDeferred = false;
    const clusterPending = async () => {
      try {
        await this.enqueueClustering(false);
        clusterDeferred = false;
      } catch (error) {
        if (!(error instanceof FaceInputsChanged)) throw error;
        // Contention is not a failed detection. The committed faces remain
        // pending for the next batch, final flush or a later automatic run.
        clusterDeferred = true;
        await this.sleepInterruptible(200, () => signal.aborted);
      }
    };
    const deferredIds = new Set<number>();
    const offlineLibraryIds = new Set<number>();
    let after: Pick<PendingAiMedia, 'id' | 'takenAtTs'> | null = null;

    try {
      // A previous process may have committed detections and stopped before
      // clustering. Catch up from SQLite even if no photo needs detection.
      if (key === 'face' && !st.stopRequested && !this.stoppedAll && !space.blocked) {
        await clusterPending();
      }
      while (!st.stopRequested && !this.stoppedAll && !outsideWindow()) {
      if (deferredIds.size >= 4096) { st.lastError = '暂不可处理的照片过多，请检查原片后再试'; break; }
      let batch = this.fetchPendingBatch(key, after, offlineLibraryIds, deferredIds);
      if (batch.length === 0 && after) batch = this.fetchPendingBatch(key, null, offlineLibraryIds, deferredIds);
      if (batch.length === 0) break;
      after = batch[batch.length - 1];

      for (const item of batch) {
        if (!await space.wait(() => st.stopRequested || this.stoppedAll)) break;
        if (outsideWindow()) return;
        if (offlineLibraryIds.has(item.libraryId) || deferredIds.has(item.id)) continue;
        const revision = item.indexedRevision ?? `${item.mtimeMs}/${item.fileSize}`;
        const failures = failed.get(item.id);
        if (failures?.revision === revision && failures.attempts >= 3) {
          deferredIds.add(item.id);
          continue;
        }
        st.currentFile = item.filename;
        st.currentFileLibraryId = item.libraryId;
        st.currentFileFolderPath = item.folderPath;
        this.emitStatus(false);

        let source: { filePath: string; cleanup: () => Promise<void>; offline?: false } | { offline: true } | null = null;
        try {
          source = await this.resolveAnalysisImageSource(item, key === 'clip');
        } catch (err) {
          if (isDiskFull(err)) {
            space.reportFull();
            continue;
          }
          st.lastError = (err as Error).message || String(err);
          console.warn(`[ai:${key}] source failed:`, st.lastError);
        }

        if (source?.offline) {
          offlineLibraryIds.add(item.libraryId);
          continue;
        }
        if (!source) {
          st.lastError ??= '部分照片的原片和预览暂时不可读取，可在恢复后重新运行。';
          deferredIds.add(item.id);
          continue;
        }

        try {
          signal.throwIfAborted();
          if (key === 'clip') {
            const vec = await this.clipEngine.embedImage(source.filePath, (pct, msg) => {
              st.downloadProgress = pct;
              st.downloadMessage = msg;
              this.emitStatus(false);
            }, signal);
            st.downloadProgress = null;
            st.downloadMessage = null;
            this.markClipDone(item.id, vec, item);
          } else if (key === 'face') {
            const faces = await this.faceEngine.detectFaces(source.filePath, signal);
            // A sampled hash cannot validate a later timestamp-only change. Bind
            // detections to the original bytes while the indexed revision is known.
            let primaryHash: string | undefined;
            if (faces.length && item.fileSize > COMPLETE_QUICK_HASH_MAX_BYTES && item.indexedRevision &&
                rootAvailable(item.rootPath, item.rootIdentity) &&
                this.db.prepare('SELECT 1 FROM media WHERE id=? AND full_hash IS NULL').get(item.id)) {
              const original = await fileIdentity(resolveSafeMediaPath(item.rootPath, item.relPath), false, signal);
              if (fileRevision(original.stat) !== item.indexedRevision) {
                deferredIds.add(item.id);
                continue;
              }
              primaryHash = original.hash;
            }
            await this.clusterQueue;
            this.markFaceDone(item.id, faces, item, primaryHash);
            if (faces.length > 0) {
              unprocessedFacesSinceCluster += faces.length;
              if (unprocessedFacesSinceCluster >= 40 && !st.stopRequested && !this.stoppedAll) {
                await clusterPending();
                unprocessedFacesSinceCluster = 0;
              }
            }
          } else {
            this.markOcrDone(item.id, await this.ocrEngine.extractText(source.filePath), item);
          }
          failed.delete(item.id);
        } catch (err) {
          if (signal.aborted) break;
          if (isDiskFull(err)) {
            space.reportFull();
            continue;
          }
          if (err instanceof OcrInitializationError && isDiskFull(err.cause)) {
            space.reportFull();
            continue;
          }
          const msg = (err as Error).message || String(err);
          st.lastError = msg;
          console.warn(`[ai:${key}] processing failed:`, msg);
          const isModelFailure =
            (key === 'clip' && !this.clipEngine.isLoaded('vision')) ||
            (key === 'face' && !this.faceEngine.isLoaded()) ||
            (key === 'ocr' && err instanceof OcrInitializationError);
          if (isModelFailure) {
            st.stopRequested = true;
            this.emitStatus(true);
            break;
          }
          const attempts = failures?.revision === revision ? failures.attempts + 1 : 1;
          failed.set(item.id, { revision, attempts });
          if (failed.size > 10_000) failed.delete(failed.keys().next().value!);
          deferredIds.add(item.id);
        } finally {
          await source.cleanup().catch(() => debugFallback('aiManager.cleanUpSource'));
        }

        this.emitStatus(false);
        if (this.cfg.aiThrottleMs > 0) {
          await this.sleepInterruptible(this.cfg.aiThrottleMs, () => st.stopRequested || this.stoppedAll);
        } else {
          await new Promise((r) => setImmediate(r));
        }
      }
    }

      if (key === 'face' && (unprocessedFacesSinceCluster > 0 || clusterDeferred) && !space.blocked && !this.stoppedAll && !st.stopRequested) {
        await clusterPending();
        if (clusterDeferred) st.lastError = '人物或图库正在变化，待分组的人脸将在下次运行时重试。';
      }
    } finally {
      // Only CLIP is shared with interactive searches. Retire each batch
      // worker before loading the next engine on the execution chain.
      if (key === 'clip') this.touchClipActivity();
      else await (key === 'face' ? this.faceEngine : this.ocrEngine).dispose()
        .catch(() => debugFallback('aiManager.disposeBatchEngine'));
    }
  }

  private photoScope(allowedLibraryIds?: number[] | null, folder?: SemanticSearchFolder) {
    const global = buildScopedMediaFilter(this.db, 'm', allowedLibraryIds);
    return folder
      ? buildWhereClause(this.db, { ...folder }, global.clauses, global.params)
      : { sql: `WHERE m.deleted_at IS NULL AND m.media_type IN ('photo', 'video') ${global.andSql}`, params: global.params };
  }

  private buildVectorSearchResponse(opts: {
    query: string;
    vec: Float32Array | null;
    limit: number;
    minScore: number;
    excludeMediaId?: number;
    allowedLibraryIds?: number[] | null;
    folder?: SemanticSearchFolder;
    t0: number;
  }): SemanticSearchResponse {
    // Resolve the folder and privacy scope after the model and vector index finish loading.
    const { sql, params } = this.photoScope(opts.allowedLibraryIds, opts.folder);
    let allowedMediaIds: Set<number> | undefined;
    if (opts.folder) {
      allowedMediaIds = new Set();
      for (const row of this.db.prepare(`SELECT m.id FROM media m ${sql}`).iterate(...params)) {
        allowedMediaIds.add(toNumber(row.id));
      }
    }
    const totalPhotos = allowedMediaIds?.size ??
      toNumber(this.db.prepare(`SELECT COUNT(*) AS cnt FROM media m ${sql}`).get(...params)?.cnt);
    const allowedLibsSet = Array.isArray(opts.allowedLibraryIds) ? new Set(opts.allowedLibraryIds) : null;
    const deniedMediaIds = this.getHiddenIndexedMediaIds();
    const indexedCount = this.vectorIndex.countMatching(allowedLibsSet, deniedMediaIds, allowedMediaIds);
    const clampedLimit = Math.min(200, Math.max(1, opts.limit));
    const items =
      opts.vec && opts.vec.length > 0
        ? this.hydrateHits(
            this.vectorIndex.search(opts.vec, clampedLimit * 2, opts.minScore, opts.excludeMediaId, allowedMediaIds, {
              allowedLibraryIds: allowedLibsSet,
              deniedMediaIds,
            }),
            clampedLimit,
            opts.allowedLibraryIds,
          )
        : [];
    return {
      query: opts.query,
      model: this.clipEngine.modelId,
      indexedCount,
      totalPhotos,
      elapsedMs: Number((performance.now() - opts.t0).toFixed(2)),
      items,
    };
  }

  async semanticSearch(
    query: string,
    limit = 60,
    allowedLibraryIds?: number[] | null,
    allowModelLoad = true,
    folder?: SemanticSearchFolder,
  ): Promise<SemanticSearchResponse> {
    const clean = query.trim();
    if (!clean) {
      const { sql, params } = this.photoScope(allowedLibraryIds, folder);
      const count = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM media_embeddings me JOIN media m ON m.id=me.media_id ${sql} AND me.model=?`)
        .get(...params, this.clipEngine.modelId);
      const total = this.db.prepare(`SELECT COUNT(*) AS cnt FROM media m ${sql}`).get(...params);
      return { query: '', model: this.clipEngine.modelId, indexedCount: toNumber(count?.cnt), totalPhotos: toNumber(total?.cnt), elapsedMs: 0, items: [] };
    }

    const t0 = performance.now();
    this.activeQueries++;
    const owner = Symbol();
    try {
      if (!this.canLoadClipLocally('text') && allowModelLoad && (await diskSpace(this.cfg).check()) === 'blocked') {
        throw Object.assign(new Error(DISK_MESSAGE), { statusCode: 507 });
      }
      await this.ensureVectorIndex();
      const queryVec = await this.clipEngine.embedText(
        clean,
        (pct, msg) => {
          if (this.tasks.clip.running || this.stoppedAll) return;
          this.searchProgressOwner = owner;
          this.tasks.clip.downloadProgress = pct;
          this.tasks.clip.downloadMessage = msg;
          this.emitStatus(false);
        },
        { allowLoad: allowModelLoad },
      );
      await this.ensureVectorIndex();
      return this.buildVectorSearchResponse({
        query: clean, vec: queryVec, limit, minScore: 0.05, allowedLibraryIds, folder, t0,
      });
    } finally {
      this.activeQueries--;
      this.touchClipActivity();
      if (this.searchProgressOwner === owner) {
        this.searchProgressOwner = null;
        if (!this.tasks.clip.running) {
          this.tasks.clip.downloadProgress = null;
          this.tasks.clip.downloadMessage = null;
          this.emitStatus(false);
        }
      }
    }
  }

  canLoadClipLocally(kind: 'vision' | 'text'): boolean {
    return this.clipEngine.isLoaded(kind) || this.clipEngine.getCacheInfo?.()[kind === 'text' ? 'textCached' : 'visionCached'] === true;
  }

  async findSimilarByMediaId(
    mediaId: number,
    limit = 40,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
    allowEmbedding = true,
    folder?: SemanticSearchFolder,
  ): Promise<SemanticSearchResponse | null> {
    if (isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys)) return null;
    const libCond = buildAllowedLibraryCondition('m.library_id', allowedLibraryIds);
    const selectSource = this.db.prepare(
      `SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.ext, m.media_type, m.duration_ms,
              m.mtime_ms, m.file_size, m.indexed_file_revision
       FROM media m JOIN libraries l ON l.id = m.library_id
       WHERE m.id = ? AND m.deleted_at IS NULL AND m.media_type IN ('photo', 'video') ${libCond.clause ? `AND ${libCond.clause}` : ''}`,
    );
    const sourceCheck = selectSource.get(mediaId, ...libCond.params);
    if (!sourceCheck) return null;
    const expected = mediaRevision(sourceCheck);

    const t0 = performance.now();
    this.activeQueries++;
    try {
      await this.ensureVectorIndex();
      let vec = this.vectorIndex.getVector(mediaId);
      if (!vec) {
        const row = this.db.prepare(`SELECT e.model, e.dim, e.vector, m.library_id, m.mtime_ms, m.file_size, m.indexed_file_revision
          FROM media_embeddings e JOIN media m ON m.id=e.media_id
          WHERE e.media_id=? AND m.deleted_at IS NULL ${libCond.clause ? 'AND ' + libCond.clause : ''}`).get(mediaId, ...libCond.params);
        if (row && (!mediaRevisionMatches(row, expected) || isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys))) return null;
        if (row && row.model === this.clipEngine.modelId && row.vector instanceof Uint8Array &&
            toNumber(row.dim) > 0 && row.vector.byteLength === toNumber(row.dim) * 4) {
          vec = bufferToFloat32(row.vector);
          this.vectorIndex.upsert(mediaId, vec, toNumber(row.library_id));
        }
      }
      if (!vec && allowEmbedding) {
        if ((await diskSpace(this.cfg).check()) === 'blocked') {
          throw Object.assign(new Error(DISK_MESSAGE), { statusCode: 507 });
        }
        const source = await this.resolveAnalysisImageSource(
          {
            id: toNumber(sourceCheck.id),
            rootPath: String(sourceCheck.root_path),
            rootIdentity: sourceCheck.root_identity == null ? null : String(sourceCheck.root_identity),
            relPath: String(sourceCheck.rel_path),
            ext: String(sourceCheck.ext),
            mediaType: sourceCheck.media_type === 'video' ? 'video' : 'photo',
            durationMs: sourceCheck.duration_ms == null ? null : toNumber(sourceCheck.duration_ms),
          },
          true,
        );
        if (source && !source.offline) {
          try {
            vec = await this.clipEngine.embedImage(source.filePath);
            if (!this.resumeAfterMaintenance && !this.stoppedAll && !diskSpace(this.cfg).blocked) {
              this.markClipDone(mediaId, vec, expected);
            }
          } finally {
            await source.cleanup().catch(() => debugFallback('aiManager.cleanUpSource'));
          }
        }
      }

      await this.ensureVectorIndex();
      const currentSource = selectSource.get(mediaId, ...libCond.params);
      if (!currentSource || !mediaRevisionMatches(currentSource, expected) || isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys)) {
        return null;
      }

      return this.buildVectorSearchResponse({
        query: !vec || vec.length === 0 ? `#${mediaId}` : `similar:${mediaId}`,
        vec,
        limit,
        minScore: 0.1,
        excludeMediaId: mediaId,
        allowedLibraryIds,
        folder,
        t0,
      });
    } finally {
      this.activeQueries--;
      this.touchClipActivity();
    }
  }

  private hydrateHits(hits: Array<{ mediaId: number; score: number }>, limit: number, allowedLibraryIds?: number[] | null): SemanticSearchItem[] {
    if (hits.length === 0) return [];
    const scope = buildScopedMediaFilter(this.db, 'm', allowedLibraryIds);
    const slice = hits.slice(0, scope.hasScope ? Math.max(limit * 6, 300) : limit * 2);
    const rows = this.db
      .prepare(
        `SELECT ${MEDIA_ITEM_SELECT} FROM media m WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL ${scope.andSql}`,
      )
      .all(JSON.stringify(slice.map((h) => h.mediaId)), ...scope.params) as Array<Record<string, unknown>>;

    const map = new Map<number, MediaItem>();
    for (const r of rows) {
      const item = mapMediaRow(r);
      map.set(item.id, item);
    }
    const out: SemanticSearchItem[] = [];
    for (const h of slice) {
      const media = map.get(h.mediaId);
      if (media) {
        out.push({ media, score: Number(h.score.toFixed(4)) });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  getPeople(includeHidden = false, allowedLibraryIds?: number[] | null, unlockedKeys?: ReadonlySet<string>, onlyPersonId?: number): PersonSummary[] {
    return getPeople(this.db, includeHidden, allowedLibraryIds, unlockedKeys, onlyPersonId);
  }

  private mutatePeople<T>(fn: () => T, skipIfFalsy = false): T {
    if (skipIfFalsy) {
      const res = fn();
      if (!res) return res;
      this.invalidateFaceCentroidCache();
      this.emitStatus();
      return res;
    }
    const res = fn();
    this.invalidateFaceCentroidCache();
    this.emitStatus();
    return res;
  }

  updatePerson(
    personId: number,
    patch: { name?: string | null; coverFaceId?: number; isHidden?: boolean },
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): PersonSummary | null {
    return this.mutatePeople(() => updatePerson(this.db, personId, patch, allowedLibraryIds, unlockedKeys));
  }

  mergePeople(sourcePersonIds: number[], targetPersonId: number, allowedLibraryIds?: number[] | null, unlockedKeys?: ReadonlySet<string>): boolean {
    return this.mutatePeople(() => mergePeople(this.db, sourcePersonIds, targetPersonId, allowedLibraryIds, unlockedKeys));
  }

  listPersonFaces(person: number, after: number, allowed: number[] | null, unlocked: ReadonlySet<string>) {
    return listPersonFaces(this.db,person,after,allowed,unlocked);
  }

  movePersonFaces(from: number, ids: number[], to: number | null, name: string, allowed: number[] | null,
    unlocked: ReadonlySet<string>) {
    return this.mutatePeople(() => movePersonFaces(this.db,from,ids,to,name,allowed,unlocked));
  }

  reassignFace(
    faceId: number,
    targetPersonId?: number | null,
    newPersonName?: string,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): { personId: number; mediaId: number } | null {
    return this.mutatePeople(() => reassignFace(this.db, faceId, targetPersonId, newPersonName, allowedLibraryIds, unlockedKeys), true);
  }

  private enqueueClustering(reclusterUnnamed: boolean, threshold?: number) {
    const task = this.clusterQueue.then(async () => {
      if (this.stoppedAll) throw new AiPermissionError('服务正在关闭', 503);
      if (reclusterUnnamed) this.invalidateFaceCentroidCache();
      const result = await clusterFacesAsync(this.db, { threshold, reclusterUnnamed, centroidCache: this.faceCentroidCache });
      this.statusCountsCache = null;
      return result;
    });
    this.clusterQueue = task.then(() => {}, () => {});
    return task;
  }

  async reclusterUnnamedFaces(threshold?: number): Promise<{ assignedFaces: number; newPeople: number }> {
    if (this.resumeAfterMaintenance || this.stoppedAll) throw new AiPermissionError('AI 服务正在维护', 409);
    const res = await this.enqueueClustering(true, threshold);
    this.statusCountsCache = null;
    this.emitStatus(true);
    return res;
  }

  getFaceMediaId(faceId: number): number | null {
    return getFaceMediaId(this.db, faceId);
  }

  async ensureFaceThumb(faceId: number, allowedLibraryIds?: number[] | null, unlockedKeys?: ReadonlySet<string>): Promise<string | null> {
    return ensureFaceThumb(
      this.db,
      this.cfg.facesCacheDir,
      this.inFlightFaceThumbs,
      async (row, preferThumb, allowSm) => {
        if (await diskSpace(this.cfg).check() === 'blocked') throw Object.assign(new Error(DISK_MESSAGE), { statusCode: 507 });
        return this.resolveAnalysisImageSource(row, preferThumb, allowSm);
      },
      faceId,
      allowedLibraryIds,
      unlockedKeys,
    );
  }

  /** Drain catalog writers without permanently stopping engines, forgetting user pauses,
   * or terminating subscriptions. Always recover, including on cancellation. */
  async withTasksPaused<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stoppedAll || this.resumeAfterMaintenance) throw new AiPermissionError('AI 服务正在维护', 409);
    const resume = new Map<AiTaskKey, boolean>();
    this.resumeAfterMaintenance = resume;
    const waitAbortable = (promise: Promise<unknown>): Promise<void> => {
      if (!signal) return promise.then(() => undefined, () => undefined);
      if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('操作已取消'), { name: 'AbortError' }));
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? Object.assign(new Error('操作已取消'), { name: 'AbortError' }));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          () => { signal.removeEventListener('abort', onAbort); resolve(); },
          () => { signal.removeEventListener('abort', onAbort); resolve(); },
        );
      });
    };
    let drained = false;
    try {
      for (const key of ['clip', 'face', 'ocr'] as const) {
        const state = this.tasks[key];
        if (!state.running || state.stopRequested) continue;
        resume.set(key, state.automatic);
        state.stopRequested = true;
        state.controller?.abort();
        state.cancelIfQueued?.();
      }
      this.wakeThrottles();
      await waitAbortable(this.executionChain);
      await waitAbortable(this.clusterQueue);
      drained = true;
      signal?.throwIfAborted();
      if (this.stoppedAll) throw new Error('服务正在关闭');
      return await work();
    } finally {
      const resumePaused = async () => {
        this.resumeAfterMaintenance = null;
        if (this.stoppedAll) return;
        try {
          await Promise.all([...resume].map(([key, automatic]) => this.startTask(key, { automatic })));
          if (this.autoIndexDeferred && !this.stoppedAll && !this.resumeAfterMaintenance) {
            this.autoIndexDeferred = false;
            await this.queueAutoIndexForNewMedia();
          }
          this.emitStatus();
        } catch (err) {
          console.warn('[ai] post-maintenance resume failed:', err);
        }
      };
      if (drained) {
        this.reloadVectorsFromDb();
        await resumePaused();
      } else {
        // Keep the map reachable by stopTask until the cancelled job drains.
        // A pause requested in this interval must also cancel its restart.
        void this.executionChain.then(resumePaused, resumePaused);
      }
    }
  }

  async stopAll(): Promise<void> {
    this.stoppedAll = true;
    this.clipDownloadState.controller?.abort();
    this.clipEngine.cancelLoads?.();
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
    this.inFlightFaceThumbs.clear();
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer);
      this.idleDisposeTimer = null;
    }
    if (this.quietHoursTimer) {
      clearTimeout(this.quietHoursTimer);
      this.quietHoursTimer = null;
    }
    this.wakeThrottles();
    this.reloadVectorsFromDb();
    if (this.pendingEmitTimer) {
      clearTimeout(this.pendingEmitTimer);
      this.pendingEmitTimer = null;
    }
    await this.stopTask('all');
    await this.clusterQueue;
    if (this.clipDownloadState.promise) await this.clipDownloadState.promise.catch(() => undefined);
    await Promise.allSettled([this.clipEngine.dispose(), this.faceEngine.dispose(), this.ocrEngine.dispose()]);
    this.subscribers.clear();
  }
}
