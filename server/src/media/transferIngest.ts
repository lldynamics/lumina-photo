import { debugFallback } from '../services/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import { hasUnauthorizedLinkedMedia, recomputeOrganizedFlag } from '../db/queries.js';
import { recordTransfer } from '../transferHistory.js';
import { verifyMediaIdentity } from './dedup.js';
import { getBlockingLockForFolder, getFolderPrivacyState, listFolderPrivacyRules } from './folderPrivacy.js';
import { captureImportEntry, type ImportSource } from './importSource.js';
import type { StagedMediaUnit } from './importer.js';
import { fileIdentity } from './hash.js';
import { CLOCK_SKEW_MS, MAX_PROOF_MS, signTransfer, validTransfer } from '../../../mobile/nas/transferSigning.mjs';

export const TRANSFER_QUEUE = '.lumina-transfer';
export const TRANSFER_REQUEST_NAME_RE = /^([a-f0-9]{64})-([a-f0-9-]{36})\.json$/;
export const TRANSFER_PROOF_NAME_RE = /^proof-([a-f0-9-]{36})\.json$/;
const hashFormat = /^[0-9a-f]{64}$/;
const primary = new Set(['photo', 'video', 'live-photo']);
// A phone receipt has one original, but may publish several independently
// indexed resources. A Live Photo still and motion remain a single media unit.
const indexed = new Set([...primary, 'adjusted-photo', 'adjusted-video', 'raw-photo']);
const sidecars = new Set(['adjustment-data', 'sidecar', 'adjustment-base-photo',
  'adjustment-base-video', 'adjustment-base-paired-video']);

interface Resource { sha256: string; role: string; bytes: number }
interface Request {
  targetLabel: string;
  metadataOnly: boolean;
  receiptId: string;
  requestId: string;
  deviceId: string;
  deviceName: string;
  albumPaths: string[];
  favorite: boolean;
  backupVerified: boolean;
  syntheticOnly: boolean;
  resources: Resource[];
  exportedPaths: string[];
}
export interface IngestedUnit {
  mediaId: number;
  duplicate: boolean;
  bytes: number;
  contentKey?: string;
}

export function watchIgnored(sourcePath: string, file: string): boolean {
  const relative = path.relative(sourcePath, file);
  if (relative === TRANSFER_QUEUE) return false;
  if (path.dirname(relative) === TRANSFER_QUEUE) return !TRANSFER_REQUEST_NAME_RE.test(path.basename(file)) && !TRANSFER_PROOF_NAME_RE.test(path.basename(file));
  return /(^|[/\\])\./.test(relative);
}

export function targetFor(watcherId: number, targetId: number, targetFolder: string): string {
  return createHash('sha256').update(JSON.stringify([watcherId,targetId,targetFolder])).digest('hex');
}

function currentTarget(db: DatabaseSync, watcherId: number, targetId: number, req: Request): boolean {
  const row = db.prepare('SELECT target_folder_path FROM ingest_watchers WHERE id=? AND target_library_id=?')
    .get(watcherId,targetId);
  return !!row && req.targetLabel === targetFor(watcherId,targetId,String(row.target_folder_path ?? ''));
}

