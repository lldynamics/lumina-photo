import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { verifyMediaIdentity } from './dedup.js';
import { transferMediaFiles } from './fileTransfer.js';
import { resolveSafeFolderDir } from './folderAlbums.js';
import { getBlockingLockForFolder } from './folderPrivacy.js';
import { fileIdentity, fileRevision } from './hash.js';
import type { StagedMediaUnit } from './importer.js';
import { retainedFileLookup } from './libraryRoots.js';
import type { ScanManager } from './scanner.js';

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A quiet interval cannot prove that a writer has closed the file. These
// checks reject incomplete snapshots. They never authorize deleting a source.
async function completeBoxes(file: string, size: number, video: boolean) {
  const handle = await open(file,'r');
  try {
    const header = Buffer.alloc(16);
    let offset = 0;
    let metadata = false;
    let payload = false;
    for (let i = 0; offset < size && i < 65536; i++) {
      const {bytesRead} = await handle.read(header,0,16,offset);
      if (bytesRead < 8) return false;
      const type = header.toString('ascii',4,8);
      let length = header.readUInt32BE();
      if (length === 1) {
        if (bytesRead < 16) return false;
        length = Number(header.readBigUInt64BE(8));
        if (length < 16) return false;
      } else if (length === 0) length = size - offset;
      if (length < 8 || length > size - offset) return false;
      metadata ||= type === (video ? 'moov' : 'meta');
      payload ||= type === 'mdat';
      offset += length;
    }
    return offset === size && metadata && (!video || payload);
  } finally { await handle.close(); }
}

export async function completeInboxSnapshot(unit: StagedMediaUnit) {
  if (!unit.stat.size || (unit.liveAbsPath && !unit.liveSize)) return false;
  const {ext} = unit.classified;
  try {
    if (['jpg','jpeg','png','webp','gif'].includes(ext)) {
      await sharp(unit.absPath, {failOn:ext === 'jpg' || ext === 'jpeg' ? 'error' : 'warning'}).resize(16,16,{fit:'inside'}).raw().toBuffer();
    } else if (['mov','mp4','m4v','3gp','heic','heif','avif'].includes(ext)) {
      if (!await completeBoxes(unit.absPath,unit.stat.size,unit.classified.mediaType === 'video')) return false;
    }
    return !unit.liveAbsPath || await completeBoxes(unit.liveAbsPath,unit.liveSize!,true);
  } catch { return false; }
}

