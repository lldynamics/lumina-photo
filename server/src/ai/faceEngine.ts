import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { toNumber, withTransaction } from '../db/connection.js';
import { catalogRevision } from '../db/catalogRevisions.js';
import { buildScopedMediaFilter, repairPeopleCovers, syncMediaFtsBatch } from '../db/queries.js';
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
  revision?: string;
  centroids: Map<number, PersonCentroid>;
}

export function createFaceCentroidCache(): FaceCentroidCache {
  return { loaded: false, centroids: new Map() };
}

const faceRevision = (db: DatabaseSync) => catalogRevision(db, ['privacy', 'people', 'media']);
class FaceInputsChanged extends Error {
  readonly statusCode = 409;
  constructor() { super('人物或图库已变化，请稍后重试'); }
}

// A manual hide is a user decision, just like naming a person. Use the
// same set of replaceable groups for planning and committing both passes.
const replaceablePerson = "is_hidden = 0 AND COALESCE(TRIM(name), '') = ''";
const unassignedFaces = (recluster?: boolean) => recluster
  ? `AND (mf.person_id IS NULL OR mf.person_id IN (SELECT id FROM people WHERE ${replaceablePerson}))`
  : 'AND mf.person_id IS NULL';

function loadWorkingCentroids(
  db: DatabaseSync,
  opts: { reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache },
): Map<number, PersonCentroid> {
  const workingCentroids = new Map<number, PersonCentroid>();
  if (!opts.reclusterUnnamed && opts.centroidCache?.loaded && opts.centroidCache.revision === faceRevision(db)) {
    for (const [pid, c] of opts.centroidCache.centroids.entries()) {
      workingCentroids.set(pid, {
        personId: pid,
        name: c.name,
        sumVec: new Float32Array(c.sumVec),
        count: c.count,
        centroid: new Float32Array(c.centroid),
      });
    }
    return workingCentroids;
  }

  const peopleWhere = opts.reclusterUnnamed
    ? "AND (p.is_hidden = 1 OR COALESCE(TRIM(p.name), '') != '')"
    : '';
  const scope = buildScopedMediaFilter(db, 'm');
  const existingRows = db
    .prepare(
      `SELECT p.id AS person_id, p.name AS person_name, mf.embedding
       FROM people p
       JOIN media_faces mf ON mf.person_id = p.id
       JOIN media m ON m.id = mf.media_id
       WHERE m.deleted_at IS NULL ${scope.andSql} ${peopleWhere}
       ORDER BY p.id ASC`,
    )
    .iterate(...scope.params) as Iterable<{ person_id: number | bigint; person_name: string | null; embedding: Uint8Array | null }>;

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
  return workingCentroids;
}

class PackedCentroidStore {
  readonly list: PersonCentroid[] = [];
  private flat = new Float32Array(0);
  private capacity = 0;
  private dim = 0;

  constructor(initial: Map<number, PersonCentroid>) {
    for (const c of initial.values()) this.add(c);
  }

  add(c: PersonCentroid): number {
    const idx = this.list.length;
    this.list.push(c);
    if (c.centroid.length === 0) return idx;
    if (this.dim === 0) this.dim = c.centroid.length;
    if (c.centroid.length !== this.dim) return idx;
    if (idx >= this.capacity) {
      const nextCap = Math.max(64, idx + 1, this.capacity * 2);
      const nextFlat = new Float32Array(nextCap * this.dim);
      if (this.flat.length > 0) nextFlat.set(this.flat);
      this.flat = nextFlat;
      this.capacity = nextCap;
    }
    this.flat.set(c.centroid, idx * this.dim);
    return idx;
  }

