import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';

/**
 * Normalizes a vector in-place (or returns a normalized Float32Array) to unit L2 norm.
 */
export function l2Normalize(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const raw = Number(vec[i]);
    const v = Number.isFinite(raw) ? raw : 0;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (Number.isFinite(norm) && norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) {
      out[i] *= inv;
    }
  }
  return out;
}

export function float32ToBuffer(vec: Float32Array): Buffer {
  const copy = new Float32Array(vec.length);
  copy.set(vec);
  return Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength);
}

export function bufferToFloat32(buf: Uint8Array): Float32Array {
  const len = Math.floor(buf.byteLength / 4);
  if (len <= 0) return new Float32Array(0);
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, len);
  }
  const copied = new Uint8Array(len * 4);
  copied.set(buf.subarray(0, len * 4));
  return new Float32Array(copied.buffer);
}

export function l2NormalizeInto(src: Float32Array, dst: Float32Array): Float32Array {
  const len = Math.min(src.length, dst.length);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const raw = src[i];
    const v = Number.isFinite(raw) ? raw : 0;
    dst[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (Number.isFinite(norm) && norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < len; i++) {
      dst[i] *= inv;
    }
  } else {
    dst.fill(0, 0, len);
  }
  return dst;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-12 ? dot / denom : 0;
}

export interface VectorSearchHit {
  mediaId: number;
  score: number;
}

/**
 * Packed in-memory Int8 scalar-quantized vector index for sub-10ms brute-force cosine search
 * across 100k+ photos (~4x lower RAM vs Float32Array: ~77 MB instead of ~307 MB for 100k x 768).
 * Each L2-normalized vector is stored as symmetric Int8 [-127, 127] with a per-vector Float32 scale.
 */
export class VectorIndex {
  private mediaIds: number[] = [];
  private libraryIds: Int32Array = new Int32Array(0);
  private vectors: Int8Array = new Int8Array(0);
  private scales: Float32Array = new Float32Array(0);
  private capacity = 0;
  private dim = 0;
  private idToIdx = new Map<number, number>();

  size(): number {
    return this.mediaIds.length;
  }

  getDimension(): number {
    return this.dim;
  }

  getMemoryBytes(): number {
    return (
      this.vectors.byteLength +
      this.scales.byteLength +
      this.libraryIds.byteLength
    );
  }

  clear(): void {
    this.mediaIds = [];
    this.libraryIds = new Int32Array(0);
    this.vectors = new Int8Array(0);
    this.scales = new Float32Array(0);
    this.capacity = 0;
    this.dim = 0;
    this.idToIdx.clear();
  }

  private ensureCapacity(minRows: number, dim: number): void {
    if (dim <= 0) return;
    if (this.dim === 0) {
      this.dim = dim;
    } else if (this.dim !== dim) {
      // Dimension changed (e.g. switched model) -> reset index cleanly
      this.clear();
      this.dim = dim;
    }
    if (minRows <= this.capacity) return;
    const nextCap = Math.max(minRows, Math.max(64, this.capacity * 2));
    const nextBuf = new Int8Array(nextCap * dim);
    const nextScales = new Float32Array(nextCap);
    const nextLibIds = new Int32Array(nextCap);
    if (this.mediaIds.length > 0 && this.vectors.length > 0) {
      nextBuf.set(this.vectors.subarray(0, this.mediaIds.length * dim));
      nextScales.set(this.scales.subarray(0, this.mediaIds.length));
      nextLibIds.set(this.libraryIds.subarray(0, this.mediaIds.length));
    }
    this.vectors = nextBuf;
    this.scales = nextScales;
    this.libraryIds = nextLibIds;
    this.capacity = nextCap;
  }

  private writeQuantizedAt(idx: number, normalized: Float32Array): void {
    const dim = this.dim;
    let maxAbs = 0;
    for (let j = 0; j < dim; j++) {
      const a = Math.abs(normalized[j]);
      if (a > maxAbs) maxAbs = a;
    }
    const offset = idx * dim;
    if (maxAbs <= 1e-12) {
      this.scales[idx] = 0;
      this.vectors.fill(0, offset, offset + dim);
      return;
    }
    const scale = maxAbs / 127;
    const invScale = 127 / maxAbs;
    this.scales[idx] = scale;
    const dst = this.vectors;
    for (let j = 0; j < dim; j++) {
      const q = Math.round(normalized[j] * invScale);
      dst[offset + j] = q > 127 ? 127 : q < -127 ? -127 : q;
    }
  }

