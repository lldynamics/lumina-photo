import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildAllowedLibraryCondition,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
  syncMediaFts,
  syncMediaFtsBatch,
} from '../db/queries.js';
import { HEIC_EXTS, RAW_EXTS } from '../media/formats.js';
import {
  decodeToSharpSource,
  getLargeThumbPath,
  getSmallThumbPath,
} from '../media/imagePipeline.js';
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
  SemanticSearchItem,
  SemanticSearchResponse,
} from '../types.js';
import {
  DEFAULT_CLIP_MODEL_ID,
  Siglip2Engine,
  type SemanticEmbeddingEngine,
} from './clipEngine.js';
import {
  clusterFaces,
  createFaceCentroidCache,
  generateFaceThumb,
  HumanWasmFaceEngine,
  serializeFaceEmbedding,
  type FaceDetectionEngine,
} from './faceEngine.js';
import { TesseractOcrEngine, type OcrEngine } from './ocrEngine.js';
import {
  bufferToFloat32,
  cosineSimilarity,
  float32ToBuffer,
  VectorIndex,
} from './vectorMath.js';

export interface AiManagerOverrides {
  clipEngine?: SemanticEmbeddingEngine;
  faceEngine?: FaceDetectionEngine;
  ocrEngine?: OcrEngine;
}

export class AiPermissionError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AiPermissionError';
    this.statusCode = statusCode;
  }
}