  findBest(vec: Float32Array, threshold: number): { index: number; centroid: PersonCentroid } | null {
    const dim = vec.length;
    const n = this.list.length;
    if (n === 0 || dim === 0) return null;
    let bestIdx = -1;
    let bestScore = threshold;
    if (dim === this.dim) {
      const flat = this.flat;
      for (let idx = 0; idx < n; idx++) {
        const c = this.list[idx];
        if (c.centroid.length !== dim) continue;
        const base = idx * dim;
        let sim = 0;
        for (let i = 0; i < dim; i++) sim += vec[i] * flat[base + i];
        if (sim >= bestScore) {
          bestScore = sim;
          bestIdx = idx;
        }
      }
    } else {
      for (let idx = 0; idx < n; idx++) {
        const c = this.list[idx];
        if (c.centroid.length !== dim) continue;
        const sim = dotProduct(vec, c.centroid);
        if (sim >= bestScore) {
          bestScore = sim;
          bestIdx = idx;
        }
      }
    }
    return bestIdx >= 0 ? { index: bestIdx, centroid: this.list[bestIdx] } : null;
  }

  update(index: number, vec: Float32Array): void {
    const c = this.list[index];
    for (let i = 0; i < vec.length; i++) c.sumVec[i] += vec[i];
    c.count++;
    l2NormalizeInto(c.sumVec, c.centroid);
    if (this.dim > 0 && c.centroid.length === this.dim) {
      this.flat.set(c.centroid, index * this.dim);
    }
  }
}

function persistClusterAssignments(
  db: DatabaseSync,
  opts: { reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache },
  revision: string,
  workingCentroids: Map<number, PersonCentroid>,
  newPeopleDefs: Array<{ tempId: number; coverFaceId: number }>,
  faceAssignments: Array<{ faceId: number; mediaId: number; targetId: number; named: boolean }>,
): { assignedFaces: number; newPeople: number } {
  let assignedFaces = 0;
  let newPeople = 0;
  const ftsTouchMediaIds = new Set<number>();
  const tempToRealId = new Map<number, number>();

  const nextRevision = withTransaction(db, () => {
    // A user may have named, merged, moved, or locked a face while the
    // asynchronous pass yielded. Never commit or cache that stale pass.
    if (faceRevision(db) !== revision) throw new FaceInputsChanged();
    const scope = buildScopedMediaFilter(db, 'm');
    const nowIso = new Date().toISOString();
    const touchedPersonIds = new Set<number>();

    if (opts.reclusterUnnamed) {
      // Preserve assignments on hidden and trashed photos for a future restore.
      db.prepare(`
        UPDATE media_faces
        SET person_id = NULL
        WHERE media_id IN (SELECT m.id FROM media m WHERE m.deleted_at IS NULL ${scope.andSql})
          AND person_id IN (SELECT id FROM people WHERE ${replaceablePerson})`).run(...scope.params);
      db.exec(`DELETE FROM people
        WHERE ${replaceablePerson}
          AND NOT EXISTS (SELECT 1 FROM media_faces mf WHERE mf.person_id = people.id);
      `);
    }

    const updFace = db.prepare(`UPDATE media_faces SET person_id = ? WHERE id = ? AND person_id IS NULL
      AND EXISTS (SELECT 1 FROM media m WHERE m.id=media_faces.media_id AND m.deleted_at IS NULL ${scope.andSql})`);
    const insPerson = db.prepare('INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (NULL, ?, 0, ?, ?)');

    for (const def of newPeopleDefs) {
      tempToRealId.set(def.tempId, toNumber(insPerson.run(def.coverFaceId, nowIso, nowIso).lastInsertRowid));
      newPeople++;
    }

    for (const assign of faceAssignments) {
      const realPid = assign.targetId < 0 ? tempToRealId.get(assign.targetId) : assign.targetId;
      if (realPid === undefined) continue;
      if (toNumber(updFace.run(realPid, assign.faceId, ...scope.params).changes) === 0) throw new FaceInputsChanged();
      assignedFaces++;
      if (assign.targetId > 0) touchedPersonIds.add(realPid);
      if (assign.named) ftsTouchMediaIds.add(assign.mediaId);
    }

    if (opts.reclusterUnnamed) {
      db.exec(
        `DELETE FROM people WHERE ${replaceablePerson} AND NOT EXISTS (SELECT 1 FROM media_faces mf WHERE mf.person_id = people.id);`,
      );
      repairPeopleCovers(db, { nowIso });
    } else if (touchedPersonIds.size > 0) {
      repairPeopleCovers(db, { nowIso, personIds: touchedPersonIds });
    }
    if (ftsTouchMediaIds.size) syncMediaFtsBatch(db, [...ftsTouchMediaIds]);
    return faceRevision(db);
  });

  if (opts.centroidCache) {
    opts.centroidCache.centroids.clear();
    for (const [key, centroid] of workingCentroids.entries()) {
      const realPid = key < 0 ? tempToRealId.get(key) : key;
      if (realPid === undefined || realPid <= 0) continue;
      centroid.personId = realPid;
      opts.centroidCache.centroids.set(realPid, centroid);
    }
    opts.centroidCache.revision = nextRevision;
    opts.centroidCache.loaded = true;
  }

  return { assignedFaces, newPeople };
}

