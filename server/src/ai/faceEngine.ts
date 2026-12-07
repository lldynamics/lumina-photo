import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { toNumber, withTransaction } from '../db/connection.js';
import { repairPeopleCovers, syncMediaFtsBatch } from '../db/queries.js';
import { bufferToFloat32, dotProduct, float32ToBuffer, l2Normalize, l2NormalizeInto } from './vectorMath.js';

const require = createRequire(import.meta.url);

export interface DetectedFace {
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  confidence: number;
  embedding: Float32Array;
}

export interface FaceDetectionEngine {
  isLoaded(): boolean;
  detectFaces(imagePath: string): Promise<DetectedFace[]>;
  dispose(): Promise<void>;
}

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

export class HumanWasmFaceEngine implements FaceDetectionEngine {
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

  async dispose(): Promise<void> {
    return this.enqueue(async () => {
      const human = this.human as { tf?: { disposeVariables?: () => void }; models?: { reset?: () => void } } | null;
      this.human = null;
      try {
        human?.models?.reset?.();
        human?.tf?.disposeVariables?.();
      } catch { /* ignore TFJS disposal errors */ }
    });
  }
}

const faceThumbInFlight = new Map<string, Promise<void>>();

export async function generateFaceThumb(
  imagePath: string,
  box: { boxX: number; boxY: number; boxW: number; boxH: number },
  outPath: string,
): Promise<void> {
  const existing = faceThumbInFlight.get(outPath);
  if (existing) return existing;

  const job = (async () => {
    const meta = await sharp(imagePath).metadata();
    let imgW = Math.max(1, meta.width ?? 1);
    let imgH = Math.max(1, meta.height ?? 1);
    if ((meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8) [imgW, imgH] = [imgH, imgW];

    const cx = (box.boxX + box.boxW / 2) * imgW;
    const cy = (box.boxY + box.boxH / 2) * imgH;
    const desired = Math.max(16, Math.max(box.boxW * imgW, box.boxH * imgH) * 1.45);
    const cropSize = Math.max(1, Math.min(Math.ceil(desired), imgW, imgH));
    const left = Math.max(0, Math.min(imgW - cropSize, Math.floor(cx - cropSize / 2)));
    const top = Math.max(0, Math.min(imgH - cropSize, Math.floor(cy - cropSize / 2)));

    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    const tmpOut = `${outPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await sharp(imagePath)
        .rotate()
        .extract({ left, top, width: Math.max(1, Math.min(imgW - left, cropSize)), height: Math.max(1, Math.min(imgH - top, cropSize)) })
        .resize(160, 160, { fit: 'cover' })
        .webp({ quality: 82 })
        .toFile(tmpOut);
      await fs.promises.rename(tmpOut, outPath);
    } catch (err) {
      await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
      throw err;
    }
  })().finally(() => {
    faceThumbInFlight.delete(outPath);
  });

  faceThumbInFlight.set(outPath, job);
  return job;
}

export interface PersonCentroid {
  personId: number;
  name: string | null;
  sumVec: Float32Array;
  count: number;
  centroid: Float32Array;
}

export interface FaceCentroidCache {
  loaded: boolean;
  centroids: Map<number, PersonCentroid>;
}

export function createFaceCentroidCache(): FaceCentroidCache {
  return { loaded: false, centroids: new Map() };
}

export function clusterFaces(
  db: DatabaseSync,
  opts: { threshold?: number; reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache } = {},
): { assignedFaces: number; newPeople: number } {
  const threshold = Math.max(0.3, Math.min(0.95, opts.threshold ?? 0.62));
  let assignedFaces = 0;
  let newPeople = 0;
  const ftsTouchMediaIds = new Set<number>();

  // Phase 1: Read candidates and cluster purely in memory before holding any SQLite write lock.
  const unassignedWhere = opts.reclusterUnnamed
    ? "AND (mf.person_id IS NULL OR mf.person_id IN (SELECT id FROM people WHERE name IS NULL OR TRIM(name) = ''))"
    : 'AND mf.person_id IS NULL';
  const unassigned = db
    .prepare(
      `SELECT mf.id, mf.media_id, mf.embedding FROM media_faces mf
       JOIN media m ON m.id = mf.media_id
       WHERE m.deleted_at IS NULL ${unassignedWhere}
       ORDER BY mf.confidence DESC, mf.id ASC`,
    )
    .all() as Array<{ id: number | bigint; media_id: number | bigint; embedding: Uint8Array }>;

  if (unassigned.length === 0 && !opts.reclusterUnnamed) return { assignedFaces: 0, newPeople: 0 };

  const workingCentroids = new Map<number, PersonCentroid>();
  if (!opts.reclusterUnnamed && opts.centroidCache?.loaded) {
    for (const [pid, c] of opts.centroidCache.centroids.entries()) {
      workingCentroids.set(pid, {
        personId: pid,
        name: c.name,
        sumVec: new Float32Array(c.sumVec),
        count: c.count,
        centroid: new Float32Array(c.centroid),
      });
    }
  } else {
    const peopleWhere = opts.reclusterUnnamed ? "WHERE p.name IS NOT NULL AND TRIM(p.name) != ''" : '';
    const existingRows = db
      .prepare(
        `SELECT p.id AS person_id, p.name AS person_name, mf.embedding
         FROM people p LEFT JOIN media_faces mf ON mf.person_id = p.id ${peopleWhere} ORDER BY p.id ASC`,
      )
      .all() as Array<{ person_id: number | bigint; person_name: string | null; embedding: Uint8Array | null }>;

    for (const row of existingRows) {
      if (!row.embedding) continue;
      const vec = bufferToFloat32(row.embedding);
      if (vec.length === 0) continue;
      const pid = toNumber(row.person_id);
      let c = workingCentroids.get(pid);
      if (!c) {
        c = {
          personId: pid,
          name: row.person_name === null ? null : String(row.person_name),
          sumVec: new Float32Array(vec.length),
          count: 0,
          centroid: new Float32Array(vec.length),
        };
        workingCentroids.set(pid, c);
      }
      if (vec.length === c.sumVec.length) {
        for (let i = 0; i < vec.length; i++) c.sumVec[i] += vec[i];
        c.count++;
      }
    }
    for (const c of workingCentroids.values()) c.centroid = l2Normalize(c.sumVec);
  }

  let nextTempId = -1;
  const newPeopleDefs: Array<{ tempId: number; coverFaceId: number }> = [];
  const faceAssignments: Array<{ faceId: number; mediaId: number; targetId: number; named: boolean }> = [];

  for (const row of unassigned) {
    const faceId = toNumber(row.id);
    const mediaId = toNumber(row.media_id);
    const vec = l2Normalize(bufferToFloat32(row.embedding));
    if (vec.length === 0) continue;

    let best: PersonCentroid | null = null;
    let bestScore = threshold;
    for (const c of workingCentroids.values()) {
      if (c.centroid.length !== vec.length) continue;
      const sim = dotProduct(vec, c.centroid);
      if (sim >= bestScore) {
        bestScore = sim;
        best = c;
      }
    }

    if (best) {
      for (let i = 0; i < vec.length; i++) best.sumVec[i] += vec[i];
      best.count++;
      l2NormalizeInto(best.sumVec, best.centroid);
      faceAssignments.push({ faceId, mediaId, targetId: best.personId, named: Boolean(best.name?.trim()) });
    } else {
      const tempId = nextTempId--;
      workingCentroids.set(tempId, {
        personId: tempId,
        name: null,
        sumVec: new Float32Array(vec),
        count: 1,
        centroid: new Float32Array(vec),
      });
      newPeopleDefs.push({ tempId, coverFaceId: faceId });
      faceAssignments.push({ faceId, mediaId, targetId: tempId, named: false });
    }
  }

  // Phase 2: Persist assignments inside a tight write transaction.
  const tempToRealId = new Map<number, number>();
  withTransaction(db, () => {
    const nowIso = new Date().toISOString();
    const touchedPersonIds = new Set<number>();

    if (opts.reclusterUnnamed) {
      // Subqueries avoid >32,766 SQLite bind parameter limits on large unnamed catalogs
      db.exec(`
        UPDATE media_faces SET person_id = NULL WHERE person_id IN (SELECT id FROM people WHERE name IS NULL OR TRIM(name) = '');
        DELETE FROM people WHERE name IS NULL OR TRIM(name) = '';
      `);
    }

    const updFace = db.prepare('UPDATE media_faces SET person_id = ? WHERE id = ?');
    const insPerson = db.prepare('INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (NULL, ?, 0, ?, ?)');

    for (const def of newPeopleDefs) {
      tempToRealId.set(def.tempId, toNumber(insPerson.run(def.coverFaceId, nowIso, nowIso).lastInsertRowid));
      newPeople++;
    }

    for (const assign of faceAssignments) {
      const realPid = assign.targetId < 0 ? tempToRealId.get(assign.targetId) : assign.targetId;
      if (realPid === undefined) continue;
      if (toNumber(updFace.run(realPid, assign.faceId).changes) > 0) {
        assignedFaces++;
        if (assign.targetId > 0) touchedPersonIds.add(realPid);
        if (assign.named) ftsTouchMediaIds.add(assign.mediaId);
      }
    }

    if (opts.reclusterUnnamed) {
      db.exec(
        "DELETE FROM people WHERE (name IS NULL OR TRIM(name) = '') AND NOT EXISTS (SELECT 1 FROM media_faces mf WHERE mf.person_id = people.id);",
      );
      repairPeopleCovers(db, { nowIso });
    } else if (touchedPersonIds.size > 0) {
      repairPeopleCovers(db, { nowIso, personIds: touchedPersonIds });
    }
  });

  if (opts.centroidCache) {
    opts.centroidCache.centroids.clear();
    for (const [key, centroid] of workingCentroids.entries()) {
      const realPid = key < 0 ? tempToRealId.get(key) : key;
      if (realPid === undefined || realPid <= 0) continue;
      centroid.personId = realPid;
      opts.centroidCache.centroids.set(realPid, centroid);
    }
    opts.centroidCache.loaded = true;
  }

  if (ftsTouchMediaIds.size > 0) syncMediaFtsBatch(db, Array.from(ftsTouchMediaIds));
  return { assignedFaces, newPeople };
}

export function serializeFaceEmbedding(vec: Float32Array): Buffer {
  return float32ToBuffer(l2Normalize(vec));
}
