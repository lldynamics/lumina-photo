import crypto from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';

const CHUNK_BYTES = 64 * 1024;
export const COMPLETE_QUICK_HASH_MAX_BYTES = CHUNK_BYTES * 2;

export type DigestMismatch = (
  id: number, role: 'primary' | 'motion', expected: string, observed: BigIntStats,
) => void;

export function fileRevision(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

/** Strips the volatile leading device id (`stat.dev`) from a `fileRevision` string. */
export function fileRevisionIgnoringDev(revision: string | null | undefined): string | null {
  if (!revision) return null;
  const idx = revision.indexOf('/');
  return idx > 0 ? revision.slice(idx + 1) : null;
}

/** Extracts the inode suffix from a `dev:ino` file key string. */
export function fileKeyIno(fileKey: string | null | undefined): string | null {
  if (!fileKey) return null;
  const idx = fileKey.indexOf(':');
  return idx > 0 ? fileKey.slice(idx + 1) : null;
}

export function fileMtimeMs(stat: BigIntStats): number {
  return Number(stat.mtimeNs / 1_000_000n) + Number(stat.mtimeNs % 1_000_000n) / 1e6;
}

export async function computeQuickHash(
  filePath: string,
  fileSize: number,
): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    hash.update(String(fileSize));
    hash.update(':');

    const before = await handle.stat({ bigint: true });
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || !before.isFile() || before.size !== BigInt(fileSize)) {
      throw new Error('文件大小与预期不符');
    }
    const chunk = Buffer.allocUnsafe(Math.min(fileSize, COMPLETE_QUICK_HASH_MAX_BYTES));
    const addChunk = async (start: number, length: number) => {
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(chunk, offset, length - offset, start + offset);
        if (!bytesRead) throw new Error('文件读取不完整');
        offset += bytesRead;
      }
      hash.update(chunk.subarray(0, length));
    };
    if (fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES) await addChunk(0, fileSize);
    else {
      await addChunk(0, CHUNK_BYTES);
      await addChunk(fileSize - CHUNK_BYTES, CHUNK_BYTES);
    }
    if (fileRevision(before) !== fileRevision(await handle.stat({ bigint: true }))) throw new Error('文件在校验期间发生变化');

    return `${fileSize}:${hash.digest('hex').slice(0, 32)}`;
  } finally {
    await handle.close();
  }
}

/** Temporarily clear a copied read-only bit without granting access to a
 * replacement. ReplaceFileW may move the original to its recovery name. */
export async function withWritableWindowsFile<T>(
  file: string, expected: BigIntStats, run: (current: BigIntStats) => Promise<T>, displaced?: string,
): Promise<T> {
  if ((expected.mode & 0o200n) !== 0n) return run(expected);
  const sameObject = (st: BigIntStats) => st.isFile() && st.nlink === 1n &&
    st.ino !== 0n && st.ino === expected.ino && st.dev === expected.dev;
  const before = await fs.lstat(file, { bigint: true });
  if (!sameObject(before) || fileRevision(before) !== fileRevision(expected)) throw new Error('只读文件已变化');
  const restoreMode = async () => {
    for (const name of displaced ? [displaced, file] : [file]) {
      const current = await fs.lstat(name, { bigint: true }).catch(() => null);
      if (!current || !sameObject(current)) continue;
      await fs.chmod(name, Number(before.mode & 0o777n));
      return;
    }
    throw new Error('文件已被替换，无法恢复只读属性');
  };
  await fs.chmod(file, Number(before.mode & 0o777n) | 0o200);
  let result: T;
  try {
    const ready = await fs.lstat(file, { bigint: true });
    if (!sameObject(ready) || ready.mtimeNs !== before.mtimeNs || ready.size !== before.size) throw new Error('只读文件已变化');
    result = await run(ready);
  } catch (error) {
    try {
      await restoreMode();
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], '操作失败，且无法恢复只读属性');
    }
    throw error;
  }
  await restoreMode();
  return result;
}

// Windows requires a writable file handle for FlushFileBuffers.
export async function fileIdentity(file: string, syncData = false, signal?: AbortSignal): Promise<{ hash: string; stat: BigIntStats }> {
  if (syncData && process.platform === 'win32') {
    const expected = await fs.lstat(file, { bigint: true });
    if (!expected.isFile() || expected.nlink !== 1n) throw new Error('无法安全刷新目标文件');
    await withWritableWindowsFile(file, expected, async ready => {
      const writable = await fs.open(file, 'r+');
      try {
        if (fileRevision(await writable.stat({ bigint: true })) !== fileRevision(ready)) throw new Error('目标文件已变化');
        await writable.sync();
      } finally { await writable.close(); }
    });
    const verified = await fileIdentity(file, false, signal);
    if (verified.stat.dev !== expected.dev || verified.stat.ino !== expected.ino ||
        verified.stat.size !== expected.size || verified.stat.mtimeNs !== expected.mtimeNs ||
        verified.stat.mode !== expected.mode) throw new Error('刷新文件期间目标已变化');
    return verified;
  }
  const handle = await fs.open(file, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('目标不是普通文件');
    const digest = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(256 * 1024, Number(before.size))));
    let total = 0n;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      total += BigInt(bytesRead);
      digest.update(buffer.subarray(0, bytesRead));
    }
    if (total !== before.size) throw new Error('文件读取不完整');
    if (syncData) await handle.sync();
    signal?.throwIfAborted();
    const after = await fs.stat(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
      throw new Error('文件在校验期间发生变化');
    }
    return { hash: digest.digest('hex'), stat: after };
  } finally { await handle.close(); }
}

export async function isAppleDoubleFile(file: string) {
  const handle = await fs.open(file, 'r');
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await handle.read(magic, 0, 4, 0);
    return bytesRead === 4 && magic.readUInt32BE() === 0x00051607;
  } finally { await handle.close(); }
}

export async function syncDirectory(directory: string) {
  // Node cannot open directory handles for flushing on Windows.
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
