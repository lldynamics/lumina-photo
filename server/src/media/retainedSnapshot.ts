import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { verifyMediaIdentity } from './dedup.js';
import { fileIdentity, fileRevision, computeQuickHash } from './hash.js';
import { assertRealPathInsideRoot } from './osTrash.js';

// A directory mtime doesn't cover writes through a descriptor opened before
// the move. Include every descendant, its revision, and the actual bytes.
export async function retainedSnapshot(db: DatabaseSync, root: string, directory: string) {
  const edit = path.basename(path.dirname(directory)) === '.lumina-originals';
  const digest = createHash('sha256');
  let bytes = 0;
  const rotationLinks = new Map<string,string>();
  const rotationHashes = new Set<string>();
  const candidates = db.prepare(`SELECT id FROM media WHERE full_hash=? AND deleted_at IS NULL AND missing_since IS NULL
    UNION ALL SELECT m.id FROM live_fingerprints lf JOIN media m ON m.id=lf.media_id
    WHERE lf.motion_hash=? AND m.deleted_at IS NULL AND m.missing_since IS NULL`);
  const quick = db.prepare(`SELECT id FROM media WHERE full_hash IS NULL AND file_size=? AND quick_hash=?
    AND deleted_at IS NULL AND missing_since IS NULL`);
  async function hasCopy(file: string, size: number, hash: string) {
    for (const row of candidates.all(hash,hash)) {
      if ((await verifyMediaIdentity(db,toNumber(row.id)))?.split(':').includes(hash)) return true;
    }
    for (const row of quick.all(size,await computeQuickHash(file,size))) {
      if ((await verifyMediaIdentity(db,toNumber(row.id)))?.split(':').includes(hash)) return true;
    }
    return false;
  }
  async function visit(file: string, depth: number): Promise<boolean> {
    if (depth > 64) return false;
    assertRealPathInsideRoot(root,file,false);
    const st = await fs.lstat(file,{bigint:true});
    const revision = fileRevision(st);
    digest.update(JSON.stringify([path.relative(directory,file),revision]));
    if (st.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) {
        if (!await visit(path.join(file,name),depth + 1)) return false;
      }
    } else {
      if (!st.isFile()) return false;
      // photoEditor deliberately keeps these two names for the same inode.
      // Do not admit a link to any object outside this revision directory.
      if (st.nlink !== 1n) {
        const name = path.basename(file);
        if (!edit || depth !== 1 || st.nlink !== 2n ||
            !['.live-original','.displaced-original'].includes(name)) return false;
        rotationLinks.set(name,revision);
      }
      const {hash,stat} = await fileIdentity(file);
      if (revision !== fileRevision(stat)) return false;
      // Registered intermediate edits intentionally differ from the current
      // master. Ordinary move backups must have a separate online copy.
      if (!edit && !await hasCopy(file,Number(st.size),hash)) return false;
      digest.update(hash);
      if (edit && path.basename(directory).startsWith('rotation-')) rotationHashes.add(hash);
      if (st.nlink === 1n || rotationLinks.size === 1) bytes += Number(st.size);
    }
    return fileRevision(await fs.lstat(file,{bigint:true})) === revision;
  }
  if (!await visit(directory,0)) return null;
  if (rotationLinks.size && (rotationLinks.size !== 2 || new Set(rotationLinks.values()).size !== 1)) return null;
  if (rotationHashes.size > 1) return null;
  return {bytes, fingerprint:digest.digest('hex')};
}