function validRequest(name: string, req: Request): boolean {
  const match = TRANSFER_REQUEST_NAME_RE.exec(name);
  return !!match && req?.receiptId === match[1] && req.requestId === match[2] &&
    typeof req.targetLabel === 'string' && hashFormat.test(req.targetLabel) &&
    typeof req.metadataOnly === 'boolean' && validTransfer('delivery',req) &&
    typeof req.deviceName === 'string' && typeof req.deviceId === 'string' &&
    Array.isArray(req.albumPaths) && req.albumPaths.length <= 256 &&
    req.albumPaths.every(x => typeof x === 'string' && x.length <= 1024 && x.split('/').length <= 16 &&
      x.split('/').every(y => y && y.length <= 120 && y !== '.' && y !== '..' && !/[\u0000-\u001f\u007f]/.test(y))) &&
    Array.isArray(req.resources) && req.resources.length > 0 && req.resources.length <= 8 &&
    req.resources.every(r => typeof r?.role === 'string' && hashFormat.test(r.sha256) && Number.isSafeInteger(r.bytes) && r.bytes > 0) &&
    req.resources.every(r => indexed.has(r.role) || sidecars.has(r.role) || r.role === 'live-video') &&
    req.resources.filter(r => primary.has(r.role)).length === 1 &&
    req.resources.filter(r => r.role === 'live-video').length === Number(req.resources.some(r => r.role === 'live-photo')) &&
    Array.isArray(req.exportedPaths) && req.exportedPaths.length === req.resources.length &&
    req.exportedPaths.every(x => typeof x === 'string' && x.split('/').every(y => y && !y.startsWith('.') && !y.includes('\\')));
}

// A fresh proof is only used to authorize automatic local space release.
// It never reimports files, changes albums or treats receiver storage as the
// gallery's current catalog. The device still separately checks its receipt
// and both independent copies. Exact live still/motion is one media unit.
function validProofGroup(value: unknown): value is Resource[] {
  if (!Array.isArray(value) || (value.length !== 1 && value.length !== 2) ||
      !value.every(r => r && typeof r.role === 'string' && typeof r.sha256 === 'string' && hashFormat.test(r.sha256) &&
        Number.isSafeInteger(r.bytes) && r.bytes > 0 && r.bytes <= 16 * 1024 ** 3)) return false;
  const roles = value.map(r => r.role).sort().join(',');
  return ['photo','video','live-photo,live-video'].includes(roles);
}

