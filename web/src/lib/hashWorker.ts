import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const QUICK_HASH_CHUNK_BYTES = 64 * 1024;
const COMPLETE_QUICK_HASH_MAX_BYTES = QUICK_HASH_CHUNK_BYTES * 2;
const FULL_HASH_SLICE_BYTES = 4 * 1024 * 1024;
const SUBTLE_SINGLE_SHOT_MAX_BYTES = 8 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

export type HashWorkerRequest =
  | { id: number; type: 'quickHash'; file: Blob }
  | { id: number; type: 'fullHash'; file: Blob }
  | { id: number; type: 'quickAndFullHash'; file: Blob }
  | { id: number; type: 'chunkManifest'; file: Blob; chunkSize: number }
  | { id: number; type: 'cancel' };

export type HashWorkerResponse =
  | { id: number; type: 'progress'; doneBytes: number; totalBytes: number }
  | { id: number; type: 'result'; result: unknown }
  | { id: number; type: 'error'; message: string; aborted?: boolean };

const activeJobs = new Map<number, { cancelled: boolean }>();

const workerSelf = globalThis as unknown as {
  addEventListener: (type: 'message', listener: (ev: MessageEvent<HashWorkerRequest>) => void) => void;
  postMessage: (msg: HashWorkerResponse) => void;
};

function checkCancelled(id: number): void {
  if (activeJobs.get(id)?.cancelled) {
    const err = new Error('已取消哈希计算');
    err.name = 'AbortError';
    throw err;
  }
}

async function quickHash(file: Blob, id: number): Promise<string> {
  checkCancelled(id);
  const fileSize = file.size;
  const hasher = sha256.create();
  hasher.update(utf8Encoder.encode(`${fileSize}:`));
  if (fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES) {
    if (fileSize > 0) hasher.update(new Uint8Array(await file.arrayBuffer()));
  } else {
    const head = new Uint8Array(await file.slice(0, QUICK_HASH_CHUNK_BYTES).arrayBuffer());
    checkCancelled(id);
    const tail = new Uint8Array(await file.slice(fileSize - QUICK_HASH_CHUNK_BYTES, fileSize).arrayBuffer());
    hasher.update(head);
    hasher.update(tail);
  }
  checkCancelled(id);
  return `${fileSize}:${bytesToHex(hasher.digest()).slice(0, 32)}`;
}

async function fullHash(file: Blob, id: number): Promise<string> {
  checkCancelled(id);
  if (file.size <= SUBTLE_SINGLE_SHOT_MAX_BYTES && globalThis.crypto?.subtle) {
    const buf = await file.arrayBuffer();
    checkCancelled(id);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    workerSelf.postMessage({ id, type: 'progress', doneBytes: file.size, totalBytes: file.size });
    return bytesToHex(digest);
  }
  const hasher = sha256.create();
  let lastReport = 0;
  for (let start = 0; start < file.size; start += FULL_HASH_SLICE_BYTES) {
    checkCancelled(id);
    const end = Math.min(file.size, start + FULL_HASH_SLICE_BYTES);
    const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
    checkCancelled(id);
    hasher.update(chunk);
    const now = Date.now();
    if (now - lastReport >= 80 || end >= file.size) {
      lastReport = now;
      workerSelf.postMessage({ id, type: 'progress', doneBytes: end, totalBytes: file.size });
    }
  }
  checkCancelled(id);
  return bytesToHex(hasher.digest());
}

async function quickAndFullHash(file: Blob, id: number): Promise<{ quickHash: string; fullHash: string }> {
  checkCancelled(id);
  const fileSize = file.size;
  if (fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES) {
    const bytes = fileSize > 0 ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0);
    checkCancelled(id);
    const qHasher = sha256.create();
    qHasher.update(utf8Encoder.encode(`${fileSize}:`));
    if (bytes.byteLength > 0) qHasher.update(bytes);
    const fullBytes = globalThis.crypto?.subtle
      ? new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      : sha256(bytes);
    return {
      quickHash: `${fileSize}:${bytesToHex(qHasher.digest()).slice(0, 32)}`,
      fullHash: bytesToHex(fullBytes),
    };
  }
  const qh = await quickHash(file, id);
  const fh = await fullHash(file, id);
  return { quickHash: qh, fullHash: fh };
}

async function chunkManifest(file: Blob, chunkSize: number, id: number): Promise<{ chunkHashes: string[]; fingerprint: string }> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('分片大小无效');
  const chunkHashes: string[] = [];
  const identity = sha256.create();
  let lastReport = 0;
  for (let start = 0; start < file.size; start += chunkSize) {
    checkCancelled(id);
    const end = Math.min(file.size, start + chunkSize);
    const content = new Uint8Array(await file.slice(start, end).arrayBuffer());
    checkCancelled(id);
    const digest = globalThis.crypto?.subtle
      ? new Uint8Array(await crypto.subtle.digest('SHA-256', content))
      : sha256(content);
    identity.update(digest);
    chunkHashes.push(bytesToHex(digest));
    const now = Date.now();
    if (now - lastReport >= 80 || end >= file.size) {
      lastReport = now;
      workerSelf.postMessage({ id, type: 'progress', doneBytes: end, totalBytes: file.size });
    }
  }
  checkCancelled(id);
  return { chunkHashes, fingerprint: bytesToHex(identity.digest()) };
}

workerSelf.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === 'cancel') {
    const job = activeJobs.get(msg.id);
    if (job) job.cancelled = true;
    return;
  }
  activeJobs.set(msg.id, { cancelled: false });
  void (async () => {
    try {
      let result: unknown;
      if (msg.type === 'quickHash') result = await quickHash(msg.file, msg.id);
      else if (msg.type === 'fullHash') result = await fullHash(msg.file, msg.id);
      else if (msg.type === 'quickAndFullHash') result = await quickAndFullHash(msg.file, msg.id);
      else if (msg.type === 'chunkManifest') result = await chunkManifest(msg.file, msg.chunkSize, msg.id);
      checkCancelled(msg.id);
      workerSelf.postMessage({ id: msg.id, type: 'result', result });
    } catch (err) {
      const error = err as Error;
      workerSelf.postMessage({
        id: msg.id,
        type: 'error',
        message: error?.message || '哈希计算失败',
        aborted: error?.name === 'AbortError',
      });
    } finally {
      activeJobs.delete(msg.id);
    }
  })();
});
