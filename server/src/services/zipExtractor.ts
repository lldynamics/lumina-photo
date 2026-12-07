import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024; // 64 MiB central directory cap
const MAX_RESTORE_ENTRY_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB decompressed DB cap

function createZipValidationTransform(
  maxBytes: number,
  expectedSize: number,
  expectedCrc: number,
): Transform {
  let written = 0;
  let crc = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes || written > expectedSize) {
        callback(
          new Error('ZIP 条目解压体积超过声明大小或安全上限'),
        );
        return;
      }
      crc = zlib.crc32(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      if (written !== expectedSize || (crc >>> 0) !== expectedCrc) {
        callback(new Error('ZIP 条目大小或 CRC 校验失败'));
      } else callback();
    },
  });
}

/**
 * Pure-Node ZIP central directory parser + Deflate/Store extractor for a single entry.
 * Streaming-friendly: reads only EOCD + Central Directory from disk,
 * supports Data Descriptor / ZIP64 extra fields, and streams Deflate/Store payload directly to destPath.
 */
export async function extractZipEntryToFile(
  zipPath: string,
  targetName: string,
  destPath: string,
): Promise<boolean> {
  const fh = await fsPromises.open(zipPath, 'r');
  try {
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) return false;

    const tailLen = Math.min(fileSize, 65557);
    const tailBuf = Buffer.alloc(tailLen);
    if ((await fh.read(tailBuf, 0, tailLen, fileSize - tailLen)).bytesRead !== tailLen) {
      throw new Error('ZIP 文件尾部读取不完整');
    }

    let eocdInTail = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (
        tailBuf.readUInt32LE(i) === 0x06054b50 &&
        i + 22 + tailBuf.readUInt16LE(i + 20) === tailLen
      ) {
        eocdInTail = i;
        break;
      }
    }
    if (eocdInTail < 0) {
      throw new Error('无效的 ZIP 压缩包格式');
    }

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
    if (cdSize > MAX_ZIP_CD_BYTES) {
      throw new Error('ZIP 中央目录过大，已拒绝解析');
    }

    const cdBuf = Buffer.alloc(cdSize);
    if ((await fh.read(cdBuf, 0, cdSize, cdOffset)).bytesRead !== cdSize) {
      throw new Error('ZIP 中央目录读取不完整');
    }

    let ptr = 0;
    let foundMethod = -1;
    let foundCompSize = 0;
    let foundUncompSize = 0;
    let foundCrc = 0;
    let foundFlags = 0;
    let foundName = '';
    let foundLocalOffset = 0;
    let matched = false;

    for (let idx = 0; idx < totalEntries; idx++) {
      if (ptr + 46 > cdBuf.length) throw new Error('ZIP 中央目录条目截断');
      if (cdBuf.readUInt32LE(ptr) !== 0x02014b50) {
        throw new Error('ZIP 中央目录损坏');
      }
      const compMethod = cdBuf.readUInt16LE(ptr + 10);
      const flags = cdBuf.readUInt16LE(ptr + 8);
      const crc = cdBuf.readUInt32LE(ptr + 16);
      let compSize = cdBuf.readUInt32LE(ptr + 20);
      let uncompSize = cdBuf.readUInt32LE(ptr + 24);
      const fnLen = cdBuf.readUInt16LE(ptr + 28);
      const extraLen = cdBuf.readUInt16LE(ptr + 30);
      const commentLen = cdBuf.readUInt16LE(ptr + 32);
      let localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);
      if (ptr + 46 + fnLen + extraLen + commentLen > cdBuf.length) {
        throw new Error('ZIP 中央目录条目截断');
      }

      const entryName = cdBuf
        .toString('utf8', ptr + 46, ptr + 46 + fnLen)
        .replace(/\\/g, '/');

      // Parse ZIP64 extended information extra field (0x0001) when 32-bit fields overflow
      if (
        (compSize === 0xffffffff ||
          uncompSize === 0xffffffff ||
          localHeaderOffset === 0xffffffff) &&
        extraLen >= 4
      ) {
        let ep = ptr + 46 + fnLen;
        const epEnd = ep + extraLen;
        while (ep + 4 <= epEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          if (ep + 4 + dataSize > epEnd) throw new Error('ZIP 扩展字段截断');
          if (headerId === 0x0001) {
            let zp = ep + 4;
            if (uncompSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
              uncompSize = Number(cdBuf.readBigUInt64LE(zp));
              zp += 8;
            }
            if (compSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
              compSize = Number(cdBuf.readBigUInt64LE(zp));
              zp += 8;
            }
            if (
              localHeaderOffset === 0xffffffff &&
              zp + 8 <= ep + 4 + dataSize
            ) {
              localHeaderOffset = Number(cdBuf.readBigUInt64LE(zp));
            }
            break;
          }
          ep += 4 + dataSize;
        }
      }

      ptr += 46 + fnLen + extraLen + commentLen;

      if (
        entryName === targetName ||
        path.posix.basename(entryName) === targetName
      ) {
        if (matched) throw new Error('ZIP 中存在多个同名数据库条目');
        if ((flags & 1) !== 0) throw new Error('不支持加密的 ZIP 条目');
        if (
          !Number.isSafeInteger(compSize) ||
          !Number.isSafeInteger(uncompSize) ||
          !Number.isSafeInteger(localHeaderOffset) ||
          uncompSize > MAX_RESTORE_ENTRY_BYTES
        ) {
          throw new Error('ZIP 条目大小或偏移无效');
        }
        foundMethod = compMethod;
        foundCompSize = compSize;
        foundUncompSize = uncompSize;
        foundCrc = crc;
        foundFlags = flags;
        foundName = entryName;
        foundLocalOffset = localHeaderOffset;
        matched = true;
      }
    }

    if (!matched) return false;

    const lfhBuf = Buffer.alloc(30);
    if ((await fh.read(lfhBuf, 0, 30, foundLocalOffset)).bytesRead !== 30) {
      throw new Error('ZIP 本地文件头截断');
    }
    if (lfhBuf.readUInt32LE(0) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头损坏');
    }
    const lfFnLen = lfhBuf.readUInt16LE(26);
    const lfExtraLen = lfhBuf.readUInt16LE(28);
    if (
      lfhBuf.readUInt16LE(6) !== foundFlags ||
      lfhBuf.readUInt16LE(8) !== foundMethod
    ) {
      throw new Error('ZIP 本地文件头与中央目录不一致');
    }
    const dataStart = foundLocalOffset + 30 + lfFnLen + lfExtraLen;
    const dataEnd = dataStart + foundCompSize;
    if (
      !Number.isSafeInteger(dataEnd) ||
      dataStart > cdOffset ||
      dataEnd > cdOffset
    ) {
      throw new Error('ZIP 条目数据截断');
    }
    const localName = Buffer.alloc(lfFnLen);
    if (
      (await fh.read(localName, 0, lfFnLen, foundLocalOffset + 30)).bytesRead !==
        lfFnLen ||
      localName.toString('utf8').replace(/\\/g, '/') !== foundName
    ) {
      throw new Error('ZIP 条目名称不一致');
    }

    if (foundMethod !== 0 && foundMethod !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式 (${foundMethod})`);
    }
    if (foundMethod === 0 && foundCompSize !== foundUncompSize) {
      throw new Error('ZIP 条目大小不一致');
    }

    if (foundCompSize === 0) {
      if (foundUncompSize !== 0 || foundCrc !== 0) {
        throw new Error('ZIP 空条目校验失败');
      }
      await fsPromises.writeFile(destPath, Buffer.alloc(0));
      return true;
    }

    const srcStream = fs.createReadStream(zipPath, {
      fd: fh.fd,
      autoClose: false,
      start: dataStart,
      end: dataEnd - 1,
    });
    const outStream = fs.createWriteStream(destPath);
    try {
      const validator = createZipValidationTransform(
        MAX_RESTORE_ENTRY_BYTES,
        foundUncompSize,
        foundCrc,
      );
      if (foundMethod === 0) await pipeline(srcStream, validator, outStream);
      else await pipeline(srcStream, zlib.createInflateRaw(), validator, outStream);
      return true;
    } catch (error) {
      await fsPromises.rm(destPath, { force: true }).catch(() => {});
      throw error;
    }
  } finally {
    await fh.close();
  }
}