export async function answerTransferProof(
  db: DatabaseSync, source: ImportSource, watcherId: number, targetId: number,
  targetFolder: string, name: string, stillAllowed: () => boolean,
): Promise<boolean> {
  const match = TRANSFER_PROOF_NAME_RE.exec(name);
  if (!match || !stillAllowed()) return false;
  const queue = await source.withDirectory('', dir => lstat(path.join(dir, TRANSFER_QUEUE), { bigint:true }));
  if (!queue.isDirectory()) return false;
  source.rememberDirectory(TRANSFER_QUEUE, queue);
  let handled = false;
  await source.withDirectory(TRANSFER_QUEUE, async dir => {
    const file = path.join(dir,name);
    const st = await lstat(file,{bigint:true});
    if (!st.isFile() || st.nlink !== 1n || st.size > 256n * 1024n) return;
    const pinned = await source.pin(file,st);
    let bytes: Buffer;
    try { bytes = await readFile(pinned.path); } finally { await pinned.close(); }
    const req = JSON.parse(bytes.toString('utf8'));
    if (req?.requestId !== match[1] || !validTransfer('proof',req)) return;
    const expires = req.expiresAt + CLOCK_SKEW_MS;
    if (!Number.isSafeInteger(req.expiresAt) || expires <= Date.now() ||
        req.expiresAt > Date.now() + MAX_PROOF_MS + CLOCK_SKEW_MS) return;
    const requestDigest = createHash('sha256').update(JSON.stringify(req)).digest('hex');
    const expectedTarget = targetFor(watcherId,targetId,targetFolder);
    const probe = req.keys !== undefined;
    let binding: 'linked' | 'purged' | 'unavailable' = 'unavailable';
    if (probe) {
      // Used only to decide whether an explicit retry should publish files.
      // Never use this lightweight query as a deletion proof.
      if (!hashFormat.test(req.receiptId) || req.groups !== undefined ||
          !Array.isArray(req.keys) || !req.keys.length || req.keys.length > 8 ||
          !req.keys.every((k: unknown) => typeof k === 'string' && /^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(k))) return;
      if (req.targetLabel === expectedTarget && stillAllowed()) {
        const lookup = db.prepare(`SELECT m.deleted_at,m.missing_since,m.folder_path,m.library_id
          FROM transfer_ingest_bindings b JOIN media m ON m.id=b.media_id
          WHERE b.watcher_id=? AND b.receipt=? AND b.content_key=?`);
        binding = 'linked';
        for (const key of req.keys) {
          const row = lookup.get(watcherId,req.receiptId,key);
          if (!row) { binding = 'purged'; continue; }
          if (row.deleted_at || row.missing_since || Number(row.library_id) !== targetId ||
              getBlockingLockForFolder(db,targetId,String(row.folder_path))) {
            binding = 'unavailable';
            break;
          }
        }
      }
    } else if (!Array.isArray(req.groups) || req.groups.length < 1 || req.groups.length > 50 ||
        !req.groups.every(validProofGroup)) return;
    const lookup = db.prepare(`SELECT DISTINCT m.id,m.library_id,m.folder_path,m.rel_path,m.indexed_file_revision,
        m.full_hash,m.live_photo_rel_path,lf.motion_hash,lf.file_revision AS motion_revision,l.root_path,l.root_identity
      FROM media m JOIN transfer_ingest_bindings b ON b.media_id=m.id
      JOIN libraries l ON l.id=m.library_id LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
      WHERE b.watcher_id=? AND m.library_id=? AND b.content_key=? AND (m.full_hash=? OR m.full_hash IS NULL)
        AND m.file_size=? AND m.media_type=? AND m.deleted_at IS NULL AND m.missing_since IS NULL
        AND (CASE WHEN ? THEN m.live_photo_rel_path IS NOT NULL AND (lf.motion_hash=? OR lf.motion_hash IS NULL) AND m.live_photo_size=?
             ELSE m.live_photo_rel_path IS NULL END)`);
    const current = (group: Resource[]) => {
      const primary = group.find(r => r.role !== 'live-video')!;
      const motion = group.find(r => r.role === 'live-video');
      const key = primary.sha256 + (motion ? ':' + motion.sha256 : '');
      return {key, rows:lookup.all(watcherId,targetId,key,primary.sha256,primary.bytes,
        primary.role === 'video' ? 'video' : 'photo',Number(Boolean(motion)),motion?.sha256 ?? '',motion?.bytes ?? 0)
        .filter(row => !getFolderPrivacyState(listFolderPrivacyRules(db),targetId,String(row.folder_path)).effectiveExcluded)};
    };
    const results: (Record<string, unknown> | null)[] = [];
    for (const group of (req.groups ?? []) as Resource[][]) {
      let verified: Record<string, unknown> | null = null;
      if (req.targetLabel === expectedTarget && stillAllowed() && expires > Date.now()) {
        const {key,rows} = current(group);
        for (const row of rows) {
          if (!stillAllowed() || expires <= Date.now()) break;
          if (await verifyMediaIdentity(db,toNumber(row.id),undefined,undefined,key) !== key) continue;
          if (row.full_hash && (!row.live_photo_rel_path || row.motion_hash)) { verified = row; break; }
          // Legacy bindings can predate lazy hash completion. Only a proven,
          // now-persisted pair can be used for the final snapshot comparison.
          const refreshed = current(group).rows.find(now => now.full_hash &&
            (!now.live_photo_rel_path || now.motion_hash) &&
            Object.keys(row).every(k => row[k] === now[k] ||
              (row[k] === null && ['full_hash','motion_hash','motion_revision'].includes(k))));
          if (refreshed) { verified = refreshed; break; }
        }
      }
      results.push(verified);
    }
    if (expires <= Date.now()) return;
    const catalogVerified = results.map((row,index) => Boolean(row && stillAllowed() &&
      current(req.groups[index]).rows.some(now => Object.keys(row).every(k => row[k] === now[k]))));
    // Write only into the exact request inode we read. On receiver timeout or
    // replacement, never recreate a request or alter a foreign file.
    const fd = await open(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const now = await fd.stat({bigint:true});
      if (!now.isFile() || now.nlink !== 1n || now.dev !== st.dev || now.ino !== st.ino ||
          now.ctimeNs !== st.ctimeNs || now.size !== st.size || expires <= Date.now()) return;
      await fd.truncate(0);
      const result = probe ? {binding} : {catalogVerified};
      await fd.writeFile(JSON.stringify(signTransfer('proof-reply',{requestId:req.requestId, requestDigest, ...result})));
      await fd.sync();
      handled = true;
    } finally { await fd.close(); }
  });
  return handled;
}

