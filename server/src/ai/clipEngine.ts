import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from '../config.js';
import { l2Normalize } from './vectorMath.js';

export type DownloadProgressCallback = (pct: number | null, message: string | null) => void;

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
  prefetch?(onProgress?: DownloadProgressCallback): Promise<void>;
  clearCache?(): Promise<void>;
  embedImage(imagePath: string, onProgress?: DownloadProgressCallback): Promise<Float32Array>;
  embedText(query: string, onProgress?: DownloadProgressCallback, options?: { allowLoad?: boolean }): Promise<Float32Array>;
  dispose(): Promise<void>;
}

export const DEFAULT_CLIP_MODEL_ID = 'onnx-community/siglip2-base-patch16-224-ONNX';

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

  private visionLoadPromise: Promise<void> | null = null;
  private textLoadPromise: Promise<void> | null = null;
  private visionChain: Promise<unknown> = Promise.resolve();
  private textChain: Promise<unknown> = Promise.resolve();
  private cachedDiskInfo: { stamp: string; info: ClipModelDiskInfo } | null = null;

  constructor(cfg: AppConfig, modelId = DEFAULT_CLIP_MODEL_ID) {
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
    const stamp = this.getModelDirStamp(modelDir);
    if (this.cachedDiskInfo?.stamp === stamp) {
      const base = this.cachedDiskInfo.info;
      const visionCached = base.visionCached || this.visionModel !== null;
      const textCached = base.textCached || this.textModel !== null;
      return { ...base, visionCached, textCached, cached: visionCached && textCached };
    }

    let sizeBytes = 0;
    let visionCached = this.visionModel !== null;
    let textCached = this.textModel !== null;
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
            const lower = ent.name.toLowerCase();
            if (lower.endsWith('.onnx') && st.size > 1024) {
              if (lower.includes('vision')) visionCached = true;
              if (lower.includes('text')) textCached = true;
            }
          } catch { /* ignore transient file races */ }
        }
      }
    };
    walk(modelDir);

    const info: ClipModelDiskInfo = { cacheDir: modelDir, visionCached, textCached, cached: visionCached && textCached, sizeBytes };
    this.cachedDiskInfo = { stamp, info };
    return info;
  }

  async prefetch(onProgress?: DownloadProgressCallback): Promise<void> {
    await this.runExclusiveAll(async () => {
      await this.ensureChannelLoaded('vision', (pct, msg) => {
        if (pct === null) return;
        onProgress?.(Math.min(50, Math.round(pct * 0.5)), msg ? `[1/2 视觉权重] ${msg}` : '正在下载视觉权重...');
      });
      await this.ensureChannelLoaded('text', (pct, msg) => {
        if (pct === null) return;
        onProgress?.(Math.min(100, 50 + Math.round(pct * 0.5)), msg ? `[2/2 文本权重] ${msg}` : '正在下载文本权重...');
      });
      this.cachedDiskInfo = null;
      onProgress?.(null, null);
    });
  }

  private runExclusive<T>(channel: 'vision' | 'text', fn: () => Promise<T>): Promise<T> {
    const prev = channel === 'vision' ? this.visionChain : this.textChain;
    const next = prev.then(fn, fn);
    const settled = next.then(() => undefined, () => undefined);
    if (channel === 'vision') this.visionChain = settled;
    else this.textChain = settled;
    return next;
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

  private async getTransformersModule(onProgress?: DownloadProgressCallback) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hf = (await import('@huggingface/transformers')) as any;
    if (hf.env) {
      hf.env.cacheDir = this.cacheDir;
      hf.env.remoteHost = this.hfMirror === 'mirror' ? 'https://hf-mirror.com/' : 'https://huggingface.co/';
      hf.env.allowLocalModels = true;
    }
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

  private async ensureChannelLoaded(channel: 'vision' | 'text', onProgress?: DownloadProgressCallback): Promise<void> {
    if (channel === 'vision') {
      if (this.processor && this.visionModel && this.RawImageCtor) return;
      if (this.visionLoadPromise) return this.visionLoadPromise;
      this.visionLoadPromise = (async () => {
        const { hf, progressCallback } = await this.getTransformersModule(onProgress);
        const [processor, visionModel] = await Promise.all([
          hf.AutoProcessor.from_pretrained(this.modelId, { progress_callback: progressCallback }),
          hf.SiglipVisionModel.from_pretrained(this.modelId, { dtype: 'uint8', progress_callback: progressCallback }),
        ]);
        this.processor = processor;
        this.visionModel = visionModel;
        this.cachedDiskInfo = null;
        onProgress?.(null, null);
      })();
      try {
        await this.visionLoadPromise;
      } finally {
        this.visionLoadPromise = null;
      }
      return;
    }

    if (this.tokenizer && this.textModel) return;
    if (this.textLoadPromise) return this.textLoadPromise;
    this.textLoadPromise = (async () => {
      const { hf, progressCallback } = await this.getTransformersModule(onProgress);
      const [tokenizer, textModel] = await Promise.all([
        hf.AutoTokenizer.from_pretrained(this.modelId, { progress_callback: progressCallback }),
        hf.SiglipTextModel.from_pretrained(this.modelId, { dtype: 'uint8', progress_callback: progressCallback }),
      ]);
      this.tokenizer = tokenizer;
      this.textModel = textModel;
      this.cachedDiskInfo = null;
      onProgress?.(null, null);
    })();
    try {
      await this.textLoadPromise;
    } finally {
      this.textLoadPromise = null;
    }
  }

  private extractNormalizedVector(output: Record<string, TensorLike>): Float32Array {
    const tensor = output.pooler_output ?? output.image_embeds ?? output.text_embeds;
    if (!tensor?.data?.length) throw new Error('SigLIP2 模型未返回有效的特征向量');
    return l2Normalize(tensor.data);
  }

  async embedImage(imagePath: string, onProgress?: DownloadProgressCallback): Promise<Float32Array> {
    return this.runExclusive('vision', async () => {
      await this.ensureChannelLoaded('vision', onProgress);
      const { data, info } = await sharp(imagePath)
        .rotate()
        .resize(224, 224, { fit: 'cover' })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const RawImage = this.RawImageCtor!;
      const rawImg = new RawImage(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height, 3);
      return this.extractNormalizedVector(await this.visionModel!(await this.processor!(rawImg)));
    });
  }

  async embedText(
    query: string,
    onProgress?: DownloadProgressCallback,
    options?: { allowLoad?: boolean },
  ): Promise<Float32Array> {
    return this.runExclusive('text', async () => {
      if (options?.allowLoad === false && (!this.tokenizer || !this.textModel)) {
        throw new Error('请管理员先加载语义搜索模型');
      }
      await this.ensureChannelLoaded('text', onProgress);
      const inputs = await this.tokenizer!([query.trim()], { padding: 'max_length', truncation: true });
      return this.extractNormalizedVector(await this.textModel!(inputs));
    });
  }

  async dispose(): Promise<void> {
    await this.runExclusiveAll(() => this.disposeModels());
  }
}
