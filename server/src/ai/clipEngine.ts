import { debugFallback } from '../services/logger.js';
import { cacheStamp, isVerified, MODEL_ID, prepareModel } from './siglipFiles.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from '../config.js';
import { l2Normalize } from './vectorMath.js';

export type DownloadProgressCallback = (pct: number | null, message: string | null, received?: number) => void;

export interface ClipModelDiskInfo {
  cacheDir: string;
  visionCached: boolean;
  textCached: boolean;
  cached: boolean;
  sizeBytes: number;
}

export interface SemanticEmbeddingEngine {
  readonly modelId: string;
  isLoaded(kind?: 'vision' | 'text'): boolean;
  setHfMirror?(mirror: 'official' | 'mirror'): void;
  getCacheInfo?(): ClipModelDiskInfo;
  prefetch?(onProgress?: DownloadProgressCallback, signal?: AbortSignal): Promise<void>;
  cancelLoads?(): void;
  clearCache?(): Promise<void>;
  embedImage(imagePath: string, onProgress?: DownloadProgressCallback, signal?: AbortSignal): Promise<Float32Array>;
  embedText(query: string, onProgress?: DownloadProgressCallback, options?: { allowLoad?: boolean }): Promise<Float32Array>;
  dispose(): Promise<void>;
}

export const DEFAULT_CLIP_MODEL_ID = MODEL_ID;

interface TensorLike {
  data: Float32Array | number[];
  dims?: number[];
}

export class Siglip2Engine implements SemanticEmbeddingEngine {
  readonly modelId: string;
  private readonly cacheDir: string;
  private hfMirror: 'official' | 'mirror' = 'official';

  private processor: ((input: unknown, opts?: unknown) => Promise<unknown>) | null = null;
  private tokenizer: ((texts: string[], opts?: unknown) => Promise<unknown>) | null = null;
  private visionModel: ((inputs: unknown) => Promise<Record<string, TensorLike>>) | null = null;
  private textModel: ((inputs: unknown) => Promise<Record<string, TensorLike>>) | null = null;
  private RawImageCtor: (new (data: Uint8ClampedArray, w: number, h: number, ch: number) => unknown) | null = null;

  private readonly loading = new Set<AbortController>();
  private closing = false;
  private visionChain: Promise<unknown> = Promise.resolve();
  private textChain: Promise<unknown> = Promise.resolve();
  private cachedDiskInfo: { stamp: string; info: ClipModelDiskInfo } | null = null;

  constructor(cfg: AppConfig, modelId = DEFAULT_CLIP_MODEL_ID) {
    if (modelId !== MODEL_ID) throw new Error('缺少指定模型的固定校验清单');
    this.modelId = modelId;
    this.cacheDir = path.join(cfg.aiModelsDir, 'transformers');
  }

  isLoaded(kind?: 'vision' | 'text'): boolean {
    if (kind === 'vision') return this.visionModel !== null;
    if (kind === 'text') return this.textModel !== null;
    return this.visionModel !== null || this.textModel !== null;
  }

  setHfMirror(mirror: 'official' | 'mirror'): void {
    this.hfMirror = mirror;
  }

  private getModelCachePath(): string {
    return path.join(this.cacheDir, ...this.modelId.split('/'));
  }

  private getModelDirStamp(modelDir: string): string {
    const rootStat = fs.statSync(modelDir, { bigint: true, throwIfNoEntry: false });
    if (!rootStat) return 'missing';
    const onnxStat = fs.statSync(path.join(modelDir, 'onnx'), { bigint: true, throwIfNoEntry: false });
    return `${rootStat.mtimeNs}:${rootStat.size}:${onnxStat ? `${onnxStat.mtimeNs}:${onnxStat.size}` : 'none'}`;
  }