interface PendingRequest {
  name: string;
  st: BigIntStats;
  digest: string;
  req: Request;
}

async function readPending(source: ImportSource, dir: string, name: string): Promise<PendingRequest | null> {
  const request = path.join(dir, name);
  const st = await lstat(request, { bigint: true }).catch(() => null);
  if (!st?.isFile() || st.nlink !== 1n || st.size > 256n * 1024n) return null;
  const pinned = await source.pin(request, st);
  let payload: Buffer;
  try { payload = await readFile(pinned.path); } finally { await pinned.close(); }
  let req: Request;
  try { req = JSON.parse(payload.toString('utf8')); } catch { return null; }
  if (!validRequest(name, req)) return null;
  return { name, st, digest: createHash('sha256').update(payload).digest('hex'), req };
}

async function acknowledge(acks: string, name: string, req: Request, ingestStatus: 'imported' | 'duplicate' | 'failed') {
  const {receiptId,requestId,targetLabel} = req;
  const temp = path.join(acks, '.' + randomUUID());
  try {
    const reply = signTransfer('ack',{receiptId,requestId,targetLabel,ingestStatus});
    await writeFile(temp, JSON.stringify(reply), {flag:'wx',mode:0o600,flush:true});
    await rename(temp, path.join(acks, name));
  } finally { await unlink(temp).catch(() => debugFallback('transferIngest.removeTransferAcknowledgement')); }
}

// A request arriving during a long scan must not fail simply because the
// importer took its snapshot first. Hold the whole resource set if one is young.
export async function pendingTransfers(source: ImportSource, young: Set<string>,
  watcherId: number, targetId: number, targetFolder: string) {
  const expectedTarget = targetFor(watcherId,targetId,targetFolder);
  const mismatched: PendingRequest[] = [];
  const pending = new Map<string, PendingRequest>();
  const paths = new Set<string>();
  const queue = await source.withDirectory('', dir =>
    lstat(path.join(dir, TRANSFER_QUEUE), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }));
  if (queue && !queue.isDirectory()) throw new Error('上传助手收件箱目录不可用');
  if (queue) {
    source.rememberDirectory(TRANSFER_QUEUE, queue);
    const fresh = new Set([...young].map(rel => rel.normalize('NFC')));
    await source.withDirectory(TRANSFER_QUEUE, async dir => {
      for (const name of await readdir(dir)) {
        if (!TRANSFER_REQUEST_NAME_RE.test(name)) continue;
        const request = await readPending(source, dir, name);
        if (!request) throw new Error('上传助手清单未通过验证，已暂停入库。请检查共享密钥与接收端版本');
        if (request.req.targetLabel !== expectedTarget) {
          mismatched.push(request);
          continue;
        }
        const items = request.req.exportedPaths;
        if (!request.req.metadataOnly && items.some(rel => fresh.has(rel.normalize('NFC')))) {
          for (const rel of items) {
            young.add(rel);
            young.add(rel.normalize('NFD'));
          }
          continue;
        }
        pending.set(name, request);
        for (const rel of items) paths.add(rel.normalize('NFC'));
      }
      if (pending.size || mismatched.length) {
        // Prepare the acknowledgement destination before a move can consume the originals.
        const acks = path.join(dir, 'acks');
        await mkdir(acks).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'EEXIST') throw err;
        });
        const stat = await lstat(acks, { bigint: true });
        if (!stat.isDirectory()) throw new Error('上传助手回执目录不可用，请检查收件箱中的 .lumina-transfer/acks');
        source.rememberDirectory(TRANSFER_QUEUE + '/acks', stat);
      }
    });
    if (mismatched.length) {
      // Keep the request as a barrier. Retiring it would allow the next scan
      // to pick up these files as ordinary inbox media in the wrong library.
      await source.withDirectory(TRANSFER_QUEUE + '/acks', async acks => {
        for (const {name,req} of mismatched) await acknowledge(acks,name,req,'failed');
      });
      throw new Error('手机备份目标与当前收件箱不符，已暂停入库并保留原件。请恢复原规则并核对接收端配置');
    }
  }
  return { pending, paths };
}