interface InternalTaskState {
  running: boolean;
  stopRequested: boolean;
  pending: number;
  currentFile: string | null;
  currentFileLibraryId: number | null;
  currentFileFolderPath?: string | null;
  lastError: string | null;
  downloadProgress: number | null;
  downloadMessage: string | null;
  promise: Promise<void> | null;
}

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
  private executionChain: Promise<void> = Promise.resolve();
  private subscribers = new Set<(status: AiStatusResponse) => void>();
  private lastStatusEmitTs = 0;
  private pendingEmitTimer: NodeJS.Timeout | null = null;
  private clipDownloadState: {
    downloading: boolean;
    downloadProgress: number | null;
    downloadMessage: string | null;
    lastError: string | null;
    promise: Promise<void> | null;
  } = {
    downloading: false,
    downloadProgress: null,
    downloadMessage: null,
    lastError: null,
    promise: null,
  };

  private tasks: Record<AiTaskKey, InternalTaskState> = {
    clip: {
      running: false,
      stopRequested: false,
      pending: 0,
      currentFile: null,
      currentFileLibraryId: null,
      lastError: null,
      downloadProgress: null,
      downloadMessage: null,
      promise: null,
    },
    face: {
      running: false,
      stopRequested: false,
      pending: 0,
      currentFile: null,
      currentFileLibraryId: null,
      lastError: null,
      downloadProgress: null,
      downloadMessage: null,
      promise: null,
    },
    ocr: {
      running: false,
      stopRequested: false,
      pending: 0,
      currentFile: null,
      currentFileLibraryId: null,
      lastError: null,
      downloadProgress: null,
      downloadMessage: null,
      promise: null,
    },
  };

  constructor(
    db: DatabaseSync,
    cfg: AppConfig,
    overrides: AiManagerOverrides = {},
  ) {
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
      const mirrorRow = this.db
        .prepare("SELECT value FROM app_settings WHERE key = 'ai_hf_mirror'")
        .get() as { value: string } | undefined;
      if (mirrorRow?.value === 'mirror' || mirrorRow?.value === 'official') {
        this.hfMirror = mirrorRow.value;
      }
      const ocrRow = this.db
        .prepare("SELECT value FROM app_settings WHERE key = 'ai_ocr_scope'")
        .get() as { value: string } | undefined;
      if (ocrRow?.value === 'screenshots' || ocrRow?.value === 'all') {
        this.ocrScope = ocrRow.value;
      }
    } catch {
      // ignore initial boot table missing cases
    }
  }

  private saveSetting(key: string, value: string): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `,
      )
      .run(key, value, nowIso);
  }

  private faceCentroidCache = createFaceCentroidCache();
  private hiddenIndexedCache: { rev: string; ids: Set<number> } | null = null;
  private idleDisposeTimer: NodeJS.Timeout | null = null;
  private static readonly IDLE_MODEL_TTL_MS = 10 * 60_000;

  private invalidateFaceCentroidCache(): void {
    this.faceCentroidCache.loaded = false;
    this.faceCentroidCache.centroids.clear();
  }

  private touchModelActivity(): void {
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
        this.tasks.face.running ||
        this.tasks.ocr.running ||
        this.clipDownloadState.downloading
      ) {
        this.touchModelActivity();
        return;
      }
      void Promise.allSettled([
        this.clipEngine.dispose(),
        this.faceEngine.dispose(),
        this.ocrEngine.dispose(),
      ]);
    }, AiManager.IDLE_MODEL_TTL_MS);
    this.idleDisposeTimer.unref();
  }

  private getDbRevision(): string {
    const row = this.db
      .prepare('SELECT total_changes() AS w, data_version AS r FROM pragma_data_version')
      .get() as { w: number | bigint; r: number | bigint };
    return `${row.w}/${row.r}`;
  }

  private getHiddenIndexedMediaIds(): Set<number> | null {
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    if (!privCond.clause) {
      this.hiddenIndexedCache = null;
      return null;
    }
    const rev = this.getDbRevision();
    if (this.hiddenIndexedCache && this.hiddenIndexedCache.rev === rev) {
      return this.hiddenIndexedCache.ids;
    }
    // Only materialize the compact set of hidden/locked media IDs (NOT the entire 100k+ index)
    const rows = this.db
      .prepare(
        `
        SELECT me.media_id
        FROM media_embeddings me
        JOIN media m ON m.id = me.media_id
        WHERE m.deleted_at IS NULL AND me.model = ? AND NOT (${privCond.clause})
        `,
      )
      .all(this.clipEngine.modelId, ...privCond.params) as Array<{
      media_id: number | bigint;
    }>;
    const ids = new Set<number>();
    for (const r of rows) ids.add(toNumber(r.media_id));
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
    const minIntervalMs = 600;

    if (!force && now - this.lastStatusEmitTs < minIntervalMs) {
      if (!this.pendingEmitTimer) {
        const delay = Math.max(50, minIntervalMs - (now - this.lastStatusEmitTs));
        this.pendingEmitTimer = setTimeout(() => {
          this.pendingEmitTimer = null;
          this.emitStatus(true);
        }, delay);
        this.pendingEmitTimer.unref();
      }
      return;
    }

    if (this.pendingEmitTimer) {
      clearTimeout(this.pendingEmitTimer);
      this.pendingEmitTimer = null;
    }
    this.lastStatusEmitTs = now;
    let status: AiStatusResponse;
    try {
      status = this.getStatus();
    } catch (error) {
      if (error instanceof FolderPrivacyUnavailableError) return;
      throw error;
    }
    for (const cb of this.subscribers) {
      try {
        cb(status);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  updateSettings(patch: {
    hfMirror?: 'official' | 'mirror';
    ocrScope?: 'screenshots' | 'all';
  }): AiStatusResponse {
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
    for (const id of mediaIds) {
      this.vectorIndex.remove(id);
    }
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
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
  }

  private async ensureVectorIndex(): Promise<void> {
    while (!this.vectorsReady) {
      if (this.stoppedAll) throw new Error('语义索引服务已停止');
      if (!this.vectorLoad) {
        const index = this.vectorIndex;
        this.vectorLoad = index.loadFromDb(this.db, this.clipEngine.modelId, this.vectorAbort.signal, (done, total) => {
          this.vectorLoadProgress = total ? Math.min(100, Math.round(100 * done / total)) : 100;
          this.emitStatus(false);
        }).then(() => {
          if (this.vectorIndex === index) this.vectorsReady = true;
        }).catch(error => {
          if (this.vectorIndex === index) this.vectorIndex.clear();
          throw error;
        }).finally(() => {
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

  getStatus(allowedLibraryIds?: number[] | null): AiStatusResponse {
    const libCond = buildAllowedLibraryCondition(
      'm.library_id',
      allowedLibraryIds,
    );
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    const libSql = [
      libCond.clause ? `AND ${libCond.clause}` : '',
      privCond.clause ? `AND ${privCond.clause}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const scopeParams = [...libCond.params, ...privCond.params];
    const privacyRules = listFolderPrivacyRules(this.db);

    const photoRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media m WHERE m.deleted_at IS NULL AND m.media_type = 'photo' ${libSql}`,
      )
      .get(...scopeParams) as { cnt: number | bigint };
    const totalPhotos = toNumber(photoRow.cnt);

    const clipDoneRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM media m
        JOIN media_ai_state ai ON ai.media_id = m.id
        WHERE m.deleted_at IS NULL AND m.media_type = 'photo' AND ai.clip_done = 1 ${libSql}
        `,
      )
      .get(...scopeParams) as { cnt: number | bigint };
    const clipDone = toNumber(clipDoneRow.cnt);

    const faceDoneRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM media m
        JOIN media_ai_state ai ON ai.media_id = m.id
        WHERE m.deleted_at IS NULL AND m.media_type = 'photo' AND ai.face_done = 1 ${libSql}
        `,
      )
      .get(...scopeParams) as { cnt: number | bigint };
    const faceDone = toNumber(faceDoneRow.cnt);

    const ocrFilterSql =
      this.ocrScope === 'screenshots'
        ? `m.deleted_at IS NULL AND m.media_type = 'photo' AND m.is_screenshot = 1 ${libSql}`
        : `m.deleted_at IS NULL AND m.media_type = 'photo' ${libSql}`;

    const ocrTotals = this.db
      .prepare(
        `
        SELECT
          COUNT(*) AS total_eligible,
          COUNT(CASE WHEN ai.ocr_done = 1 THEN 1 END) AS done_cnt
        FROM media m
        LEFT JOIN media_ai_state ai ON ai.media_id = m.id
        WHERE ${ocrFilterSql}
        `,
      )
      .get(...scopeParams) as {
      total_eligible: number | bigint;
      done_cnt: number | bigint;
    };

    const ocrTextRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM media m
        JOIN media_ai_state ai ON ai.media_id = m.id
        WHERE m.deleted_at IS NULL AND ai.ocr_text IS NOT NULL AND TRIM(ai.ocr_text) != '' ${libSql}
        `,
      )
      .get(...scopeParams) as { cnt: number | bigint };

    const peopleRow = this.db
      .prepare(
        `
        SELECT COUNT(DISTINCT p.id) AS cnt
        FROM people p
        JOIN media_faces mf ON mf.person_id = p.id
        JOIN media m ON m.id = mf.media_id
        WHERE m.deleted_at IS NULL AND p.is_hidden = 0 ${libSql}
        `,
      )
      .get(...scopeParams) as { cnt: number | bigint };

    const facesRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE m.deleted_at IS NULL ${libSql}
        `,
      )
      .get(...scopeParams) as { cnt: number | bigint };

    const ocrTotal = toNumber(ocrTotals.total_eligible);
    const ocrDone = toNumber(ocrTotals.done_cnt);

    const buildTask = (
      key: AiTaskKey,
      processed: number,
      total: number,
      modelLoaded: boolean,
    ): AiTaskStatus => {
      const st = this.tasks[key];
      const pending = Math.max(0, total - processed);
      const isPrivateFile =
        st.currentFileLibraryId !== null &&
        privacyRules.some(
          (r) =>
            (r.isLocked || r.isExcluded) &&
            isPathCoveredByRule(st.currentFileLibraryId!, st.currentFileFolderPath ?? '', r),
        );
      const visibleCurrentFile = isPrivateFile
        ? null
        : Array.isArray(allowedLibraryIds)
          ? st.currentFileLibraryId !== null &&
            allowedLibraryIds.includes(st.currentFileLibraryId)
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
        // Task errors can contain paths from another user's or locked media.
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
        cacheDir:
          Array.isArray(allowedLibraryIds) ? '' : diskInfo.cacheDir,
        visionCached: diskInfo.visionCached,
        textCached: diskInfo.textCached,
        cached: diskInfo.cached,
        sizeBytes: diskInfo.sizeBytes,
        downloading: this.clipDownloadState.downloading,
        downloadProgress: this.clipDownloadState.downloadProgress,
        downloadMessage: this.clipDownloadState.downloadMessage,
        lastError: this.clipDownloadState.lastError,
      },
      totalPhotos,
      tasks: {
        clip: buildTask('clip', clipDone, totalPhotos, this.clipEngine.isLoaded()),
        face: buildTask('face', faceDone, totalPhotos, this.faceEngine.isLoaded()),
        ocr: buildTask('ocr', ocrDone, ocrTotal, this.ocrEngine.isLoaded()),
      },
      peopleCount: toNumber(peopleRow.cnt),
      facesCount: toNumber(facesRow.cnt),
      ocrWithTextCount: toNumber(ocrTextRow.cnt),
    };
  }

  async downloadClipModel(
    allowedLibraryIds?: number[] | null,
  ): Promise<AiStatusResponse> {
    if (this.stoppedAll || this.clipDownloadState.downloading) {
      return this.getStatus(allowedLibraryIds);
    }

    this.clipDownloadState.downloading = true;
    this.clipDownloadState.downloadProgress = 0;
    this.clipDownloadState.downloadMessage =
      this.hfMirror === 'mirror'
        ? '正在连接国内加速镜像 (hf-mirror.com)...'
        : '正在连接官方源 (huggingface.co)...';
    this.clipDownloadState.lastError = null;
    this.emitStatus(true);

    const job = (async () => {
      try {
        if (this.clipEngine.prefetch) {
          await this.clipEngine.prefetch((pct, msg) => {
            this.clipDownloadState.downloadProgress = pct;
            this.clipDownloadState.downloadMessage = msg;
            this.emitStatus(false);
          });
        }
      } catch (err) {
        this.clipDownloadState.lastError =
          (err as Error).message || 'SigLIP2 模型下载失败';
      } finally {
        this.clipDownloadState.downloading = false;
        this.clipDownloadState.downloadProgress = null;
        this.clipDownloadState.downloadMessage = null;
        this.clipDownloadState.promise = null;
        this.emitStatus(true);
      }
    })();

    this.clipDownloadState.promise = job;
    return this.getStatus(allowedLibraryIds);
  }

  async clearClipModelCache(
    allowedLibraryIds?: number[] | null,
  ): Promise<AiStatusResponse> {
    if (this.clipDownloadState.downloading) {
      throw new AiPermissionError('SigLIP2 模型正在下载中，请稍后再清理', 409);
    }
    if (this.tasks.clip.running) {
      await this.stopTask('clip');
    }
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
    },
    preferThumb: boolean,
    allowSmFallbackWhenOffline = false,
  ): Promise<
    | { filePath: string; cleanup: () => Promise<void>; offline?: false }
    | { offline: true }
    | null
  > {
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
    const decodeOriginal = async (maxDim: number) => {
      if (!absPath) return null;
      const extLower = row.ext.toLowerCase();
      if (HEIC_EXTS.has(extLower) || RAW_EXTS.has(extLower)) {
        if (fs.existsSync(lgThumb)) {
          return { filePath: lgThumb, cleanup: noop };
        }
        return await decodeToSharpSource(
          this.cfg,
          absPath,
          extLower,
          'photo',
          null,
          maxDim,
        );
      }
      return { filePath: absPath, cleanup: noop };
    };

    if (preferThumb) {
      if (fs.existsSync(smThumb)) return { filePath: smThumb, cleanup: noop };
      if (fs.existsSync(lgThumb)) return { filePath: lgThumb, cleanup: noop };
      if (!rootOnline) return { offline: true };
      return await decodeOriginal(400);
    }

    if (absPath) {
      return await decodeOriginal(1800);
    }
    if (fs.existsSync(lgThumb)) return { filePath: lgThumb, cleanup: noop };
    if (!rootOnline) {
      if (allowSmFallbackWhenOffline && fs.existsSync(smThumb)) {
        return { filePath: smThumb, cleanup: noop };
      }
      return { offline: true };
    }
    if (fs.existsSync(smThumb)) return { filePath: smThumb, cleanup: noop };
    return null;
  }

  async queueAutoIndexForNewMedia(): Promise<AiTaskKey[]> {
    if (this.stoppedAll) return [];
    const triggered: AiTaskKey[] = [];
    const status = this.getStatus();
    const candidates: AiTaskKey[] = ['ocr', 'face'];
    if (status.clipModel.cached) {
      candidates.push('clip');
    }
    for (const key of candidates) {
      const task = status.tasks[key];
      if (!task.running && !task.paused && task.pending > 0) {
        await this.startTask(key);
        triggered.push(key);
      }
    }
    return triggered;
  }

  async startTask(
    task: AiTaskKey | 'all',
    opts: { reindex?: boolean; allowedLibraryIds?: number[] | null } = {},
  ): Promise<AiStatusResponse> {
    if (this.stoppedAll) return this.getStatus(opts.allowedLibraryIds);
    const keys: AiTaskKey[] =
      task === 'all' ? ['ocr', 'face', 'clip'] : [task];

    for (const k of keys) {
      if (this.tasks[k].running) continue;
      if (opts.reindex) {
        this.resetTaskFlag(k);
      }
      this.tasks[k].stopRequested = false;
      this.tasks[k].lastError = null;
      this.tasks[k].running = true;

      // Serialize heavy WASM/ONNX/Tesseract loops through executionChain so 'all' never thrashes RAM/CPU
      let startedExecuting = false;
      let cancelQueued!: () => void;
      const queuedCancelPromise = new Promise<void>((resolve) => {
        cancelQueued = resolve;
      });
      (this.tasks[k] as { cancelIfQueued?: () => void }).cancelIfQueued = () => {
        if (!startedExecuting) {
          this.tasks[k].running = false;
          this.tasks[k].promise = null;
          cancelQueued();
        }
      };

      const scheduled = this.executionChain
        .then(async () => {
          if (this.tasks[k].stopRequested || this.stoppedAll) return;
          startedExecuting = true;
          await this.runLoop(k);
        })
        .catch((err) => {
          this.tasks[k].lastError = (err as Error).message || String(err);
          console.warn(`[ai:${k}] task failed:`, this.tasks[k].lastError);
        })
        .finally(() => {
          this.tasks[k].running = false;
          this.tasks[k].currentFile = null;
          this.tasks[k].currentFileLibraryId = null;
          this.tasks[k].currentFileFolderPath = null;
          this.tasks[k].downloadProgress = null;
          this.tasks[k].downloadMessage = null;
          this.tasks[k].promise = null;
          delete (this.tasks[k] as { cancelIfQueued?: () => void }).cancelIfQueued;
          cancelQueued();
          this.emitStatus();
        });

      this.tasks[k].promise = Promise.race([scheduled, queuedCancelPromise]);
      this.executionChain = scheduled.catch(() => undefined);
    }
    this.emitStatus();
    return this.getStatus(opts.allowedLibraryIds);
  }

  async stopTask(
    task: AiTaskKey | 'all',
    allowedLibraryIds?: number[] | null,
  ): Promise<AiStatusResponse> {
    const keys: AiTaskKey[] =
      task === 'all' ? ['clip', 'face', 'ocr'] : [task];
    const waits: Promise<void>[] = [];
    for (const k of keys) {
      this.tasks[k].stopRequested = true;
      (this.tasks[k] as { cancelIfQueued?: () => void }).cancelIfQueued?.();
      if (this.tasks[k].promise) {
        waits.push(this.tasks[k].promise!);
      }
    }
    await Promise.allSettled(waits);
    this.emitStatus();
    return this.getStatus(allowedLibraryIds);
  }

  private resetTaskFlag(key: AiTaskKey): void {
    const nowIso = new Date().toISOString();
    withTransaction(this.db, () => {
      if (key === 'clip') {
        this.db
          .prepare('UPDATE media_ai_state SET clip_done = 0, updated_at = ?')
          .run(nowIso);
      } else if (key === 'face') {
        this.db
          .prepare('UPDATE media_ai_state SET face_done = 0, updated_at = ?')
          .run(nowIso);
      } else if (key === 'ocr') {
        this.db
          .prepare('UPDATE media_ai_state SET ocr_done = 0, updated_at = ?')
          .run(nowIso);
      }
    });
  }

  private fetchPendingBatch(
    key: AiTaskKey,
    limit = 20,
    excludeIds?: ReadonlySet<number>,
    offlineLibraryIds?: ReadonlySet<number>,
  ): Array<{
    id: number;
    libraryId: number;
    folderPath: string;
    filename: string;
    rootPath: string;
    rootIdentity: string | null;
    relPath: string;
    ext: string;
    mtimeMs: number;
    fileSize: number;
  }> {
    let extraWhere = '';
    if (key === 'clip') {
      extraWhere = 'COALESCE(ai.clip_done, 0) = 0';
    } else if (key === 'face') {
      extraWhere = 'COALESCE(ai.face_done, 0) = 0';
    } else {
      extraWhere =
        this.ocrScope === 'screenshots'
          ? 'COALESCE(ai.ocr_done, 0) = 0 AND m.is_screenshot = 1'
          : 'COALESCE(ai.ocr_done, 0) = 0';
    }

    const params: Array<string | number> = [];
    let excludeSql = '';
    if (excludeIds && excludeIds.size > 0) {
      excludeSql += ' AND m.id NOT IN (SELECT value FROM json_each(?))';
      params.push(JSON.stringify(Array.from(excludeIds)));
    }
    if (offlineLibraryIds && offlineLibraryIds.size > 0) {
      const libs = Array.from(offlineLibraryIds);
      excludeSql += ` AND m.library_id NOT IN (${libs.map(() => '?').join(',')})`;
      params.push(...libs);
    }
    params.push(limit);

    const rows = this.db
      .prepare(
        `
        SELECT m.id, m.library_id, m.folder_path, m.filename, l.root_path, l.root_identity, m.rel_path, m.ext,
               m.mtime_ms, m.file_size
        FROM media m
        JOIN libraries l ON l.id = m.library_id
        LEFT JOIN media_ai_state ai ON ai.media_id = m.id
        WHERE m.deleted_at IS NULL
          AND m.missing_since IS NULL
          AND m.media_type = 'photo'
          AND ${extraWhere}
          ${excludeSql}
        ORDER BY m.taken_at_ts DESC, m.id DESC
        LIMIT ?
        `,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: toNumber(r.id),
      libraryId: toNumber(r.library_id),
      folderPath: String(r.folder_path ?? ''),
      filename: String(r.filename),
      rootPath: String(r.root_path),
      rootIdentity: r.root_identity == null ? null : String(r.root_identity),
      relPath: String(r.rel_path),
      ext: String(r.ext),
      mtimeMs: toNumber(r.mtime_ms),
      fileSize: toNumber(r.file_size),
    }));
  }

  private isMediaRevisionStillCurrent(
    mediaId: number,
    expected?: { mtimeMs: number; fileSize: number },
  ): boolean {
    const row = this.db
      .prepare(
        'SELECT mtime_ms, file_size, deleted_at FROM media WHERE id = ?',
      )
      .get(mediaId) as
      | { mtime_ms: number | bigint; file_size: number | bigint; deleted_at: string | null }
      | undefined;
    if (!row || row.deleted_at !== null) return false;
    if (!expected) return true;
    return (
      toNumber(row.mtime_ms) === expected.mtimeMs &&
      toNumber(row.file_size) === expected.fileSize
    );
  }

  private markClipDone(
    mediaId: number,
    vec: Float32Array | null,
    expected?: { mtimeMs: number; fileSize: number },
    libraryId = 0,
  ): void {
    const nowIso = new Date().toISOString();
    let committed = false;
    withTransaction(this.db, () => {
      if (!this.isMediaRevisionStillCurrent(mediaId, expected)) return;
      if (vec && vec.length > 0) {
        this.db
          .prepare(
            `
            INSERT INTO media_embeddings (media_id, model, dim, vector, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(media_id) DO UPDATE SET
              model = excluded.model,
              dim = excluded.dim,
              vector = excluded.vector,
              updated_at = excluded.updated_at
            `,
          )
          .run(
            mediaId,
            this.clipEngine.modelId,
            vec.length,
            float32ToBuffer(vec),
            nowIso,
          );
      }
      this.db
        .prepare(
          `
          INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
          VALUES (?, 1, 0, 0, NULL, ?)
          ON CONFLICT(media_id) DO UPDATE SET clip_done = 1, updated_at = excluded.updated_at
          `,
        )
        .run(mediaId, nowIso);
      committed = true;
    });
    if (committed && vec && vec.length > 0 && (this.vectorsReady || this.vectorLoad)) {
      let resolvedLibId = libraryId;
      if (resolvedLibId <= 0) {
        const libRow = this.db
          .prepare('SELECT library_id FROM media WHERE id = ?')
          .get(mediaId) as { library_id: number | bigint } | undefined;
        resolvedLibId = libRow ? toNumber(libRow.library_id) : 0;
      }
      this.vectorIndex.upsert(mediaId, vec, resolvedLibId);
    }
  }

  private markFaceDone(
    mediaId: number,
    faces: Array<{
      boxX: number;
      boxY: number;
      boxW: number;
      boxH: number;
      confidence: number;
      embedding: Float32Array;
    }>,
    expected?: { mtimeMs: number; fileSize: number },
  ): void {
    const nowIso = new Date().toISOString();
    const staleFaceIds: number[] = [];

    withTransaction(this.db, () => {
      if (!this.isMediaRevisionStillCurrent(mediaId, expected)) return;
      // Capture existing faces before replacement so named person assignments survive reindexing
      const prevFaces = this.db
        .prepare(
          `
          SELECT mf.id, mf.person_id, mf.box_x, mf.box_y, mf.box_w, mf.box_h, mf.embedding, p.name AS person_name
          FROM media_faces mf
          LEFT JOIN people p ON p.id = mf.person_id
          WHERE mf.media_id = ?
          `,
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
      }>;

      const hadNamedPrev = prevFaces.some((pf) => Boolean(pf.person_name?.trim()));
      const remove = this.db.prepare('DELETE FROM media_faces WHERE id=? AND media_id=?');
      for (const previous of prevFaces) {
        if (previous.person_name?.trim()) continue;
        remove.run(previous.id, mediaId);
        staleFaceIds.push(toNumber(previous.id));
      }
      const updateNamed = this.db.prepare(`UPDATE media_faces SET box_x=?, box_y=?, box_w=?, box_h=?,
        confidence=?, embedding=? WHERE id=? AND media_id=?`);
      const ins = this.db.prepare(
        `
        INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      // Rank all candidates before assigning, so detector ordering cannot claim another face's best match.
      const candidates = prevFaces.filter(p => p.person_id !== null && p.person_name?.trim()).flatMap(p => {
        const vector = bufferToFloat32(p.embedding);
        return faces.flatMap((face, index) => {
          const distance = Math.hypot(face.boxX + face.boxW / 2 - Number(p.box_x) - Number(p.box_w) / 2,
            face.boxY + face.boxH / 2 - Number(p.box_y) - Number(p.box_h) / 2);
          const similarity = vector.length === face.embedding.length ? cosineSimilarity(vector, face.embedding) : 0;
          if (similarity < 0.62 && distance >= 0.14) return [];
          return [{ index, oldId: toNumber(p.id),
            score: similarity >= 0.62 ? 2 + similarity - distance * 0.1 : 1 - distance }];
        });
      }).sort((a, b) => b.score - a.score || a.oldId - b.oldId || a.index - b.index);
      const assignments = new Map<number, number>();
      const usedFaces = new Set<number>();
      for (const candidate of candidates) {
        if (assignments.has(candidate.index) || usedFaces.has(candidate.oldId)) continue;
        assignments.set(candidate.index, candidate.oldId);
        usedFaces.add(candidate.oldId);
      }
      for (const [index, f] of faces.entries()) {
        const oldId = assignments.get(index);
        if (oldId !== undefined) {
          updateNamed.run(f.boxX, f.boxY, f.boxW, f.boxH, f.confidence, serializeFaceEmbedding(f.embedding), oldId, mediaId);
          staleFaceIds.push(oldId);
          continue;
        }
        ins.run(
          mediaId,
          null,
          f.boxX,
          f.boxY,
          f.boxW,
          f.boxH,
          f.confidence,
          serializeFaceEmbedding(f.embedding),
          nowIso,
        );
      }
      this.db
        .prepare(
          `
          INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
          VALUES (?, 0, 1, 0, NULL, ?)
          ON CONFLICT(media_id) DO UPDATE SET face_done = 1, updated_at = excluded.updated_at
          `,
        )
        .run(mediaId, nowIso);
      if (hadNamedPrev) {
        syncMediaFts(this.db, mediaId);
      }
    });

    for (const fid of staleFaceIds) {
      fs.promises
        .unlink(path.join(this.cfg.facesCacheDir, `${fid}.webp`))
        .catch(() => {});
    }
  }

  private markOcrDone(
    mediaId: number,
    text: string | null,
    expected?: { mtimeMs: number; fileSize: number },
  ): void {
    const nowIso = new Date().toISOString();
    const cleaned = text && text.trim() ? text.trim() : null;
    withTransaction(this.db, () => {
      if (!this.isMediaRevisionStillCurrent(mediaId, expected)) return;
      this.db
        .prepare(
          `
          INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
          VALUES (?, 0, 0, 1, ?, ?)
          ON CONFLICT(media_id) DO UPDATE SET
            ocr_done = 1,
            ocr_text = excluded.ocr_text,
            updated_at = excluded.updated_at
          `,
        )
        .run(mediaId, cleaned, nowIso);
      syncMediaFts(this.db, mediaId);
    });
  }

  private async runLoop(key: AiTaskKey): Promise<void> {
    const st = this.tasks[key];
    let unprocessedFacesSinceCluster = 0;
    const deferredIds = new Set<number>();
    const offlineLibraryIds = new Set<number>();

    while (!st.stopRequested && !this.stoppedAll) {
      const batch = this.fetchPendingBatch(key, 20, deferredIds, offlineLibraryIds);
      if (batch.length === 0) break;

      for (const item of batch) {
        if (st.stopRequested || this.stoppedAll) break;
        if (offlineLibraryIds.has(item.libraryId)) continue;
        st.currentFile = item.filename;
        st.currentFileLibraryId = item.libraryId;
        st.currentFileFolderPath = item.folderPath;
        this.emitStatus(false);

        let source:
          | { filePath: string; cleanup: () => Promise<void>; offline?: false }
          | { offline: true }
          | null = null;
        try {
          source = await this.resolveAnalysisImageSource(item, key === 'clip');
        } catch (err) {
          st.lastError = (err as Error).message || String(err);
          console.warn(`[ai:${key}] source failed:`, st.lastError);
          source = null;
        }

        if (source && source.offline) {
          // Drive temporarily detached: skip entire offline library in this pass rather than O(N^2) deferredIds
          offlineLibraryIds.add(item.libraryId);
          continue;
        }

        const expectedRev = { mtimeMs: item.mtimeMs, fileSize: item.fileSize };
        if (!source) {
          st.lastError ??= '部分照片的原片和预览暂时不可读取，可在恢复后重新运行。';
          deferredIds.add(item.id);
          continue;
        }

        try {
          const imgPath = source.filePath;
          if (key === 'clip') {
            const vec = await this.clipEngine.embedImage(
              imgPath,
              (pct, msg) => {
                st.downloadProgress = pct;
                st.downloadMessage = msg;
                this.emitStatus(false);
              },
            );
            st.downloadProgress = null;
            st.downloadMessage = null;
            this.markClipDone(item.id, vec, expectedRev, item.libraryId);
          } else if (key === 'face') {
            const faces = await this.faceEngine.detectFaces(imgPath);
            this.markFaceDone(item.id, faces, expectedRev);
            if (faces.length > 0) {
              unprocessedFacesSinceCluster += faces.length;
              if (unprocessedFacesSinceCluster >= 40) {
                clusterFaces(this.db, { centroidCache: this.faceCentroidCache });
                unprocessedFacesSinceCluster = 0;
              }
            }
          } else {
            const text = await this.ocrEngine.extractText(imgPath);
            this.markOcrDone(item.id, text, expectedRev);
          }
        } catch (err) {
          const msg = (err as Error).message || String(err);
          st.lastError = msg;
          console.warn(`[ai:${key}] processing failed:`, msg);
          // If model initialization/download itself failed, stop loop gracefully rather than skipping all photos
          const isModelFailure =
            (key === 'clip' && !this.clipEngine.isLoaded('vision')) ||
            (key === 'face' && !this.faceEngine.isLoaded()) ||
            (key === 'ocr' && !this.ocrEngine.isLoaded());
          if (isModelFailure) {
            st.stopRequested = true;
            this.emitStatus(true);
            break;
          }
          // Retry on the next run while retaining the last successful analysis.
          deferredIds.add(item.id);
        } finally {
          await source.cleanup().catch(() => {});
        }

        this.emitStatus(false);
        await new Promise((r) => setImmediate(r));
      }
    }

    if (key === 'face' && unprocessedFacesSinceCluster > 0) {
      clusterFaces(this.db, { centroidCache: this.faceCentroidCache });
    }
    this.touchModelActivity();
  }

  async semanticSearch(
    query: string,
    limit = 60,
    allowedLibraryIds?: number[] | null,
    allowModelLoad = true,
  ): Promise<SemanticSearchResponse> {
    const clean = query.trim();
    const libCond = buildAllowedLibraryCondition(
      'm.library_id',
      allowedLibraryIds,
    );
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    const libSql = [
      libCond.clause ? `AND ${libCond.clause}` : '',
      privCond.clause ? `AND ${privCond.clause}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media m WHERE m.deleted_at IS NULL AND m.media_type = 'photo' ${libSql}`,
      )
      .get(...libCond.params, ...privCond.params) as { cnt: number | bigint };
    const totalPhotos = toNumber(totalRow.cnt);

    if (!clean) {
      const count = this.db.prepare(`SELECT COUNT(*) AS cnt FROM media_embeddings me JOIN media m ON m.id=me.media_id
        WHERE me.model=? AND m.deleted_at IS NULL ${libSql}`).get(this.clipEngine.modelId, ...libCond.params, ...privCond.params);
      const indexedCount = toNumber(count?.cnt);
      return {
        query: '',
        model: this.clipEngine.modelId,
        indexedCount,
        totalPhotos,
        elapsedMs: 0,
        items: [],
      };
    }

    const t0 = performance.now();
    await this.ensureVectorIndex();
    const queryVec = await this.clipEngine.embedText(clean, (pct, msg) => {
      this.tasks.clip.downloadProgress = pct;
      this.tasks.clip.downloadMessage = msg;
      this.emitStatus();
    }, { allowLoad: allowModelLoad });
    this.tasks.clip.downloadProgress = null;
    this.tasks.clip.downloadMessage = null;

    await this.ensureVectorIndex();
    this.touchModelActivity();
    const allowedLibsSet = Array.isArray(allowedLibraryIds)
      ? new Set(allowedLibraryIds)
      : null;
    const deniedMediaIds = this.getHiddenIndexedMediaIds();
    const clampedLimit = Math.min(200, Math.max(1, limit));
    const hits = this.vectorIndex.search(
      queryVec,
      clampedLimit * 2,
      0.05,
      undefined,
      null,
      { allowedLibraryIds: allowedLibsSet, deniedMediaIds },
    );
    const items = this.hydrateHits(hits, clampedLimit, allowedLibraryIds);

    return {
      query: clean,
      model: this.clipEngine.modelId,
      indexedCount: this.vectorIndex.countMatching(allowedLibsSet, deniedMediaIds),
      totalPhotos,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      items,
    };
  }

  isClipLoaded(kind: 'vision' | 'text'): boolean {
    return this.clipEngine.isLoaded(kind);
  }

  async findSimilarByMediaId(
    mediaId: number,
    limit = 40,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
    allowEmbedding = true,
  ): Promise<SemanticSearchResponse | null> {
    if (isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys)) {
      return null;
    }
    const libCond = buildAllowedLibraryCondition(
      'm.library_id',
      allowedLibraryIds,
    );
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    const libSql = libCond.clause ? `AND ${libCond.clause}` : '';
    const globalSql = [libSql, privCond.clause ? `AND ${privCond.clause}` : '']
      .filter(Boolean)
      .join(' ');

    // Ensure caller is allowed to inspect the source media item
    const sourceCheck = this.db
      .prepare(
        `SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.ext FROM media m JOIN libraries l ON l.id = m.library_id WHERE m.id = ? AND m.deleted_at IS NULL ${libSql}`,
      )
      .get(mediaId, ...libCond.params) as Record<string, unknown> | undefined;
    if (!sourceCheck) {
      return null;
    }

    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media m WHERE m.deleted_at IS NULL AND m.media_type = 'photo' ${globalSql}`,
      )
      .get(...libCond.params, ...privCond.params) as { cnt: number | bigint };
    const totalPhotos = toNumber(totalRow.cnt);

    const t0 = performance.now();
    await this.ensureVectorIndex();
    let vec = this.vectorIndex.getVector(mediaId);
    if (!vec) {
      const row = this.db
        .prepare(
          'SELECT model, vector FROM media_embeddings WHERE media_id = ?',
        )
        .get(mediaId) as { model: string; vector: Uint8Array } | undefined;
      if (row && row.model === this.clipEngine.modelId) {
        vec = bufferToFloat32(row.vector);
        this.vectorIndex.upsert(mediaId, vec, toNumber(sourceCheck.library_id));
      }
    }

    if (!vec && allowEmbedding) {
      const source = await this.resolveAnalysisImageSource(
        {
          id: toNumber(sourceCheck.id),
          rootPath: String(sourceCheck.root_path),
          rootIdentity: sourceCheck.root_identity == null ? null : String(sourceCheck.root_identity),
          relPath: String(sourceCheck.rel_path),
          ext: String(sourceCheck.ext),
        },
        true,
      );
      if (source && !source.offline) {
        try {
          vec = await this.clipEngine.embedImage(source.filePath);
          this.markClipDone(mediaId, vec, undefined, toNumber(sourceCheck.library_id));
        } finally {
          await source.cleanup().catch(() => {});
        }
      }
    }

    await this.ensureVectorIndex();
    this.touchModelActivity();
    if (isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys)) return null;
    const allowedLibsSet = Array.isArray(allowedLibraryIds)
      ? new Set(allowedLibraryIds)
      : null;
    const deniedMediaIds = this.getHiddenIndexedMediaIds();
    const indexedCount = this.vectorIndex.countMatching(allowedLibsSet, deniedMediaIds);

    if (!vec || vec.length === 0) {
      return {
        query: `#${mediaId}`,
        model: this.clipEngine.modelId,
        indexedCount,
        totalPhotos,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        items: [],
      };
    }

    const clampedLimit = Math.min(200, Math.max(1, limit));
    const hits = this.vectorIndex.search(
      vec,
      clampedLimit * 2,
      0.1,
      mediaId,
      null,
      { allowedLibraryIds: allowedLibsSet, deniedMediaIds },
    );
    const items = this.hydrateHits(hits, clampedLimit, allowedLibraryIds);

    return {
      query: `similar:${mediaId}`,
      model: this.clipEngine.modelId,
      indexedCount,
      totalPhotos,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      items,
    };
  }

  private hydrateHits(
    hits: Array<{ mediaId: number; score: number }>,
    limit: number,
    allowedLibraryIds?: number[] | null,
  ): SemanticSearchItem[] {
    if (hits.length === 0) return [];
    const libCond = buildAllowedLibraryCondition(
      'm.library_id',
      allowedLibraryIds,
    );
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global' });
    const libSql = [
      libCond.clause ? `AND ${libCond.clause}` : '',
      privCond.clause ? `AND ${privCond.clause}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const slice = hits.slice(
      0,
      Array.isArray(allowedLibraryIds) || privCond.clause
        ? Math.max(limit * 6, 300)
        : limit * 2,
    );
    const ids = slice.map((h) => h.mediaId);
    const ph = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `
        SELECT ${MEDIA_ITEM_SELECT}
        FROM media m
        WHERE m.id IN (${ph}) AND m.deleted_at IS NULL ${libSql}
        `,
      )
      .all(...ids, ...libCond.params, ...privCond.params) as Array<
      Record<string, unknown>
    >;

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

  getPeople(
    includeHidden = false,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): PersonSummary[] {
    const hiddenClause = includeHidden ? '' : 'AND p.is_hidden = 0';
    const libCond = buildAllowedLibraryCondition(
      'm.library_id',
      allowedLibraryIds,
    );
    const privCond = buildPrivacySqlCondition(this.db, 'm', { kind: 'global', unlockedKeys });
    const libSql = [
      libCond.clause ? `AND ${libCond.clause}` : '',
      privCond.clause ? `AND ${privCond.clause}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const scopeParams = [...libCond.params, ...privCond.params];

    const rows = this.db
      .prepare(
        `
        SELECT
          p.id,
          p.name,
          p.cover_face_id,
          p.is_hidden,
          COUNT(mf.id) AS face_count,
          COUNT(DISTINCT mf.media_id) AS media_count,
          MAX(m.taken_at) AS latest_taken_at
        FROM people p
        JOIN media_faces mf ON mf.person_id = p.id
        JOIN media m ON m.id = mf.media_id AND m.deleted_at IS NULL
        WHERE 1 = 1 ${hiddenClause} ${libSql}
        GROUP BY p.id
        ORDER BY
          CASE WHEN p.name IS NOT NULL AND TRIM(p.name) != '' THEN 0 ELSE 1 END ASC,
          media_count DESC,
          p.id ASC
        `,
      )
      .all(...scopeParams) as Array<Record<string, unknown>>;

    const sampleStmt = this.db.prepare(
      `
      SELECT mf.id
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      WHERE mf.person_id = ? AND m.deleted_at IS NULL ${libSql}
      ORDER BY mf.confidence DESC, mf.id ASC
      LIMIT 4
      `,
    );
    const validCoverStmt = this.db.prepare(
      `
      SELECT 1
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      WHERE mf.id = ? AND mf.person_id = ? AND m.deleted_at IS NULL ${libSql}
      LIMIT 1
      `,
    );

    return rows.map((r) => {
      const id = toNumber(r.id);
      const name = r.name === null ? null : String(r.name).trim() || null;
      const samples = sampleStmt.all(id, ...scopeParams) as Array<{
        id: number | bigint;
      }>;
      const sampleIds = samples.map((s) => toNumber(s.id));
      const rawCover =
        r.cover_face_id === null ? null : toNumber(r.cover_face_id);
      const isCoverVisible =
        rawCover !== null &&
        (sampleIds.includes(rawCover) ||
          Boolean(validCoverStmt.get(rawCover, id, ...scopeParams)));
      const coverFaceId = isCoverVisible
        ? rawCover
        : (sampleIds[0] ?? null);

      return {
        id,
        name,
        displayName: name ?? `未命名人物 #${id}`,
        coverFaceId,
        faceCount: toNumber(r.face_count),
        mediaCount: toNumber(r.media_count),
        isHidden: toNumber(r.is_hidden) === 1,
        sampleFaceIds: sampleIds,
        latestTakenAt:
          r.latest_taken_at === null ? null : String(r.latest_taken_at),
      };
    });
  }

  private assertPersonMutable(
    personId: number,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): void {
    const existing = this.db
      .prepare('SELECT id FROM people WHERE id = ?')
      .get(personId);
    if (!existing) {
      throw new AiPermissionError('人物不存在', 404);
    }
    const allowedJson = JSON.stringify(allowedLibraryIds ?? []);
    const visibleRow = !Array.isArray(allowedLibraryIds) || this.db
      .prepare(
        `
        SELECT 1
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE mf.person_id = ?
          AND m.deleted_at IS NULL
          AND m.library_id IN (SELECT value FROM json_each(?))
        LIMIT 1
        `,
      )
      .get(personId, allowedJson);
    if (!visibleRow) {
      throw new AiPermissionError('人物不存在', 404);
    }

    const privacy = buildPrivacySqlCondition(this.db, 'm', { kind: 'locked_only', unlockedKeys });
    const violations: string[] = [];
    const params: Array<string | number> = [personId];
    if (Array.isArray(allowedLibraryIds)) {
      violations.push('m.library_id NOT IN (SELECT value FROM json_each(?))');
      params.push(allowedJson);
    }
    if (privacy.clause) {
      violations.push(`NOT (${privacy.clause})`);
      params.push(...privacy.params);
    }
    const forbiddenRow = violations.length && this.db.prepare(`SELECT 1 FROM media_faces mf
      JOIN media m ON m.id = mf.media_id WHERE mf.person_id = ? AND (${violations.join(' OR ')}) LIMIT 1`).get(...params);
    if (forbiddenRow) {
      throw new AiPermissionError(
        '该人物关联了无权访问图库的照片，仅管理员可修改或合并',
        403,
      );
    }
  }

  updatePerson(
    personId: number,
    patch: { name?: string | null; coverFaceId?: number; isHidden?: boolean },
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): PersonSummary | null {
    this.assertPersonMutable(personId, allowedLibraryIds, unlockedKeys);

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    let nameChanged = false;

    if (patch.name !== undefined) {
      const cleanName =
        patch.name === null ? null : String(patch.name).trim() || null;
      sets.push('name = ?');
      params.push(cleanName);
      nameChanged = true;
    }

    if (patch.coverFaceId !== undefined) {
      const validFace = this.db
        .prepare(
          `
          SELECT mf.id, m.library_id
          FROM media_faces mf
          JOIN media m ON m.id = mf.media_id
          WHERE mf.id = ? AND mf.person_id = ? AND m.deleted_at IS NULL
          `,
        )
        .get(patch.coverFaceId, personId) as
        | { id: number | bigint; library_id: number | bigint }
        | undefined;
      if (
        validFace &&
        (!Array.isArray(allowedLibraryIds) ||
          allowedLibraryIds.includes(toNumber(validFace.library_id)))
      ) {
        sets.push('cover_face_id = ?');
        params.push(patch.coverFaceId);
      }
    }

    if (typeof patch.isHidden === 'boolean') {
      sets.push('is_hidden = ?');
      params.push(patch.isHidden ? 1 : 0);
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString());
      params.push(personId);
      this.db
        .prepare(`UPDATE people SET ${sets.join(', ')} WHERE id = ?`)
        .run(...params);
    }

    if (nameChanged) {
      const mediaRows = this.db
        .prepare('SELECT DISTINCT media_id FROM media_faces WHERE person_id = ?')
        .all(personId) as Array<{ media_id: number | bigint }>;
      syncMediaFtsBatch(
        this.db,
        mediaRows.map((m) => toNumber(m.media_id)),
      );
    }

    this.invalidateFaceCentroidCache();
    this.emitStatus();
    return (
      this.getPeople(true, allowedLibraryIds, unlockedKeys).find((p) => p.id === personId) ??
      null
    );
  }

  mergePeople(
    sourcePersonIds: number[],
    targetPersonId: number,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): boolean {
    this.assertPersonMutable(targetPersonId, allowedLibraryIds, unlockedKeys);

    const sources = Array.from(
      new Set(sourcePersonIds.filter((id) => id > 0 && id !== targetPersonId)),
    );
    if (sources.length === 0) return true;
    for (const sid of sources) {
      this.assertPersonMutable(sid, allowedLibraryIds, unlockedKeys);
    }

    const affectedMedia = new Set<number>();
    withTransaction(this.db, () => {
      const allIds = [targetPersonId, ...sources];
      const ph = allIds.map(() => '?').join(',');
      const mediaRows = this.db
        .prepare(
          `SELECT DISTINCT media_id FROM media_faces WHERE person_id IN (${ph})`,
        )
        .all(...allIds) as Array<{ media_id: number | bigint }>;
      for (const r of mediaRows) affectedMedia.add(toNumber(r.media_id));

      const srcPh = sources.map(() => '?').join(',');
      this.db
        .prepare(
          `UPDATE media_faces SET person_id = ? WHERE person_id IN (${srcPh})`,
        )
        .run(targetPersonId, ...sources);
      this.db
        .prepare(`DELETE FROM people WHERE id IN (${srcPh})`)
        .run(...sources);

      const nowIso = new Date().toISOString();
      this.db
        .prepare('UPDATE people SET updated_at = ? WHERE id = ?')
        .run(nowIso, targetPersonId);
    });

    if (affectedMedia.size > 0) {
      syncMediaFtsBatch(this.db, Array.from(affectedMedia));
    }
    this.invalidateFaceCentroidCache();
    this.emitStatus();
    return true;
  }

  reassignFace(
    faceId: number,
    targetPersonId?: number | null,
    newPersonName?: string,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): { personId: number; mediaId: number } | null {
    const face = this.db
      .prepare(
        `
        SELECT mf.id, mf.media_id, mf.person_id, m.library_id
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE mf.id = ? AND m.deleted_at IS NULL
        `,
      )
      .get(faceId) as
      | {
          id: number | bigint;
          media_id: number | bigint;
          person_id: number | bigint | null;
          library_id: number | bigint;
        }
      | undefined;
    if (!face) return null;

    if (
      Array.isArray(allowedLibraryIds) &&
      !allowedLibraryIds.includes(toNumber(face.library_id))
    ) {
      throw new AiPermissionError('未找到人脸记录', 404);
    }

    const mediaId = toNumber(face.media_id);
    if (isMediaIdLockedForRequest(this.db, mediaId, unlockedKeys)) {
      throw new AiPermissionError('该照片位于已加密文件夹中，请先解锁', 403);
    }

    if (targetPersonId && targetPersonId > 0) {
      this.assertPersonMutable(targetPersonId, allowedLibraryIds, unlockedKeys);
    }
    const oldPersonId = face.person_id === null ? null : toNumber(face.person_id);
    if (oldPersonId && oldPersonId !== targetPersonId) this.assertPersonMutable(oldPersonId, allowedLibraryIds, unlockedKeys);
    let finalPersonId = 0;

    withTransaction(this.db, () => {
      const nowIso = new Date().toISOString();
      if (targetPersonId && targetPersonId > 0) {
        finalPersonId = targetPersonId;
      } else {
        const cleanName = newPersonName ? newPersonName.trim() || null : null;
        const ins = this.db
          .prepare(
            `
            INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at)
            VALUES (?, ?, 0, ?, ?)
            `,
          )
          .run(cleanName, faceId, nowIso, nowIso);
        finalPersonId = toNumber(ins.lastInsertRowid);
      }

      this.db
        .prepare('UPDATE media_faces SET person_id = ? WHERE id = ?')
        .run(finalPersonId, faceId);

      if (oldPersonId && oldPersonId !== finalPersonId) {
        const remaining = this.db
          .prepare(
            'SELECT id FROM media_faces WHERE person_id = ? ORDER BY confidence DESC, id ASC LIMIT 1',
          )
          .get(oldPersonId) as { id: number | bigint } | undefined;
        if (!remaining) {
          this.db.prepare('DELETE FROM people WHERE id = ?').run(oldPersonId);
        } else {
          this.db
            .prepare(
              'UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ? AND cover_face_id = ?',
            )
            .run(toNumber(remaining.id), nowIso, oldPersonId, faceId);
        }
      }
    });

    syncMediaFts(this.db, mediaId);
    this.invalidateFaceCentroidCache();
    this.emitStatus();
    return { personId: finalPersonId, mediaId };
  }

  reclusterUnnamedFaces(threshold?: number): {
    assignedFaces: number;
    newPeople: number;
  } {
    this.invalidateFaceCentroidCache();
    const res = clusterFaces(this.db, {
      threshold,
      reclusterUnnamed: true,
      centroidCache: this.faceCentroidCache,
    });
    this.emitStatus();
    return res;
  }

  getFaceMediaId(faceId: number): number | null {
    const row = this.db.prepare('SELECT media_id FROM media_faces WHERE id = ?').get(faceId);
    return row ? toNumber(row.media_id) : null;
  }

  async ensureFaceThumb(
    faceId: number,
    allowedLibraryIds?: number[] | null,
    unlockedKeys?: ReadonlySet<string>,
  ): Promise<string | null> {
    const row = this.db
      .prepare(
        `
        SELECT mf.id, mf.media_id, mf.box_x, mf.box_y, mf.box_w, mf.box_h,
               m.library_id, l.root_path, l.root_identity, m.rel_path, m.ext
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        JOIN libraries l ON l.id = m.library_id
        WHERE mf.id = ? AND m.deleted_at IS NULL
        `,
      )
      .get(faceId) as Record<string, unknown> | undefined;

    if (!row) return null;
    if (
      Array.isArray(allowedLibraryIds) &&
      !allowedLibraryIds.includes(toNumber(row.library_id))
    ) {
      return null;
    }
    if (isMediaIdLockedForRequest(this.db, toNumber(row.media_id), unlockedKeys)) {
      return null;
    }

    const outPath = path.join(this.cfg.facesCacheDir, `${faceId}.webp`);
    if (fs.existsSync(outPath)) return outPath;

    const mediaId = toNumber(row.media_id);
    const source = await this.resolveAnalysisImageSource(
      {
        id: mediaId,
        rootPath: String(row.root_path),
        rootIdentity: row.root_identity == null ? null : String(row.root_identity),
        relPath: String(row.rel_path),
        ext: String(row.ext),
      },
      false,
      true,
    );
    if (!source || source.offline) return null;

    try {
      await generateFaceThumb(
        source.filePath,
        {
          boxX: Number(row.box_x),
          boxY: Number(row.box_y),
          boxW: Number(row.box_w),
          boxH: Number(row.box_h),
        },
        outPath,
      );
    } finally {
      await source.cleanup().catch(() => {});
    }
    return outPath;
  }

  async stopAll(): Promise<void> {
    this.stoppedAll = true;
    this.invalidateFaceCentroidCache();
    this.hiddenIndexedCache = null;
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer);
      this.idleDisposeTimer = null;
    }
    this.reloadVectorsFromDb();
    if (this.pendingEmitTimer) {
      clearTimeout(this.pendingEmitTimer);
      this.pendingEmitTimer = null;
    }
    await this.stopTask('all');
    if (this.clipDownloadState.promise) {
      await this.clipDownloadState.promise.catch(() => undefined);
    }
    await Promise.allSettled([
      this.clipEngine.dispose(),
      this.faceEngine.dispose(),
      this.ocrEngine.dispose(),
    ]);
    this.subscribers.clear();
  }
}