  getCacheInfo(): ClipModelDiskInfo {
    const modelDir = this.getModelCachePath();
    const visionStamp = cacheStamp(modelDir, 'vision'), textStamp = cacheStamp(modelDir, 'text');
    const dirStamp = this.getModelDirStamp(modelDir);
    const stamp = [dirStamp, visionStamp, textStamp].join('|');
    if (this.cachedDiskInfo?.stamp === stamp) {
      return this.cachedDiskInfo.info;
    }

    let sizeBytes = 0;
    const visionCached = isVerified(modelDir, 'vision', visionStamp);
    const textCached = isVerified(modelDir, 'text', textStamp);
    const walk = (dir: string, depth = 0) => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile()) {
          try {
            const st = fs.statSync(full);
            sizeBytes += st.size;
          } catch { /* ignore transient file races */ debugFallback('clipEngine.searchModel'); }
        }
      }
    };
    walk(modelDir);

    const info: ClipModelDiskInfo = { cacheDir: modelDir, visionCached, textCached, cached: visionCached && textCached, sizeBytes };
    // Partial weights share the same invalid stamp as missing files. Directory
    // timestamps can also coincide on NAS volumes or stay fixed as a download grows.
    this.cachedDiskInfo = info.cached || dirStamp === 'missing' ? { stamp, info } : null;
    return info;
  }

  async prefetch(onProgress?: DownloadProgressCallback, signal?: AbortSignal): Promise<void> {
    await this.runExclusiveAll(async () => {
      await this.ensureChannelLoaded('vision', (pct, msg, received) => {
        if (pct === null) return;
        onProgress?.(Math.min(50, Math.round(pct * 0.5)), msg ? `[1/2 视觉权重] ${msg}` : '正在下载视觉权重...', received);
      }, false, signal);
      await this.ensureChannelLoaded('text', (pct, msg, received) => {
        if (pct === null) return;
        onProgress?.(Math.min(100, 50 + Math.round(pct * 0.5)), msg ? `[2/2 文本权重] ${msg}` : '正在下载文本权重...', received);
      }, false, signal);
      this.cachedDiskInfo = null;
      onProgress?.(null, null);
    });
  }

  private runExclusive<T>(channel: 'vision' | 'text', fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const prev = channel === 'vision' ? this.visionChain : this.textChain;
    // A queued gallery task may be behind an unrelated manual download.
    // Release its caller promptly, but leave the shared channel serialized.
    let cancelQueued: (() => void) | undefined;
    const next = prev.then(() => {
      if (cancelQueued) signal?.removeEventListener('abort', cancelQueued);
      signal?.throwIfAborted();
      return fn();
    });
    const settled = next.then(() => undefined, () => undefined);
    if (channel === 'vision') this.visionChain = settled;
    else this.textChain = settled;
    if (!signal) return next;
    return new Promise<T>((resolve, reject) => {
      cancelQueued = () => reject(signal.reason);
      signal.addEventListener('abort', cancelQueued, { once: true });
      next.then(resolve, reject);
    });
  }

  private runExclusiveAll<T>(fn: () => Promise<T>): Promise<T> {
    const barrier = Promise.all([this.visionChain, this.textChain]).then(fn, fn);
    const settled = barrier.then(() => undefined, () => undefined);
    this.visionChain = settled;
    this.textChain = settled;
    return barrier;
  }

  private async disposeModels(): Promise<void> {
    const vm = this.visionModel as { dispose?: () => Promise<void> } | null;
    const tm = this.textModel as { dispose?: () => Promise<void> } | null;
    this.processor = null;
    this.tokenizer = null;
    this.visionModel = null;
    this.textModel = null;
    this.cachedDiskInfo = null;
    await Promise.allSettled([Promise.resolve(vm?.dispose?.()), Promise.resolve(tm?.dispose?.())]);
  }

  async clearCache(): Promise<void> {
    await this.runExclusiveAll(async () => {
      await this.disposeModels();
      await fsPromises.rm(this.getModelCachePath(), { recursive: true, force: true });
      this.cachedDiskInfo = null;
    });
  }

  private async getTransformersModule(onProgress: DownloadProgressCallback, channel: 'vision' | 'text',
    signal: AbortSignal, localOnly: boolean) {
    await prepareModel(this.getModelCachePath(), channel, this.hfMirror === 'mirror', localOnly, signal, onProgress);
    signal.throwIfAborted();
    const hf = (await import('@huggingface/transformers')) as any;
    this.RawImageCtor = hf.RawImage;
    const progressCallback = (info: { status?: string; file?: string; progress?: number }) => {
      if (!onProgress) return;
      if (info?.status === 'progress' && typeof info.progress === 'number') {
        const pct = Math.max(0, Math.min(100, Math.round(info.progress)));
        onProgress(pct, `正在下载 ${info.file ? path.basename(info.file) : '模型权重'} (${pct}%)`);
      } else if (info?.status === 'initiate' && info.file) {
        onProgress(0, `准备加载 ${path.basename(info.file)}...`);
      }
    };
    return { hf, progressCallback };
  }

  cancelLoads(): void {
    this.closing = true;
    for (const controller of this.loading) controller.abort(new Error('模型加载已取消'));
  }

  // Callers run on the per-channel queue (or the shared prefetch barrier).
  private async ensureChannelLoaded(channel: 'vision' | 'text', onProgress?: DownloadProgressCallback, localOnly = false, parent?: AbortSignal): Promise<void> {
    parent?.throwIfAborted();
    if (this.closing) throw new Error('服务正在关闭');
    if (channel === 'vision' ? this.processor && this.visionModel && this.RawImageCtor : this.tokenizer && this.textModel) return;
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', abort, { once: true });
    this.loading.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('模型加载超时，请检查网络后重试')), 180_000).unref();
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const load = (async () => {
      const { hf, progressCallback } = await this.getTransformersModule((pct, message, received) => {
        if (signal.aborted) return;
        timer.refresh();
        onProgress?.(pct, message, received);
      }, channel, signal, localOnly);
      signal.throwIfAborted();
      const options = { local_files_only: true, progress_callback: progressCallback };
      const directory = this.getModelCachePath();
      const helper = channel === 'vision' ? hf.AutoProcessor : hf.AutoTokenizer;
      const model = channel === 'vision' ? hf.SiglipVisionModel : hf.SiglipTextModel;
      const prepared = Promise.resolve().then(() => helper.from_pretrained(directory, options));
      const weights = Promise.resolve().then(() => model.from_pretrained(directory, { ...options, dtype: 'uint8' }));
      try {
        // Enter cleanup on cancellation even when only one half has settled.
        const [processor, network] = await Promise.race([Promise.all([prepared, weights]), cancelled]);
        signal.throwIfAborted();
        if (channel === 'vision') {
          this.processor = processor;
          this.visionModel = network;
        } else {
          this.tokenizer = processor;
          this.textModel = network;
        }
        this.cachedDiskInfo = null;
      } catch (error) {
        // Either half can finish after its companion has failed. Release
        // late native sessions without awaiting a stuck companion.
        for (const part of [prepared, weights]) void part.then(value => value?.dispose?.()).catch(() => debugFallback('clipEngine.releaseWeights'));
        throw error;
      }
    })();
    try {
      await Promise.race([load, cancelled]);
      onProgress?.(null, null);
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
      this.loading.delete(controller);
    }
  }

  private async infer(inputs: unknown, model: (x: unknown) => Promise<Record<string, TensorLike>>) {
    let output: Record<string, TensorLike> | undefined;
    try {
      output = await model(inputs);
      return this.extractNormalizedVector(output);
    } finally {
      const tensors = new Set([...Object.values(inputs ?? {}), ...Object.values(output ?? {})]);
      for (const tensor of tensors) {
        try { (tensor as {dispose?: () => void} | null)?.dispose?.(); } catch { /* release the remaining tensors */ debugFallback('clipEngine.releaseTensor'); }
      }
    }
  }

  private extractNormalizedVector(output: Record<string, TensorLike>): Float32Array {
    const tensor = output.pooler_output ?? output.image_embeds ?? output.text_embeds;
    if (!tensor?.data?.length) throw new Error('SigLIP2 模型未返回有效的特征向量');
    return l2Normalize(tensor.data);
  }

  async embedImage(imagePath: string, onProgress?: DownloadProgressCallback, signal?: AbortSignal): Promise<Float32Array> {
    return this.runExclusive('vision', async () => {
      await this.ensureChannelLoaded('vision', onProgress, false, signal);
      signal?.throwIfAborted();
      const { data, info } = await sharp(imagePath)
        .rotate()
        .resize(224, 224, { fit: 'cover' })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      signal?.throwIfAborted();
      const RawImage = this.RawImageCtor!;
      const rawImg = new RawImage(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height, 3);
      return this.infer(await this.processor!(rawImg), this.visionModel!);
    }, signal);
  }

  async embedText(
    query: string,
    onProgress?: DownloadProgressCallback,
    options?: { allowLoad?: boolean },
  ): Promise<Float32Array> {
    return this.runExclusive('text', async () => {
      if (options?.allowLoad === false && !this.isLoaded('text') && !this.getCacheInfo().textCached) {
        throw new Error('请管理员先加载语义搜索模型');
      }
      await this.ensureChannelLoaded('text', onProgress, options?.allowLoad === false);
      // The pinned tokenizer specifies max_length 64 but uses an unbounded
      // sentinel for model_max_length, the transformers.js padding default.
      const inputs = await this.tokenizer!([query.trim()], { padding: 'max_length', max_length: 64, truncation: true });
      return this.infer(inputs, this.textModel!);
    });
  }

  async dispose(): Promise<void> {
    await this.runExclusiveAll(() => this.disposeModels());
  }
}