  async loadFromDb(db: DatabaseSync, model: string, signal: AbortSignal,
    progress: (done: number, total: number) => void): Promise<void> {
    // Start the keyset scan at the last embedding and avoid sorting all active photos per page.
    const from = `FROM media_embeddings me CROSS JOIN media m ON m.id = me.media_id
      WHERE me.model = ? AND m.deleted_at IS NULL`;
    const bounds = db.prepare(`SELECT COUNT(*) AS total, MAX(me.media_id) AS last ${from}`).get(model)!;
    const total = toNumber(bounds.total);
    const last = toNumber(bounds.last);
    const page = db.prepare(`SELECT me.media_id, me.dim, me.vector, m.library_id ${from}
      AND me.media_id > ? AND me.media_id <= ? ORDER BY me.media_id LIMIT 256`);
    let after = 0;
    let done = 0;
    let scratch: Float32Array | null = null;
    progress(0, total);
    while (after < last) {
      // Serve other requests and observe restore/shutdown between bounded reads.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (signal.aborted) return;
      const rows = page.all(model, after, last);
      if (rows.length === 0) break;
      for (const row of rows) {
        after = toNumber(row.media_id);
        const dim = toNumber(row.dim);
        if (!(row.vector instanceof Uint8Array) || dim <= 0 || row.vector.byteLength !== dim * 4) continue;
        if (this.dim === 0) this.ensureCapacity(total, dim);
        if (this.dim === dim) {
          if (!scratch || scratch.length !== dim) {
            scratch = new Float32Array(dim);
          }
          l2NormalizeInto(bufferToFloat32(row.vector), scratch);
          this.upsertNormalized(after, scratch, toNumber(row.library_id));
        }
      }
      done += rows.length;
      progress(done, total);
    }
  }

  private upsertNormalized(mediaId: number, normalized: Float32Array, libraryId = 0): void {
    const existingIdx = this.idToIdx.get(mediaId);
    if (existingIdx !== undefined && this.dim === normalized.length) {
      this.writeQuantizedAt(existingIdx, normalized);
      if (libraryId > 0) this.libraryIds[existingIdx] = libraryId;
      return;
    }

    this.ensureCapacity(this.mediaIds.length + 1, normalized.length);
    const idx = this.mediaIds.length;
    this.mediaIds.push(mediaId);
    this.libraryIds[idx] = libraryId;
    this.writeQuantizedAt(idx, normalized);
    this.idToIdx.set(mediaId, idx);
  }

  upsert(mediaId: number, vec: Float32Array, libraryId = 0): void {
    if (vec.length === 0) return;
    this.upsertNormalized(mediaId, l2Normalize(vec), libraryId);
  }

  remove(mediaId: number): void {
    const idx = this.idToIdx.get(mediaId);
    if (idx === undefined) return;
    const lastIdx = this.mediaIds.length - 1;
    if (idx !== lastIdx) {
      const lastId = this.mediaIds[lastIdx];
      this.mediaIds[idx] = lastId;
      this.libraryIds[idx] = this.libraryIds[lastIdx];
      this.scales[idx] = this.scales[lastIdx];
      const srcStart = lastIdx * this.dim;
      this.vectors.set(
        this.vectors.subarray(srcStart, srcStart + this.dim),
        idx * this.dim,
      );
      this.idToIdx.set(lastId, idx);
    }
    this.mediaIds.pop();
    this.idToIdx.delete(mediaId);
  }

  updateLibraryIds(mediaIds: number[], libraryId: number): void {
    for (const mediaId of mediaIds) {
      const idx = this.idToIdx.get(mediaId);
      if (idx !== undefined) {
        this.libraryIds[idx] = libraryId;
      }
    }
  }

  countMatching(
    allowedLibraryIds?: ReadonlySet<number> | null,
    deniedMediaIds?: ReadonlySet<number> | null,
  ): number {
    if (!allowedLibraryIds && (!deniedMediaIds || deniedMediaIds.size === 0)) {
      return this.mediaIds.length;
    }
    if (allowedLibraryIds && allowedLibraryIds.size === 0) return 0;
    let count = 0;
    const n = this.mediaIds.length;
    for (let i = 0; i < n; i++) {
      if (allowedLibraryIds && !allowedLibraryIds.has(this.libraryIds[i])) continue;
      if (deniedMediaIds && deniedMediaIds.has(this.mediaIds[i])) continue;
      count++;
    }
    return count;
  }