type Incoming = Awaited<ReturnType<typeof pendingTransfers>>;

// Bind only complete phone resources. In particular, do not consume a lone
// still if its motion track is arriving separately or was not paired.
export function phoneDelivery(db: DatabaseSync, watcherId: number, targetId: number, incoming: Incoming) {
  const byPath = new Map<string, PendingRequest[]>();
  const liveGroups = new Map<string, string>();
  const held = new Set<string>();
  for (const item of incoming.pending.values()) {
    if (item.req.metadataOnly) continue;
    const still = item.req.resources.findIndex(r => r.role === 'live-photo');
    for (const [index, path] of item.req.exportedPaths.entries()) {
      const role = item.req.resources[index].role;
      if (!indexed.has(role) && role !== 'live-video') continue;
      const key = path.normalize('NFC');
      if (role === 'live-photo' || role === 'live-video') {
        liveGroups.set(key, item.req.exportedPaths[still].normalize('NFC'));
      }
      const list = byPath.get(key) ?? [];
      list.push(item);
      byPath.set(key,list);
    }
  }
  const expected = new Map<string,string>();
  return {
    pairingGroup(rel: string) {
      const key = rel.normalize('NFC');
      return incoming.paths.has(key) ? liveGroups.get(key) ?? null : undefined;
    },
    async ready(unit: StagedMediaUnit, signal: AbortSignal) {
      const key = unit.relPath.normalize('NFC');
      const live = unit.liveRelPath?.normalize('NFC');
      const requests = new Set([...(byPath.get(key) ?? []), ...(live ? byPath.get(live) ?? [] : [])]);
      const hold = () => { for (const r of requests) held.add(r.name); return false; };
      let contentKey: string | undefined;
      for (const {req} of requests) {
        if (!currentTarget(db,watcherId,targetId,req)) return hold();
        const i = req.resources.findIndex((r,index) => indexed.has(r.role) && req.exportedPaths[index].normalize('NFC') === key);
        if (i < 0) return hold();
        const j = req.resources[i].role === 'live-photo' ? req.resources.findIndex(r => r.role === 'live-video') : -1;
        if (unit.stat.size !== req.resources[i].bytes ||
            live !== req.exportedPaths[j]?.normalize('NFC') || (j >= 0 && unit.liveSize !== req.resources[j].bytes)) return hold();
        const digest = req.resources[i].sha256 + (j < 0 ? '' : ':' + req.resources[j].sha256);
        if (contentKey && contentKey !== digest) return hold();
        contentKey = digest;
      }
      if (!contentKey) return false;
      const hash = (await fileIdentity(unit.absPath,false,signal)).hash;
      const motion = unit.liveAbsPath ? ':' + (await fileIdentity(unit.liveAbsPath,false,signal)).hash : '';
      if (hash + motion !== contentKey) return hold();
      expected.set(key,contentKey);
      return true;
    },
    // Called inside the same SQLite transaction as the media insert, before
    // fileTransfer is allowed to move either source.
    commit(unit: StagedMediaUnit, mediaId: number, duplicate: boolean, bytes: number, contentKey: string) {
      const rel = unit.relPath.normalize('NFC');
      if (expected.get(rel) !== contentKey) throw new Error('上传原件与回执不一致，已保留来源文件');
      for (const {req} of byPath.get(rel) ?? []) {
        // Bind exactly the validated unit in this media transaction. Other
        // originals/renders may not have been visited yet. The final receipt
        // still requires the complete, verified set after all commits.
        const matches = matchUnits(db,watcherId,targetId,req,new Map([[rel,{mediaId,duplicate,bytes,contentKey}]]),rel);
        if (!matches?.length) throw new Error('手机上传目标已变化，已保留来源文件');
        saveBindings(db,watcherId,req,matches);
        recordTransfer(db,{
          source:'iphone', watcherId, receiptId:req.receiptId, deviceId:req.deviceId, deviceName:req.deviceName,
          status:'partial', errorCount:0, ...receiptTotals(db, watcherId, req),
        });
      }
    },
    deferIncomplete(units: Map<string, IngestedUnit>) {
      // The manifest can be published before either half of a Live Photo.
      // An existing binding, however, can be a legitimate metadata-only update.
      const prior = db.prepare('SELECT content_key FROM transfer_ingest_bindings WHERE watcher_id=? AND receipt=?');
      for (const { name, req } of incoming.pending.values()) {
        if (req.metadataOnly) continue;
        const keys = new Set(req.resources.filter(r => indexed.has(r.role)).map(r => resourceKey(req,r)));
        const bound = prior.all(watcherId,req.receiptId).map(row => String(row.content_key));
        // A known receipt with conflicting content is a rejected update, not
        // a new delivery waiting for a file. Let completeTransferRequests fail it.
        if (bound.some(key => !keys.has(key))) continue;
        for (const [index, part] of req.resources.entries()) {
          if (!indexed.has(part.role)) continue;
          const rel = req.exportedPaths[index].normalize('NFC');
          if (!units.has(rel) && !bound.includes(resourceKey(req,part))) {
            held.add(name);
            break;
          }
        }
      }
      for (const name of held) incoming.pending.delete(name);
      return held.size;
    },
  };
}