// Remember only the exact source version we already copied. In particular,
// polling must not turn our own retained source into a trashable duplicate.
export function copiedSources(db: DatabaseSync, watcherId: number, targetId: number, scanner: ScanManager) {
  const read = db.prepare('SELECT revision, media_id FROM ingest_copied_sources WHERE watcher_id=? AND path_key=?');
  const write = db.prepare('INSERT OR REPLACE INTO ingest_copied_sources(watcher_id,path_key,revision,media_id) VALUES (?,?,?,?)');
  const seen = new Set<string>();
  const pathKey = (rel: string) => digest([targetId, rel]);
  const revision = (unit: StagedMediaUnit) => digest([unit.liveRelPath, ...unit.bound!.stats.map(fileRevision)]);
  const late: Array<{file: string; still: string; movie: string; key: string; revision: string; hashes: string}> = [];

  // A complete still or standalone movie may arrive hours before its other
  // half. Only extend our own unchanged copy in the same destination folder.
  // An occupied name, replaced source or curated movie gets normal import rules.
  async function completePair(unit: StagedMediaUnit, root: string, folder: string, verifyVolumes: () => void) {
    const bound = unit.bound;
    if (!bound || !unit.liveRelPath || !unit.liveAbsPath) return false;
    const paths = [unit.relPath, unit.liveRelPath];
    const parts = paths.map((rel, i) => {
      const saved = read.get(watcherId, pathKey(rel));
      return saved?.revision === digest([null, fileRevision(bound.stats[i])]) ? Number(saved.media_id) : 0;
    });
    if (Boolean(parts[0]) === Boolean(parts[1])) return false;
    const prior = parts[0] ? 0 : 1;
    const incoming = 1 - prior;
    const id = parts[prior];
    const names = paths.map(rel => path.posix.basename(rel));
    const destination = names.map(name => path.posix.join(folder, name));
    const sameCopy = db.prepare(`SELECT indexed_file_revision FROM media WHERE id=? AND library_id=? AND rel_path=?
      AND deleted_at IS NULL AND missing_since IS NULL AND live_split=0 AND live_photo_rel_path IS NULL`);
    const previous = () => sameCopy.get(id, targetId, destination[prior])?.indexed_file_revision;
    const indexed = previous();
    if (!indexed || (prior === 1 && !scanner.canAbsorbMovie(id))) return false;
    const dir = resolveSafeFolderDir(root, folder);
    const existing = path.join(dir, names[prior]);
    const file = path.join(dir, names[incoming]);
    const occupied = retainedFileLookup(db, new Set());
    if (occupied(file)) return false;
    const unindexed = await lstat(file, {bigint: true}).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (unindexed && (!unindexed.isFile() || unindexed.nlink !== 1n)) return false;
    const hashes = await Promise.all([unit.absPath, unit.liveAbsPath].map(async src => (await fileIdentity(src)).hash));
    if (await verifyMediaIdentity(db, id) !== hashes[prior]) return false;
    const check = () => {
      verifyVolumes();
      bound.check();
      if (previous() !== indexed || occupied(file) || (prior === 1 && !scanner.canAbsorbMovie(id)) ||
          getBlockingLockForFolder(db, targetId, folder)) throw new Error('实况照片的原有副本已变化，已保留来源');
    };
    const verifyBoth = async (hash: string) => {
      if (hash !== hashes[incoming] || fileRevision(await lstat(existing, {bigint:true})) !== indexed) {
        throw new Error('实况照片在配对期间发生变化，已保留来源');
      }
      check();
    };
    if (unindexed) {
      // A previous process can stop between the exclusive copy and the scan.
      // Reuse an exact match only, leaving all existing bytes untouched.
      const found = await fileIdentity(file);
      if (found.hash !== hashes[incoming] || fileRevision(found.stat) !== fileRevision(unindexed)) return false;
      await verifyBoth(found.hash);
    } else {
      const single = { ...bound, entries: [bound.entries[incoming]], stats: [bound.stats[incoming]] };
      await transferMediaFiles(single.entries[0], null, dir, names[incoming], 'copy',
        (_name, _live, copied) => verifyBoth(copied[0]), undefined, true, check, check, single);
    }
    late.push({file, still: destination[0], movie: destination[1], key: pathKey(unit.relPath),
      revision: revision(unit), hashes: hashes.join(':')});
    return true;
  }

  return {
    completePair,
    async reconcilePairs() {
      if (!late.length) return 0;
      await scanner.queueLibraryScan(targetId, {changedPaths: late.map(item => item.file)});
      const pair = db.prepare(`SELECT id FROM media WHERE library_id=? AND rel_path=? AND live_photo_rel_path=?
        AND deleted_at IS NULL AND missing_since IS NULL`);
      for (const item of late) {
        const id = Number(pair.get(targetId, item.still, item.movie)?.id);
        if (!id || await verifyMediaIdentity(db, id) !== item.hashes) {
          throw new Error('实况照片配对尚未确认，已保留来源文件，请重新扫描');
        }
        write.run(watcherId, item.key, item.revision, id);
      }
      return late.length;
    },
    has(unit: StagedMediaUnit) {
      const key = pathKey(unit.relPath);
      seen.add(key);
      return read.get(watcherId,key)?.revision === revision(unit);
    },
    remember: (unit: StagedMediaUnit, id: number) => write.run(watcherId, pathKey(unit.relPath), revision(unit), id),
    pruneMissing() {
      db.prepare(`DELETE FROM ingest_copied_sources WHERE watcher_id=?
        AND path_key NOT IN (SELECT value FROM json_each(?))`).run(watcherId, JSON.stringify([...seen]));
    },
  };
}