export function clusterFaces(
  db: DatabaseSync,
  opts: { threshold?: number; reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache } = {},
): { assignedFaces: number; newPeople: number } {
  const revision = faceRevision(db);
  const scope = buildScopedMediaFilter(db, 'm');
  const threshold = Math.max(0.3, Math.min(0.95, opts.threshold ?? 0.62));
  const unassignedWhere = unassignedFaces(opts.reclusterUnnamed);
  const unassigned = db
    .prepare(
      `SELECT mf.id, mf.media_id, mf.embedding FROM media_faces mf
       JOIN media m ON m.id = mf.media_id
       WHERE m.deleted_at IS NULL ${scope.andSql} ${unassignedWhere}
       ORDER BY mf.confidence DESC, mf.id ASC`,
    )
    .all(...scope.params) as Array<{ id: number | bigint; media_id: number | bigint; embedding: Uint8Array }>;

  if (unassigned.length === 0 && !opts.reclusterUnnamed) return { assignedFaces: 0, newPeople: 0 };

  const workingCentroids = loadWorkingCentroids(db, opts);
  const store = new PackedCentroidStore(workingCentroids);
  let nextTempId = -1;
  const newPeopleDefs: Array<{ tempId: number; coverFaceId: number }> = [];
  const faceAssignments: Array<{ faceId: number; mediaId: number; targetId: number; named: boolean }> = [];

  for (const row of unassigned) {
    const faceId = toNumber(row.id);
    const mediaId = toNumber(row.media_id);
    const vec = l2Normalize(bufferToFloat32(row.embedding));
    if (vec.length === 0) continue;

    const best = store.findBest(vec, threshold);
    if (best) {
      store.update(best.index, vec);
      faceAssignments.push({ faceId, mediaId, targetId: best.centroid.personId, named: Boolean(best.centroid.name?.trim()) });
    } else {
      const tempId = nextTempId--;
      const created: PersonCentroid = {
        personId: tempId,
        name: null,
        sumVec: new Float32Array(vec),
        count: 1,
        centroid: new Float32Array(vec),
      };
      workingCentroids.set(tempId, created);
      store.add(created);
      newPeopleDefs.push({ tempId, coverFaceId: faceId });
      faceAssignments.push({ faceId, mediaId, targetId: tempId, named: false });
    }
  }

  return persistClusterAssignments(db, opts, revision, workingCentroids, newPeopleDefs, faceAssignments);
}

/**
 * Cooperative async face clustering that paginates face embeddings from SQLite
 * and yields to the Node.js event loop every ~12ms so large recluster jobs never
 * freeze concurrent HTTP/thumbnail/SSE traffic.
 */
export async function clusterFacesAsync(
  db: DatabaseSync,
  opts: { threshold?: number; reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache } = {},
): Promise<{ assignedFaces: number; newPeople: number }> {
  for (let attempt = 0; ; attempt++) {
    try { return await clusterFacesPass(db, opts); }
    catch (error) {
      if (!(error instanceof FaceInputsChanged) || attempt >= 2) throw error;
      if (opts.centroidCache) opts.centroidCache.loaded = false;
    }
  }
}