// Keep phone albums separate from similarly named personal or shared collections.
// A partial selection may omit albums, so imports only add links and favorites.
function attachAlbums(db: DatabaseSync, watcherId: number, req: Request, ids: number[]) {
  const now = new Date().toISOString();
  const description = 'Lumina 上传助手 · 收件箱 ' + watcherId;
  const find = db.prepare('SELECT id FROM albums WHERE parent_id IS ? AND name=? AND description=? ORDER BY id LIMIT 1');
  const create = db.prepare('INSERT INTO albums (parent_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?)');
  const link = db.prepare('INSERT OR IGNORE INTO album_media (media_id,album_id,added_at) VALUES (?,?,?)');
  const assertWritable = (id: number) => {
    if (hasUnauthorizedLinkedMedia(db, 'album_media', 'album_id', [id], null) ||
        db.prepare("SELECT 1 FROM shares WHERE share_type='album' AND album_id=?").get(id)) {
      throw new Error('上传助手相册已共享或受限，请在图库中确认');
    }
  };
  const legacyRoot = req.albumPaths.length ? toNumber(db.prepare(`
    SELECT a.id FROM ingest_watchers w JOIN albums a ON a.id=w.legacy_album_root
    WHERE w.id=? AND a.parent_id IS NULL AND a.name='iPhone' AND a.description=?`).get(watcherId, description)?.id) || null : null;
  if (legacyRoot) assertWritable(legacyRoot);
  const touched = new Map<string, number>();
  for (const album of req.albumPaths) {
    let parent: number | null = legacyRoot;
    let key = '';
    for (const name of album.split('/')) {
      key += '/' + name;
      const hit = touched.get(key);
      if (hit) { parent = hit; continue; }
      const id: number = toNumber(find.get(parent, name, description)?.id) ||
        toNumber(create.run(parent, name, description, now, now).lastInsertRowid);
      assertWritable(id);
      parent = id;
      touched.set(key, parent);
    }
    for (const id of ids) link.run(id, parent, now);
    db.prepare('UPDATE albums SET updated_at=? WHERE id=?').run(now, parent);
  }
  if (req.favorite === true) {
    const favorite = db.prepare('UPDATE media SET is_favorite=1,updated_at=? WHERE id=? AND is_favorite=0');
    for (const id of ids) favorite.run(now, id);
  }
  if (req.albumPaths.length || req.favorite) recomputeOrganizedFlag(db, ids);
}

