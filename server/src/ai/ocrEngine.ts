import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from '../config.js';

const require = createRequire(import.meta.url);

export class OcrInitializationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'OCR 语言包加载失败', { cause });
    this.name = 'OcrInitializationError';
  }
}

export interface OcrEngine {
  isLoaded(): boolean;
  extractText(imagePath: string): Promise<string>;
  dispose(): Promise<void>;
}

interface TesseractWorkerLike {
  recognize(image: Buffer | string): Promise<{ data?: { text?: string } }>;
  terminate(): Promise<unknown>;
}

/**
 * Collapses spurious single spaces inserted between adjacent CJK characters by Tesseract
 * while keeping spaces inside Latin/numeric phrases intact.
 */
export function normalizeOcrText(raw: string): string {
  if (!raw) return '';
  const joined = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(
          /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])[ \t]+(?=[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])/g,
          '$1',
        )
        .replace(/[ \t]{2,}/g, ' ')
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();

  // Discard pure 1-char punctuation noise from photo backgrounds
  return joined.replace(/[\s\p{P}\p{S}]/gu, '').length < 2 ? '' : joined;
}

export class TesseractOcrEngine implements OcrEngine {
  private readonly tessDir: string;
  private worker: TesseractWorkerLike | null = null;
  private loadingPromise: Promise<TesseractWorkerLike> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(cfg: AppConfig) {
    this.tessDir = path.join(cfg.aiModelsDir, 'tessdata');
  }

  isLoaded(): boolean {
    return this.worker !== null;
  }

  private ensureTessdata(): string {
    fs.mkdirSync(this.tessDir, { recursive: true });
    for (const item of [
      { pkg: '@tesseract.js-data/chi_sim', file: 'chi_sim.traineddata.gz' },
      { pkg: '@tesseract.js-data/eng', file: 'eng.traineddata.gz' },
    ]) {
      const dest = path.join(this.tessDir, item.file);
      if (fs.existsSync(dest)) continue;
      const pkgMod = require(item.pkg) as { langPath?: string };
      const src = path.join(pkgMod?.langPath ?? path.dirname(require.resolve(item.pkg)), item.file);
      if (!fs.existsSync(src)) throw new Error(`未找到离线 OCR 语言包文件: ${src}`);
      const tmpDest = `${dest}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.copyFileSync(src, tmpDest);
        fs.renameSync(tmpDest, dest);
      } catch (err) {
        try { fs.unlinkSync(tmpDest); } catch { debugFallback('ocrEngine.discardLanguageData'); }
        throw err;
      }
    }
    return this.tessDir;
  }

  private async getWorker(): Promise<TesseractWorkerLike> {
    if (this.worker) return this.worker;
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = (async () => {
      const langPath = this.ensureTessdata();
      const mod = (await import('tesseract.js')) as unknown as {
        createWorker: (langs: string[], oem?: number, opts?: Record<string, unknown>) => Promise<TesseractWorkerLike>;
        default?: { createWorker: (langs: string[], oem?: number, opts?: Record<string, unknown>) => Promise<TesseractWorkerLike> };
      };
      const createWorker = mod.createWorker ?? mod.default!.createWorker;
      const worker = await createWorker(['chi_sim', 'eng'], 1, { langPath, gzip: true, cacheMethod: 'none' });
      this.worker = worker;
      return worker;
    })();
    try {
      return await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  async extractText(imagePath: string): Promise<string> {
    const task = this.queue.then(async () => {
      const worker = await this.getWorker().catch(cause => { throw new OcrInitializationError(cause); });
      const pngBuffer = await sharp(imagePath)
        .rotate()
        .resize(2000, 4096, { fit: 'inside', withoutEnlargement: true })
        .grayscale()
        .sharpen()
        .png({ compressionLevel: 1 })
        .toBuffer();

      let timer: NodeJS.Timeout | undefined;
      try {
        const res = await Promise.race([
          worker.recognize(pngBuffer),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('OCR 识别超时')), 45_000);
            timer.unref();
          }),
        ]);
        return normalizeOcrText(res?.data?.text ?? '');
      } catch (err) {
        // Reset worker on timeout or WASM failure so subsequent photos recover cleanly
        if (this.worker === worker) {
          this.worker = null;
          await Promise.race([
            worker.terminate().catch(() => debugFallback('ocrEngine.resetWorker')),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 2000);
              t.unref();
            }),
          ]);
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  async dispose(): Promise<void> {
    // Accept new work only after this worker has terminated. getWorker()
    // itself runs on the same queue, so there is exactly one owner here.
    const task = this.queue.then(async () => {
      const worker = this.worker;
      this.worker = null;
      if (worker) await worker.terminate().catch(() => debugFallback('ocrEngine.terminateWorker'));
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}