async function clusterFacesPass(
  db: DatabaseSync,
  opts: { threshold?: number; reclusterUnnamed?: boolean; centroidCache?: FaceCentroidCache } = {},
): Promise<{ assignedFaces: number; newPeople: number }> {
  const revision = faceRevision(db);
  const scope = buildScopedMediaFilter(db, 'm');
  const threshold = Math.max(0.3, Math.min(0.95, opts.threshold ?? 0.62));
  const unassignedWhere = unassignedFaces(opts.reclusterUnnamed);

  const countRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM media_faces mf
       JOIN media m ON m.id = mf.media_id
       WHERE m.deleted_at IS NULL ${scope.andSql} ${unassignedWhere}`,
    )
    .get(...scope.params) as { cnt: number | bigint };
  const totalUnassigned = toNumber(countRow.cnt);
  if (totalUnassigned === 0 && !opts.reclusterUnnamed) return { assignedFaces: 0, newPeople: 0 };

  const workingCentroids = loadWorkingCentroids(db, opts);
  const store = new PackedCentroidStore(workingCentroids);
  let nextTempId = -1;
  const newPeopleDefs: Array<{ tempId: number; coverFaceId: number }> = [];
  const faceAssignments: Array<{ faceId: number; mediaId: number; targetId: number; named: boolean }> = [];

  const PAGE_SIZE = 1000;
  const pageStmt = db.prepare(
    `SELECT mf.id, mf.media_id, mf.confidence, mf.embedding FROM media_faces mf
     JOIN media m ON m.id = mf.media_id
     WHERE m.deleted_at IS NULL ${scope.andSql} ${unassignedWhere}
       AND (mf.confidence < ? OR (mf.confidence = ? AND mf.id > ?))
     ORDER BY mf.confidence DESC, mf.id ASC
     LIMIT ?`,
  );
  const firstPageStmt = db.prepare(
    `SELECT mf.id, mf.media_id, mf.confidence, mf.embedding FROM media_faces mf
     JOIN media m ON m.id = mf.media_id
     WHERE m.deleted_at IS NULL ${scope.andSql} ${unassignedWhere}
     ORDER BY mf.confidence DESC, mf.id ASC
     LIMIT ?`,
  );

  let cursorConfidence: number | null = null;
  let cursorId = 0;
  let sliceStart = performance.now();

  for (;;) {
    const rows = (
      cursorConfidence === null
        ? firstPageStmt.all(...scope.params, PAGE_SIZE)
        : pageStmt.all(...scope.params, cursorConfidence, cursorConfidence, cursorId, PAGE_SIZE)
    ) as Array<{ id: number | bigint; media_id: number | bigint; confidence: number; embedding: Uint8Array }>;

    if (rows.length === 0) break;

    for (const row of rows) {
      const faceId = toNumber(row.id);
      const mediaId = toNumber(row.media_id);
      cursorConfidence = Number(row.confidence ?? 0);
      cursorId = faceId;

      const vec = l2Normalize(bufferToFloat32(row.embedding));
      if (vec.length === 0) continue;

      const best = store.findBest(vec, threshold);
      if (best) {
        store.update(best.index, vec);
        faceAssignments.push({ faceId, mediaId, targetId: best.centroid.personId, named: Boolean(best.centroid.name?.trim()) });
      } else {
        const tempId = nextTempId--;
        const created: PersonCentroid = {
          personId: tempId,
          name: null,
          sumVec: new Float32Array(vec),
          count: 1,
          centroid: new Float32Array(vec),
        };
        workingCentroids.set(tempId, created);
        store.add(created);
        newPeopleDefs.push({ tempId, coverFaceId: faceId });
        faceAssignments.push({ faceId, mediaId, targetId: tempId, named: false });
      }

      if (performance.now() - sliceStart >= 12) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }

    if (rows.length < PAGE_SIZE) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sliceStart = performance.now();
  }

  return persistClusterAssignments(db, opts, revision, workingCentroids, newPeopleDefs, faceAssignments);
}

export function serializeFaceEmbedding(vec: Float32Array): Buffer {
  return float32ToBuffer(l2Normalize(vec));
}