interface Match { id: number; duplicate: boolean; key: string; rel: string }

function saveBindings(db: DatabaseSync, watcherId: number, req: Request, matches: Match[]) {
  const bind = db.prepare(`INSERT OR REPLACE INTO transfer_ingest_bindings
    (watcher_id,receipt,content_key,media_id,duplicate,request_id) VALUES (?,?,?,?,?,?)`);
  for (const m of matches) bind.run(watcherId, req.receiptId, m.key, m.id, Number(m.duplicate),req.requestId);
}

function resourceKey(req: Request, part: Resource): string {
  if (part.role !== 'live-photo') return part.sha256;
  return part.sha256 + ':' + req.resources.find(r => r.role === 'live-video')!.sha256;
}

// History has one row per receipt, but counts actual library items. Include
// earlier commits on retry, coalesce identical resources and count Live once.
function receiptTotals(db: DatabaseSync, watcherId: number, req: Request) {
  const keys = req.resources.filter(part => indexed.has(part.role)).map(part => resourceKey(req, part));
  const rows = db.prepare(`SELECT MIN(b.duplicate) AS duplicate, m.file_size + COALESCE(m.live_photo_size,0) AS bytes
    FROM transfer_ingest_bindings b JOIN media m ON m.id=b.media_id
    WHERE b.watcher_id=? AND b.receipt=? AND b.content_key IN (SELECT value FROM json_each(?))
    GROUP BY m.id`).all(watcherId, req.receiptId, JSON.stringify(keys));
  const added = rows.filter(row => !row.duplicate);
  return { importedCount: added.length, duplicateCount: rows.length - added.length,
    bytes: added.reduce((sum, row) => sum + toNumber(row.bytes), 0) };
}

// A request may only refer to an exact match from this import or to an item
// previously tied to this receipt by this watcher. Never take a media ID from disk.
function matchUnits(
  db: DatabaseSync, watcherId: number, targetId: number, req: Request, units: Map<string, IngestedUnit>, committing?: string,
  allowUnhashedBinding = false,
): Match[] | null {
  if (!currentTarget(db,watcherId,targetId,req)) return null;
  const matches: Match[] = [];
  const motion = req.resources.find(r => r.role === 'live-video');
  for (const [i, part] of req.resources.entries()) {
    if (!indexed.has(part.role)) continue;
    const rel = req.exportedPaths[i].normalize('NFC');
    if (committing !== undefined && committing !== rel) continue;
    const unit = req.metadataOnly ? undefined : units.get(rel);
    const key = resourceKey(req,part);
    const prior = db.prepare(`SELECT media_id,duplicate,request_id FROM transfer_ingest_bindings
        WHERE watcher_id=? AND receipt=? AND content_key=?`).get(watcherId, req.receiptId, key);
    const id = unit?.mediaId ?? toNumber(prior?.media_id);
    if (!id) return null;
    const row = db.prepare(`SELECT m.library_id,m.folder_path,m.full_hash,m.file_size,m.live_photo_size,m.live_photo_rel_path,lf.motion_hash
       FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
       WHERE m.id=? AND m.deleted_at IS NULL AND m.missing_since IS NULL`).get(id);
    if (!row || toNumber(row.library_id) !== targetId ||
        getBlockingLockForFolder(db, targetId, String(row.folder_path))) return null;
    const mayVerify = allowUnhashedBinding && !unit && !!prior;
    if ((unit && unit.contentKey !== key) || toNumber(row.file_size) !== part.bytes ||
        (row.full_hash !== part.sha256 && !(mayVerify && row.full_hash === null)) ||
        Boolean(row.live_photo_rel_path) !== (part.role === 'live-photo') ||
        (part.role === 'live-photo' && (toNumber(row.live_photo_size) !== motion!.bytes ||
          (row.motion_hash !== motion!.sha256 && !(mayVerify && row.motion_hash === null))))) return null;
    const sameAttempt = prior?.request_id === req.requestId && toNumber(prior.media_id) === id;
    matches.push({ id, duplicate: sameAttempt ? !!prior.duplicate : unit?.duplicate ?? !!prior?.duplicate, key, rel });
  }
  return matches.length ? matches : null;
}

