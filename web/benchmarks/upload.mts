// From server/: node --import tsx ../web/benchmarks/upload.mts
// Synthetic file metadata and generated 4 MiB blocks only. No real library, network or test files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { filterAndDedupeFiles } from '../src/lib/mediaFormats.ts';
import { CHUNK_SIZE_BYTES, orderedUploadSteps, planUploadItems } from '../src/lib/uploadEngine.ts';
import { fingerprintUpload } from '../src/lib/uploadFingerprint.ts';
import { saveUploadCheckpoint, readUploadCheckpoint, matchUploadCheckpoint } from '../src/lib/uploadRecovery.ts';

for (const count of [10_000, 100_000]) {
  const files = Array.from({ length: count }, (_, i) => ({
    name: `IMG_${i}.jpg`, size: 1024 ** 2, lastModified: 1_700_000_000_000 + i, type: 'image/jpeg',
  } as File));
  const start = performance.now();
  const selection = await filterAndDedupeFiles([], files);
  const { regularUnits, chunkUnits } = planUploadItems(selection.files);
  const steps = orderedUploadSteps(selection.files, regularUnits, chunkUnits);
  const ms = Math.round(performance.now() - start);
  assert.equal(regularUnits.length, count);
  assert.equal(chunkUnits.length, 0);
  assert.equal(steps.length, count / 40);
  console.log({ stage: 'queue planning', count, batches: steps.length, ms });
  let serialized = '';
  const memory: Storage = {
    setItem(_key: string, value: string) { serialized = value; },
    getItem() { return serialized; },
    removeItem() { serialized = ''; },
    clear() { serialized = ''; },
    get length() { return serialized ? 1 : 0; },
    key() { return null; },
  };
  const saveStart = performance.now();
  assert.equal(saveUploadCheckpoint('bench', {
    target: { libraryId: 1, folderPath: '' },
    structureMode: 'flat', skipDuplicates: true, autoIndexAi: false,
    holdNameConflicts: true, albumId: null, tagPaths: [],
  }, files, memory), true);
  const saved = readUploadCheckpoint('bench', memory)!;
  const restored = matchUploadCheckpoint(saved, files.map(file => ({ ...file })));
  assert.equal(restored.missing.length, 0);
  assert.equal(restored.files.length, count);
  console.log({ stage: 'serialize and rematch', count, characters: serialized.length, ms: Math.round(performance.now() - saveStart) });
}

const block = new ArrayBuffer(CHUNK_SIZE_BYTES);
const view = new DataView(block);
const size = 10 * 1024 ** 3;
let n = 0;
const largeFile = {
  size,
  slice(start: number, end: number) {
    assert.equal(start, n * CHUNK_SIZE_BYTES);
    assert.equal(end - start, CHUNK_SIZE_BYTES);
    view.setUint32(0, n++);
    return { arrayBuffer: async () => block };
  },
} as Blob;
const start = performance.now();
const result = await fingerprintUpload(largeFile, CHUNK_SIZE_BYTES);
const ms = Math.round(performance.now() - start);
assert.equal(result.chunkHashes.length, 2560);
assert.equal(new Set(result.chunkHashes).size, 2560);
assert.equal(result.chunkHashes.at(-1), createHash('sha256').update(new Uint8Array(block)).digest('hex'));
assert.equal(result.fingerprint, createHash('sha256').update(Buffer.from(result.chunkHashes.join(''), 'hex')).digest('hex'));
console.log({ stage: 'generated SHA-256 chunk manifest', size, chunks: n, ms });
