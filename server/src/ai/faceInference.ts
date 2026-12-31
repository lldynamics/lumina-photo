import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { parentPort } from 'node:worker_threads';
import type { DetectedFace } from './faceEngine.js';
import { l2Normalize } from './vectorMath.js';

const require = createRequire(import.meta.url);

interface HumanInstanceLike {
  tf: {
    tensor3d: (values: Uint8Array, shape: [number, number, number], dtype: string) => { dispose: () => void };
    setBackend: (name: string) => Promise<boolean>;
    ready: () => Promise<void>;
    io: {
      registerLoadRouter: (router: (url: string) => { load: () => Promise<unknown> } | null) => void;
      getModelArtifactsForJSON: (
        modelJSON: unknown,
        loadWeights: (weightsManifest: unknown) => Promise<[unknown[], ArrayBuffer]>,
      ) => Promise<unknown>;
    };
  };
  load: () => Promise<void>;
  detect: (input: unknown) => Promise<{
    face?: Array<{
      box?: [number, number, number, number];
      score?: number;
      boxScore?: number;
      embedding?: number[] | Float32Array;
      descriptor?: number[] | Float32Array;
    }>;
  }>;
}

let fileRouterRegistered = false;

function registerLocalFileLoadRouter(tf: HumanInstanceLike['tf']): void {
  if (fileRouterRegistered) return;
  fileRouterRegistered = true;
  tf.io.registerLoadRouter((url: string) => {
    if (typeof url !== 'string' || !url.startsWith('file://')) return null;
    return {
      async load() {
        const jsonPath = fileURLToPath(url);
        const modelJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        const modelDir = path.dirname(jsonPath);
        return tf.io.getModelArtifactsForJSON(modelJson, async (weightsManifest: unknown) => {
          const manifestList = weightsManifest as Array<{ weights: unknown[]; paths: string[] }>;
          const specs: unknown[] = [];
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          for (const group of manifestList) {
            specs.push(...group.weights);
            for (const relPath of group.paths) {
              const binBuf = fs.readFileSync(path.join(modelDir, relPath));
              chunks.push(binBuf);
              totalBytes += binBuf.byteLength;
            }
          }
          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const c of chunks) {
            combined.set(c, offset);
            offset += c.byteLength;
          }
          return [specs, combined.buffer];
        });
      },
    };
  });
}

function findPackageRootUpwards(pkgRelPath: string): string {
  let cur = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(cur, 'node_modules', pkgRelPath);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(`无法定位依赖包目录: ${pkgRelPath}`);
}

class FaceRuntime {
  private human: HumanInstanceLike | null = null;
  private loadingPromise: Promise<HumanInstanceLike> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  isLoaded(): boolean {
    return this.human !== null;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async ensureLoaded(): Promise<HumanInstanceLike> {
    if (this.human) return this.human;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      const tfWasmDist = path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm')) + path.sep;
      const tfWasm = require('@tensorflow/tfjs-backend-wasm') as {
        setWasmPaths: (p: string, usePlatformFetch?: boolean) => void;
      };
      tfWasm.setWasmPaths(tfWasmDist, false);

      const humanPkgDir = findPackageRootUpwards('@vladmandic/human');
      const humanMod = require(path.join(humanPkgDir, 'dist', 'human.node-wasm.js')) as {
        Human?: new (cfg: unknown) => HumanInstanceLike;
        default?: new (cfg: unknown) => HumanInstanceLike;
      };
      const HumanCtor = humanMod.Human ?? humanMod.default ?? (humanMod as unknown as new (cfg: unknown) => HumanInstanceLike);

      const human = new HumanCtor({
        backend: 'wasm',
        wasmPath: tfWasmDist,
        wasmPlatformFetch: false,
        modelBasePath: pathToFileURL(path.join(humanPkgDir, 'models') + path.sep).href,
        cacheModels: false,
        debug: false,
        async: true,
        filter: { enabled: false },
        face: {
          enabled: true,
          detector: { enabled: true, rotation: false, maxDetected: 20, minConfidence: 0.55 },
          mesh: { enabled: true },
          iris: { enabled: false },
          description: { enabled: true, minConfidence: 0.5 },
          emotion: { enabled: false },
          antispoof: { enabled: false },
          liveness: { enabled: false },
        },
        body: { enabled: false },
        hand: { enabled: false },
        gesture: { enabled: false },
        object: { enabled: false },
        segmentation: { enabled: false },
      });

      registerLocalFileLoadRouter(human.tf);
      await human.load();
      await human.tf.setBackend('wasm');
      await human.tf.ready();
      this.human = human;
      return human;
    })();

    try {
      return await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  async detectFaces(imagePath: string): Promise<DetectedFace[]> {
    return this.enqueue(async () => {
      const human = await this.ensureLoaded();
      const { data, info } = await sharp(imagePath)
        .rotate()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      if (info.width <= 0 || info.height <= 0) return [];
      const tensor = human.tf.tensor3d(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        [info.height, info.width, 3],
        'int32',
      );
      try {
        const res = await human.detect(tensor);
        const out: DetectedFace[] = [];
        for (const f of res?.face ?? []) {
          const vec = f.embedding ?? f.descriptor;
          if (!vec || vec.length < 32) continue;
          const [bx, by, bw, bh] = f.box ?? [0, 0, 0, 0];
          const boxX = Math.max(0, Math.min(1, bx / info.width));
          const boxY = Math.max(0, Math.min(1, by / info.height));
          out.push({
            boxX,
            boxY,
            boxW: Math.max(0.02, Math.min(1 - boxX, bw / info.width)),
            boxH: Math.max(0.02, Math.min(1 - boxY, bh / info.height)),
            confidence: Number(f.score ?? f.boxScore ?? 0),
            embedding: l2Normalize(vec),
          });
        }
        return out;
      } finally {
        tensor.dispose();
      }
    });
  }
}

const runtime = new FaceRuntime();
parentPort!.on('message', async (file: string) => {
  try {
    parentPort!.postMessage({ faces: await runtime.detectFaces(file) });
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof Error ? error.message : '人脸识别失败', loaded: runtime.isLoaded() });
  }
});
