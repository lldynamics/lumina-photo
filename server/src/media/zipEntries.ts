import path from 'node:path';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { Archiver } from 'archiver';
import { finished } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { checkStreamAccess } from './accessGuard.js';
import { openCheckedReadFile } from './osTrash.js';

function portableName(name: string) {
  const clean = name.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean) ? '_' + clean : clean || '_';
}

export class ZipEntryNames {
  private readonly used = new Set<string>();
  private readonly folders = new Map<string, string>();
  private readonly nextSuffix = new Map<string, number>();

  reserve(directory: string, filename: string, motionExtension?: string) {
    let prefix = '', original = '';
    for (const part of directory.split('/').filter(Boolean)) {
      original += '/' + part;
      let folder = this.folders.get(original);
      if (!folder) {
        const base = prefix + portableName(part);
        const key = base.toLowerCase();
        let i = this.nextSuffix.get(key) ?? 0;
        do {
          folder = i ? base + ' (' + i + ')' : base;
          i++;
        } while (this.used.has(folder.toLowerCase()));
        this.nextSuffix.set(key, i);
        this.used.add(folder.toLowerCase());
        this.folders.set(original, folder);
      }
      prefix = folder + '/';
    }
    const {name, ext} = path.posix.parse(portableName(filename));
    // A motion-only collision can leave the photo name available to a standalone photo.
    const motionExt = motionExtension ? portableName(motionExtension) : '';
    const key = (prefix + name + ext + '\0' + motionExt).toLowerCase();
    for (let i = this.nextSuffix.get(key) ?? 0; ; i++) {
      const stem = prefix + name + (i ? ' (' + i + ')' : '');
      const primary = stem + ext;
      const motion = motionExt ? stem + motionExt : null;
      if (this.used.has(primary.toLowerCase()) || (motion && this.used.has(motion.toLowerCase()))) continue;
      this.used.add(primary.toLowerCase());
      if (motion) this.used.add(motion.toLowerCase());
      this.nextSuffix.set(key, i + 1);
      return {primary, motion};
    }
  }
}

export async function appendZipFile(archive: Archiver, response: ServerResponse, file: string,
  name: string, expectedSize: number | null, checkAccess?: () => void, libraryRoot?: string) {
  const { handle, stat: before } = await openCheckedReadFile(file, libraryRoot);
  try {
    checkAccess?.();
    if (expectedSize !== null && before.size !== BigInt(expectedSize)) {
      throw new Error('原件大小或类型已变化，请核对后重新扫描');
    }
    const stream = handle.createReadStream({ autoClose: false });
    const guardedStream = Readable.from((async function* () {
      let untilNextCheck = 0;
      let lastCheck = 0;
      for await (const chunk of stream) {
        const now = Date.now();
        if (untilNextCheck <= 0 || now < lastCheck || now - lastCheck >= 250) {
          await checkStreamAccess(checkAccess);
          untilNextCheck = 1024 * 1024;
          lastCheck = now;
        }
        untilNextCheck -= chunk.length;
        yield chunk;
      }
      checkAccess?.();
    })(), { objectMode: false });
    const cancel = () => { stream.destroy(); guardedStream.destroy(); };
    response.once('close', cancel);
    try {
      if (response.destroyed) throw new Error('下载已断开');
      checkAccess?.();
      const done = finished(guardedStream, { cleanup: true });
      const entryDate = new Date(Number(before.mtimeNs / 1_000_000n));
      archive.append(guardedStream, { name, date: Number.isNaN(entryDate.getTime()) ? undefined : entryDate });
      await done;
      const after = await handle.stat({ bigint: true });
      if (BigInt(stream.bytesRead) !== before.size || before.ctimeNs !== after.ctimeNs || after.size !== before.size) {
        throw new Error('文件在导出期间发生变化，请重新导出');
      }
    } catch (error) {
      // A ZIP entry already started. A partial stream must never become a valid download.
      response.destroy();
      archive.abort();
      throw error;
    } finally {
      response.off('close', cancel);
      cancel();
    }
  } finally { await handle.close(); }
}

export async function appendZipBuffer(archive: Archiver, response: ServerResponse, buffer: Buffer, name: string, date?: Date) {
  const abort = new AbortController();
  const close = () => abort.abort();
  response.once('close', close);
  try {
    if (response.destroyed) throw new Error('下载已断开');
    const written = once(archive, 'entry', { signal: abort.signal });
    archive.append(buffer, { name, date: date && !Number.isNaN(date.getTime()) ? date : undefined });
    await written;
  } finally {
    response.off('close', close);
  }
}