export async function completeTransferRequests(
  db: DatabaseSync, source: ImportSource, watcherId: number, targetId: number,
  units: Map<string, IngestedUnit>, incoming: Awaited<ReturnType<typeof pendingTransfers>>,
) {
  const stats = { imported: 0, duplicates: 0, bytes: 0, failed: 0, linked: 0 };
  if (!incoming.pending.size) return stats;
  await source.withDirectory(TRANSFER_QUEUE, async dir => {
    const seen = new Set<string>();
    await source.withDirectory(TRANSFER_QUEUE + '/acks', async acks => {
      for (const { name, st, digest, req } of incoming.pending.values()) {
        const request = path.join(dir, name);
        let matches = matchUnits(db, watcherId, targetId, req, units, undefined, true);
        const previous = matches?.filter(m => req.metadataOnly || !units.has(m.rel));
        if (previous?.length) {
          // A receipt binding can outlive a file removed or replaced outside the app.
          // Check the actual bytes, then recheck the bindings and folder scope after I/O.
          for (const match of previous) {
            if (await verifyMediaIdentity(db, match.id, undefined, undefined, match.key) !== match.key) {
              matches = null;
              break;
            }
          }
          if (matches) {
            const current = matchUnits(db, watcherId, targetId, req, units);
            if (!current || matches.some((m, i) => current[i]?.id !== m.id)) matches = null;
          }
        }
        let ingestStatus: 'imported' | 'duplicate' | 'failed' = 'failed';
        if (matches) {
          try {
            // The import has already committed and may have moved the originals.
            // Keep its verified bindings even if a later album assignment fails.
            withTransaction(db, () => saveBindings(db,watcherId,req,matches!));
            withTransaction(db, () => attachAlbums(db, watcherId, req, matches.map(m => m.id)));
            ingestStatus = matches.every(m => m.duplicate) ? 'duplicate' : 'imported';
            stats.linked++;
          } catch (error) {
            console.warn('[auto-ingest] Failed to save transfer album links', (error as Error).message);
          }
        }
        if (ingestStatus === 'failed') stats.failed++;
        for (const match of matches ?? []) {
          const current = units.get(match.rel);
          if (!current || seen.has(match.rel)) continue;
          seen.add(match.rel);
          if (current.duplicate) stats.duplicates++;
          else { stats.imported++; stats.bytes += current.bytes; }
        }
        const { receiptId } = req;
        await acknowledge(acks,name,req,ingestStatus);
        if (!currentTarget(db,watcherId,targetId,req)) throw new Error('上传助手目标已变化，已保留原件与清单');
        recordTransfer(db, {
          source: 'iphone', watcherId, receiptId, deviceId: req.deviceId, deviceName: req.deviceName || 'iPhone',
          status: ingestStatus === 'failed' ? 'failed' : 'success',
          ...receiptTotals(db, watcherId, req), errorCount: Number(ingestStatus === 'failed'),
          backupVerified: req.syntheticOnly === false && req.backupVerified === true,
        });
        // Only retire the exact request just read, never a replacement or a symlink.
        await captureImportEntry(source, request, st, digest, file => unlink(file));
      }
    });
  });
  return stats;
}
