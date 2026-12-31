import { debugFallback } from './logger.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { requireFreeSpace } from './diskSpace.js';

const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024;
const MAX_RESTORE_ENTRY_BYTES = 2 * 1024 * 1024 * 1024;

export function restorableSize(bytes: number) {
  return Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= MAX_RESTORE_ENTRY_BYTES;
}

function createZipValidationTransform(maxBytes: number, expectedSize: number, expectedCrc: number): Transform {
  let written = 0;
  let crc = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes || written > expectedSize) {
        callback(new Error('ZIP 条目解压体积超过声明大小或安全上限'));
        return;
      }
      crc = zlib.crc32(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      if (written !== expectedSize || (crc >>> 0) !== expectedCrc) callback(new Error('ZIP 条目大小或 CRC 校验失败'));
      else callback();
    },
  });
}

/** Pure-Node ZIP central directory parser + Deflate/Store extractor for a single entry. */
export async function extractZipEntryToFile(zipPath: string, targetName: string, destPath: string | null, signal?: AbortSignal): Promise<boolean> {
  return (await extractUniqueZipEntry(zipPath, [targetName], destPath, signal)) !== null;
}

/** Resolve all compatible names in the same central-directory pass. An
 * archive with both a legacy and a current database is ambiguous. */
export async function extractUniqueZipEntry(zipPath: string, targetNames: readonly string[], destPath: string | null, signal?: AbortSignal): Promise<string | null> {
  const fh = await fsPromises.open(zipPath, 'r');
  try {
    const fileSize = (await fh.stat()).size;
    if (fileSize < 22) return null;

    const tailLen = Math.min(fileSize, 65557);
    const tailBuf = Buffer.alloc(tailLen);
    if ((await fh.read(tailBuf, 0, tailLen, fileSize - tailLen)).bytesRead !== tailLen) {
      throw new Error('ZIP 文件尾部读取不完整');
    }

    let eocdInTail = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50 && i + 22 + tailBuf.readUInt16LE(i + 20) === tailLen) {
        eocdInTail = i;
        break;
      }
    }
    if (eocdInTail < 0) throw new Error('无效的 ZIP 压缩包格式');

    const totalEntries = tailBuf.readUInt16LE(eocdInTail + 10);
    const cdSize = tailBuf.readUInt32LE(eocdInTail + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdInTail + 16);
    const eocdOffset = fileSize - tailLen + eocdInTail;
    if (
      tailBuf.readUInt16LE(eocdInTail + 4) !== 0 ||
      tailBuf.readUInt16LE(eocdInTail + 6) !== 0 ||
      tailBuf.readUInt16LE(eocdInTail + 8) !== totalEntries ||
      cdOffset + cdSize > eocdOffset
    ) {
      throw new Error('ZIP 中央目录偏移超出文件范围');
    }
    if (cdSize > MAX_ZIP_CD_BYTES) throw new Error('ZIP 中央目录过大，已拒绝解析');

    const cdBuf = Buffer.alloc(cdSize);
    if ((await fh.read(cdBuf, 0, cdSize, cdOffset)).bytesRead !== cdSize) throw new Error('ZIP 中央目录读取不完整');

    let ptr = 0;
    let found: { method: number; compSize: number; uncompSize: number; crc: number; flags: number; name: string; localOffset: number } | null = null;

    for (let idx = 0; idx < totalEntries; idx++) {
      if (ptr + 46 > cdBuf.length) throw new Error('ZIP 中央目录条目截断');
      if (cdBuf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
      const flags = cdBuf.readUInt16LE(ptr + 8);
      const compMethod = cdBuf.readUInt16LE(ptr + 10);
      const crc = cdBuf.readUInt32LE(ptr + 16);
      let compSize = cdBuf.readUInt32LE(ptr + 20);
      let uncompSize = cdBuf.readUInt32LE(ptr + 24);
      const fnLen = cdBuf.readUInt16LE(ptr + 28);
      const extraLen = cdBuf.readUInt16LE(ptr + 30);
      const commentLen = cdBuf.readUInt16LE(ptr + 32);
      let localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);
      if (ptr + 46 + fnLen + extraLen + commentLen > cdBuf.length) throw new Error('ZIP 中央目录条目截断');

      const entryName = cdBuf.toString('utf8', ptr + 46, ptr + 46 + fnLen).replace(/\\/g, '/');
      if ((compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) && extraLen >= 4) {
        let ep = ptr + 46 + fnLen;
        const epEnd = ep + extraLen;
        while (ep + 4 <= epEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          if (ep + 4 + dataSize > epEnd) throw new Error('ZIP 扩展字段截断');
          if (headerId === 0x0001) {
            let zp = ep + 4;
            const zEnd = zp + dataSize;
            if (uncompSize === 0xffffffff && zp + 8 <= zEnd) { uncompSize = Number(cdBuf.readBigUInt64LE(zp)); zp += 8; }
            if (compSize === 0xffffffff && zp + 8 <= zEnd) { compSize = Number(cdBuf.readBigUInt64LE(zp)); zp += 8; }
            if (localHeaderOffset === 0xffffffff && zp + 8 <= zEnd) localHeaderOffset = Number(cdBuf.readBigUInt64LE(zp));
            break;
          }
          ep += 4 + dataSize;
        }
      }
      ptr += 46 + fnLen + extraLen + commentLen;

      if (targetNames.includes(entryName) || targetNames.includes(path.posix.basename(entryName))) {
        if (found) throw new Error('ZIP 中存在多个同名数据库条目');
        if ((flags & 1) !== 0) throw new Error('不支持加密的 ZIP 条目');
        if (!Number.isSafeInteger(compSize) || !restorableSize(uncompSize) || !Number.isSafeInteger(localHeaderOffset)) {
          throw new Error('ZIP 条目大小或偏移无效');
        }
        found = { method: compMethod, compSize, uncompSize, crc, flags, name: entryName, localOffset: localHeaderOffset };
      }
    }

    if (!found) return null;

    const lfhBuf = Buffer.alloc(30);
    if ((await fh.read(lfhBuf, 0, 30, found.localOffset)).bytesRead !== 30) throw new Error('ZIP 本地文件头截断');
    if (lfhBuf.readUInt32LE(0) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏');
    const lfFnLen = lfhBuf.readUInt16LE(26);
    const lfExtraLen = lfhBuf.readUInt16LE(28);
    if (lfhBuf.readUInt16LE(6) !== found.flags || lfhBuf.readUInt16LE(8) !== found.method) {
      throw new Error('ZIP 本地文件头与中央目录不一致');
    }
    const dataStart = found.localOffset + 30 + lfFnLen + lfExtraLen;
    const dataEnd = dataStart + found.compSize;
    if (!Number.isSafeInteger(dataEnd) || dataStart > cdOffset || dataEnd > cdOffset) throw new Error('ZIP 条目数据截断');

    const localName = Buffer.alloc(lfFnLen);
    if ((await fh.read(localName, 0, lfFnLen, found.localOffset + 30)).bytesRead !== lfFnLen || localName.toString('utf8').replace(/\\/g, '/') !== found.name) {
      throw new Error('ZIP 条目名称不一致');
    }
    if (found.method !== 0 && found.method !== 8) throw new Error(`不支持的 ZIP 压缩方式 (${found.method})`);
    if (found.method === 0 && found.compSize !== found.uncompSize) throw new Error('ZIP 条目大小不一致');

    if (found.compSize === 0) {
      if (found.uncompSize !== 0 || found.crc !== 0) throw new Error('ZIP 空条目校验失败');
      if (destPath) await fsPromises.writeFile(destPath, Buffer.alloc(0));
      return path.posix.basename(found.name);
    }

    if (destPath && found.uncompSize > 0) {
      await requireFreeSpace(path.dirname(destPath), found.uncompSize);
    }

    const srcStream = fs.createReadStream(zipPath, { fd: fh.fd, autoClose: false, start: dataStart, end: dataEnd - 1 });
    const outStream = destPath ? fs.createWriteStream(destPath) : new Writable({
      write(_chunk, _encoding, done) { done(); },
    });
    try {
      const validator = createZipValidationTransform(MAX_RESTORE_ENTRY_BYTES, found.uncompSize, found.crc);
      if (found.method === 0) await pipeline(srcStream, validator, outStream, { signal });
      else await pipeline(srcStream, zlib.createInflateRaw(), validator, outStream, { signal });
      return path.posix.basename(found.name);
    } catch (error) {
      if (destPath) await fsPromises.rm(destPath, { force: true }).catch(() => debugFallback('zipExtractor.removePartialEntry'));
      throw error;
    }
  } finally {
    await fh.close();
  }
}