  getVector(mediaId: number): Float32Array | null {
    const idx = this.idToIdx.get(mediaId);
    if (idx === undefined || this.dim <= 0) return null;
    const dim = this.dim;
    const start = idx * dim;
    const scale = this.scales[idx];
    const out = new Float32Array(dim);
    if (scale === 0) return out;
    const src = this.vectors;
    for (let j = 0; j < dim; j++) {
      out[j] = src[start + j] * scale;
    }
    return l2NormalizeInto(out, out);
  }

  search(
    queryVec: Float32Array,
    topK = 60,
    minScore = -1,
    excludeMediaId?: number,
    allowedMediaIds?: ReadonlySet<number> | null,
    scope?: {
      allowedLibraryIds?: ReadonlySet<number> | null;
      deniedMediaIds?: ReadonlySet<number> | null;
    },
  ): VectorSearchHit[] {
    if (this.mediaIds.length === 0 || this.dim === 0 || queryVec.length !== this.dim) {
      return [];
    }
    const allowedLibs = scope?.allowedLibraryIds ?? null;
    const deniedIds = scope?.deniedMediaIds ?? null;
    if (allowedLibs && allowedLibs.size === 0) return [];

    const k = Math.max(1, topK);
    const q = l2Normalize(queryVec);
    const n = this.mediaIds.length;
    const dim = this.dim;
    const vectors = this.vectors;
    const scales = this.scales;
    const dim4 = dim & ~3;

    // Fixed-size binary min-heap (ordered by worst hit at root: lowest score, or higher mediaId on tie)
    const heapIds = new Int32Array(k);
    const heapScores = new Float64Array(k);
    let heapSize = 0;

    const isWorse = (scoreA: number, idA: number, scoreB: number, idB: number): boolean =>
      scoreA < scoreB || (scoreA === scoreB && idA > idB);

    const siftUp = (pos: number) => {
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (!isWorse(heapScores[pos], heapIds[pos], heapScores[parent], heapIds[parent])) {
          break;
        }
        const tmpId = heapIds[parent];
        const tmpSc = heapScores[parent];
        heapIds[parent] = heapIds[pos];
        heapScores[parent] = heapScores[pos];
        heapIds[pos] = tmpId;
        heapScores[pos] = tmpSc;
        pos = parent;
      }
    };

    const siftDown = (pos: number) => {
      for (;;) {
        const left = (pos << 1) + 1;
        if (left >= heapSize) break;
        const right = left + 1;
        let smallest = left;
        if (
          right < heapSize &&
          isWorse(heapScores[right], heapIds[right], heapScores[left], heapIds[left])
        ) {
          smallest = right;
        }
        if (!isWorse(heapScores[smallest], heapIds[smallest], heapScores[pos], heapIds[pos])) {
          break;
        }
        const tmpId = heapIds[pos];
        const tmpSc = heapScores[pos];
        heapIds[pos] = heapIds[smallest];
        heapScores[pos] = heapScores[smallest];
        heapIds[smallest] = tmpId;
        heapScores[smallest] = tmpSc;
        pos = smallest;
      }
    };

    for (let i = 0; i < n; i++) {
      const id = this.mediaIds[i];
      if (excludeMediaId !== undefined && id === excludeMediaId) continue;
      if (allowedLibs && !allowedLibs.has(this.libraryIds[i])) continue;
      if (deniedIds && deniedIds.has(id)) continue;
      if (allowedMediaIds && !allowedMediaIds.has(id)) continue;
      const offset = i * dim;
      let acc = 0;
      let j = 0;
      for (; j < dim4; j += 4) {
        acc +=
          q[j] * vectors[offset + j] +
          q[j + 1] * vectors[offset + j + 1] +
          q[j + 2] * vectors[offset + j + 2] +
          q[j + 3] * vectors[offset + j + 3];
      }
      for (; j < dim; j++) {
        acc += q[j] * vectors[offset + j];
      }
      const dot = acc * scales[i];
      if (!Number.isFinite(dot) || dot < minScore) continue;
      if (heapSize < k) {
        heapIds[heapSize] = id;
        heapScores[heapSize] = dot;
        siftUp(heapSize);
        heapSize++;
      } else if (isWorse(heapScores[0], heapIds[0], dot, id)) {
        heapIds[0] = id;
        heapScores[0] = dot;
        siftDown(0);
      }
    }

    const hits: VectorSearchHit[] = new Array(heapSize);
    for (let i = 0; i < heapSize; i++) {
      hits[i] = { mediaId: heapIds[i], score: heapScores[i] };
    }
    hits.sort((a, b) => b.score - a.score || a.mediaId - b.mediaId);
    return hits;
  }
}
