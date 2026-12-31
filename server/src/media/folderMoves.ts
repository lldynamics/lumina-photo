import {
  invalidateFolderTreeCache,
  sanitizeFolderSegment,
  resolveSafeFolderDir,
  getLibraryRow,
  clearDeletedFoldersForActiveWrite,
  pathSql,
  subtreeSql,
} from './folderState.js';
import { debugFallback } from '../services/logger.js';
import { indexedSourceHash, snapshotPrimaryHash } from '../db/restoreIdentity.js';
import { mobileMoveBinder } from '../db/mobileVersion.js';
import { filesystemCaseFold, privacyExactPath, replaceFolderPrefix } from '../db/privacyCaseFold.js';
import { fileIdentity, fileMtimeMs, fileRevision } from './hash.js';
import { folderMoveJournal } from './folderMoveRecovery.js';
import { retainedFileLookup, rootAvailable } from './libraryRoots.js';
import { moveDirectoryAndRecord, transferMediaFiles } from './fileTransfer.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { cloneMediaRow, recomputeOrganizedFlag, syncMediaFts, syncMediaFtsBatch } from '../db/queries.js';
import type { MoveToFolderResult } from '../types.js';
import { directLibraryFolderPath } from './folderPrivacy.js';
import { classifyFile } from './formats.js';
import { computeQuickHash } from './hash.js';
import { resolveSafeMediaPath, sharedFolderIdentity } from './osTrash.js';
import { FolderOperationError } from './folderPath.js';
import type { ScanManager } from './scanner.js';

export async function renameFolderAlbum(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryId: number,
  folderPathRaw: string,
  newNameRaw: string,
  checkAccess?: (source: string, target: string) => void,
): Promise<{ folderPath: string }> {
  const lib = getLibraryRow(db, libraryId);
  const source = directLibraryFolderPath(lib.rootPath, folderPathRaw);
  if (!source) throw new FolderOperationError('不能重命名图库根目录', 400);
  const dir = path.posix.dirname(source);
  const cleanName = sanitizeFolderSegment(newNameRaw);
  const target = dir === '.' ? cleanName : `${dir}/${cleanName}`;
  await relocateFolder(db, scanner, libraryId, source, libraryId, target, checkAccess);
  return { folderPath: target };
}

export async function moveFolderAlbum(
  db: DatabaseSync, scanner: ScanManager, libraryId: number, folderPathRaw: string,
  targetLibraryId: number, targetParentPathRaw: string,
  checkAccess?: (source: string, target: string) => void,
  onMovedIds?: (ids: number[]) => void,
): Promise<{ libraryId: number; folderPath: string }> {
  const srcLib = getLibraryRow(db, libraryId);
  const dstLib = getLibraryRow(db, targetLibraryId);
  const source = directLibraryFolderPath(srcLib.rootPath, folderPathRaw);
  if (!source) throw new FolderOperationError('不能移动图库根目录', 400);
  const parent = targetParentPathRaw
    ? directLibraryFolderPath(dstLib.rootPath, targetParentPathRaw)
    : '';
  const target = parent
    ? `${parent}/${path.posix.basename(source)}`
    : path.posix.basename(source);
  await relocateFolder(db, scanner, libraryId, source, targetLibraryId, target, checkAccess, onMovedIds);
  return { libraryId: targetLibraryId, folderPath: target };
}

async function relocateFolder(
  db: DatabaseSync, scanner: ScanManager, sourceId: number, sourceRaw: string, targetId: number, target: string,
  checkAccess?: (source: string, target: string) => void,
  onMovedIds?: (ids: number[]) => void,
) {
  const from = getLibraryRow(db, sourceId), to = getLibraryRow(db, targetId);
  const source = directLibraryFolderPath(from.rootPath, sourceRaw);
  const assertAccess = () => checkAccess?.(source, target);
  assertAccess();
  if (sourceId === targetId && source === target) return;
  const src = resolveSafeFolderDir(from.rootPath, source), dest = resolveSafeFolderDir(to.rootPath, target);
  scanner.assertFolderOutsideAppStorage(src);
  scanner.assertFolderOutsideAppStorage(dest);
  const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!srcStat?.isDirectory()) throw new FolderOperationError('源相册文件夹不存在', 404);
  const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  const isCaseOnlyRename = Boolean(
    sourceId === targetId &&
      source !== target &&
      filesystemCaseFold(source) === filesystemCaseFold(target) &&
      destStat &&
      destStat.dev === srcStat.dev &&
      destStat.ino === srcStat.ino,
  );
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!isCaseOnlyRename && within(src, dest)) throw new FolderOperationError('不能将相册移动到自身或子相册下', 400);
  for (const lib of db.prepare('SELECT id, root_path FROM libraries').all()) {
    const root = String(lib.root_path);
    const canonical = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root);
    for (const [id, dir] of [[sourceId, src], [targetId, dest]] as const) {
      if (Number(lib.id) !== id && (within(canonical, dir) || within(dir, canonical)))
        throw new FolderOperationError('目录与另一个已登记图库重叠，已保留原位置', 409);
    }
  }
  // Include offline media, custom covers, privacy rules, folder shares and pending deleted folders.
  const checkCond = subtreeSql(pathSql(to.rootPath));
  const reserved = db.prepare(`SELECT 1 FROM media WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM folder_covers WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM folder_privacy WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM shares WHERE share_type='folder' AND library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM deleted_folders WHERE library_id=? AND ${checkCond} LIMIT 1`);
  const checkTarget = () => {
    if (isCaseOnlyRename) return;
    if (reserved.get(targetId,target,target,targetId,target,target,targetId,target,target,targetId,target,target,targetId,target,target))
      throw new FolderOperationError('目标文件夹仍有图库记录，请选择其他名称', 409);
  };
  checkTarget();
  const fold = pathSql(from.rootPath);
  const normalize = fold === 'lumina_path_fold' ? filesystemCaseFold : privacyExactPath;
  const srcMatchCond = subtreeSql(fold);
  const copied = new Map<string, { key: string; revision: string; mtime: number; hash?: string }>();
  const originalDirs = new Set<string>();
  const journal = folderMoveJournal(db, src, dest, sourceId, targetId, (rel, st, hash) => {
    // Reuse the verified target inventory instead of rereading a large tree
    // synchronously in the catalog transaction.
    copied.set(normalize(rel), { key: `${st.dev}:${st.ino}`, revision: fileRevision(st), mtime: Math.round(fileMtimeMs(st)), hash });
  });
  const copiedHashes: Array<{ id: number; relPath: string; quickHash: string; mtime: number; hash: string }> = [];
  const captureSourceHashes = async () => {
    const originals = db.prepare(`SELECT m.*,l.root_path,l.root_identity FROM media m JOIN libraries l ON l.id=m.library_id
      WHERE library_id=? AND ${srcMatchCond} AND deleted_at IS NULL AND full_hash IS NULL
      AND quick_hash IS NOT NULL`).all(sourceId, source, source);
    const dirs = db.prepare(`SELECT rel_dir,revision FROM superseded_edits WHERE library_id=? AND ${subtreeSql(fold,'rel_dir')}`)
      .all(sourceId,source,source);
    for (const dir of dirs) {
      const entry = await fsPromises.lstat(resolveSafeMediaPath(from.rootPath, String(dir.rel_dir)), { bigint: true }).catch(() => null);
      if (entry?.isDirectory() && fileRevision(entry) === dir.revision) originalDirs.add(String(dir.rel_dir));
    }
    for (const row of originals) {
      const hash = await snapshotPrimaryHash(row);
      if (hash) copiedHashes.push({ id: toNumber(row.id), relPath: String(row.rel_path),
        quickHash: String(row.quick_hash), mtime: toNumber(row.mtime_ms), hash });
    }
  };
  await scanner.withWatchSuppressed([sourceId, targetId], () => moveDirectoryAndRecord(src, dest, (copiedFrom) => {
    withTransaction(db, () => {
      assertAccess();
      checkTarget();
      if (copiedHashes.length) {
        const remember = db.prepare(`UPDATE media SET full_hash=? WHERE id=? AND library_id=? AND rel_path=?
          AND mtime_ms=? AND quick_hash=? AND full_hash IS NULL`);
        for (const row of copiedHashes) remember.run(row.hash, row.id, sourceId, row.relPath, row.mtime, row.quickHash);
      }
      const ids = db.prepare(`SELECT id FROM media WHERE library_id=? AND ${srcMatchCond}`)
        .all(sourceId, source, source).map(row => toNumber(row.id));
      const now = new Date().toISOString();
      const prefix = source + '/';
      if (copiedFrom) {
        const media = db.prepare(`SELECT m.id,m.rel_path,m.full_hash,m.live_photo_rel_path,lf.motion_hash
          FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
          WHERE m.library_id=? AND ${srcMatchCond}`).all(sourceId,source,source);
        const refresh = db.prepare('UPDATE media SET indexed_file_key=?,indexed_file_revision=?,mtime_ms=COALESCE(?,mtime_ms) WHERE id=?');
        const refreshLive = db.prepare('UPDATE live_fingerprints SET mtime_ms=COALESCE(?,mtime_ms),file_revision=? WHERE media_id=?');
        const bindMobile = mobileMoveBinder(db);
        for (const row of media) {
          const destination = copied.get(normalize(replaceFolderPrefix(String(row.rel_path), '', source)));
          const verified = destination?.hash && destination.hash === row.full_hash ? destination : undefined;
          const liveDest = row.live_photo_rel_path ? copied.get(normalize(replaceFolderPrefix(String(row.live_photo_rel_path), '', source))) : undefined;
          const liveVerified = liveDest?.hash && liveDest.hash === row.motion_hash ? liveDest : undefined;
          const restoreMobile = bindMobile(toNumber(row.id),verified?.hash,liveVerified?.hash);
          refresh.run(verified?.key ?? null, verified?.revision ?? null, verified?.mtime ?? null, row.id);
          if (row.live_photo_rel_path && row.motion_hash) {
            refreshLive.run(liveVerified?.mtime ?? null, liveVerified?.revision ?? null, row.id);
          }
          restoreMobile?.();
        }
        const updateDir = db.prepare('UPDATE superseded_edits SET revision=? WHERE library_id=? AND rel_dir=?');
        for (const dir of originalDirs) {
          const destination = copied.get(normalize(replaceFolderPrefix(dir, '', source)));
          if (destination && !destination.hash) updateDir.run(destination.revision, sourceId, dir);
        }
      }
      const livePrefixExpr = `instr(${fold}(live_photo_rel_path), ${fold}(?))=1`;
      db.prepare(`UPDATE media SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?),
        rel_path=lumina_replace_folder_prefix(rel_path,?,?),
        live_photo_rel_path=CASE WHEN ${livePrefixExpr} THEN lumina_replace_folder_prefix(live_photo_rel_path,?,?)
          ELSE live_photo_rel_path END, updated_at=? WHERE library_id=? AND ${srcMatchCond}`)
        .run(targetId,target,source,target,source,prefix,target,source,now,sourceId,source,source);
      const originalPrefix = `instr(${fold}(backup_rel_path), ${fold}(?))=1`;
      db.prepare(`UPDATE superseded_edits SET library_id=?,rel_dir=lumina_replace_folder_prefix(rel_dir,?,?)
        WHERE library_id=? AND ${subtreeSql(fold,'rel_dir')}`).run(targetId,target,source,sourceId,source,source);
      db.prepare(`UPDATE edit_originals SET backup_library_id=?, backup_rel_path=lumina_replace_folder_prefix(backup_rel_path,?,?)
        WHERE backup_library_id=? AND ${originalPrefix}`).run(targetId, target, source, sourceId, prefix);
      db.prepare(`UPDATE folder_covers SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?), updated_at=?
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,now,sourceId,source,source);
      db.prepare(`UPDATE folder_privacy SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?), updated_at=?
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,now,sourceId,source,source);
      if (copiedFrom) {
        // Cross-volume moves create new inodes. Only transfer a grant when its
        // saved identity matches the original parked by the move journal.
        const shares = db.prepare(`SELECT id, folder_path, folder_identity FROM shares
          WHERE share_type='folder' AND library_id=? AND ${srcMatchCond}`).all(sourceId, source, source);
        const update = db.prepare('UPDATE shares SET folder_identity=? WHERE id=?');
        for (const share of shares) {
          const nested = replaceFolderPrefix(String(share.folder_path), '', source);
          const oldIdentity = sharedFolderIdentity(copiedFrom, nested);
          const newIdentity = oldIdentity && oldIdentity === share.folder_identity
            ? sharedFolderIdentity(dest, nested) : null;
          update.run(newIdentity, share.id);
        }
      }
      db.prepare(`UPDATE shares SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?)
        WHERE share_type='folder' AND library_id=? AND ${srcMatchCond}`).run(targetId,target,source,sourceId,source,source);
      db.prepare(`UPDATE deleted_folders SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?)
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,sourceId,source,source);
      const ingestTargetCond = subtreeSql(fold,'target_folder_path');
      db.prepare(`UPDATE ingest_watchers SET target_library_id=?, target_folder_path=lumina_replace_folder_prefix(target_folder_path,?,?), updated_at=?
        WHERE target_library_id=? AND ${ingestTargetCond}`).run(targetId,target,source,now,sourceId,source,source);
      if (!isCaseOnlyRename) {
        clearDeletedFoldersForActiveWrite(db, targetId, target);
      }
      syncMediaFtsBatch(db, ids);
      journal.commit();
      onMovedIds?.(ids);
    });
  }, journal, captureSourceHashes, assertAccess)).catch(error => {
    if (error.code === 'EEXIST') throw new FolderOperationError('目标文件夹已存在', 409);
    throw error;
  });
  invalidateFolderTreeCache(from.rootPath);
  invalidateFolderTreeCache(to.rootPath);
}

export async function moveOrCopyMediaToFolder(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  mediaIds: number[],
  targetLibraryId: number,
  targetFolderPathRaw: string,
  mode: 'move' | 'copy',
  assertDestination?: (folderPath: string) => void,
  assertSource?: (id: number) => void,
  markOrganized = false,
  personalOwner?: number,
): Promise<MoveToFolderResult> {
  const uniqueIds = Array.from(
    new Set(mediaIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (uniqueIds.length === 0) {
    throw new FolderOperationError('请至少选择一张照片或视频', 400);
  }

  const dstLib = getLibraryRow(db, targetLibraryId);
  const targetFolderPath = targetFolderPathRaw
    ? directLibraryFolderPath(dstLib.rootPath, targetFolderPathRaw)
    : '';
  const destDir = resolveSafeFolderDir(dstLib.rootPath, targetFolderPath);
  assertDestination?.(targetFolderPath);
  await fsPromises.mkdir(destDir, { recursive: true });

  const rows = db
    .prepare(
      `
      SELECT m.*, l.root_path, l.root_identity
      FROM media m
      JOIN libraries l ON l.id = m.library_id
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL
      `,
    )
    .all(JSON.stringify(uniqueIds));

  const involvedLibs = new Set<number>([targetLibraryId]);
  const involvedRoots = new Set<string>([dstLib.rootPath]);
  for (const r of rows) {
    involvedLibs.add(toNumber(r.library_id));
    involvedRoots.add(String(r.root_path));
  }

  const destinationReserved = retainedFileLookup(db, new Set());
  const currentId = new Set<number>();
  const referencedElsewhere = retainedFileLookup(db, currentId);
  let movedCount = 0;
  let copiedCount = 0;
  let skippedCount = 0;
  const errors: string[] = [];

  const updateMovedStmt = db.prepare(`
    UPDATE media
    SET library_id = ?, folder_path = ?, rel_path = ?, filename = ?,
        mtime_ms = ?, full_hash = ?, indexed_file_key = ?, indexed_file_revision = ?, live_photo_rel_path = ?, missing_since = NULL, updated_at = ?
    WHERE id = ? AND library_id = ? AND rel_path = ? AND deleted_at IS NULL
  `);

  await scanner.withWatchSuppressed(Array.from(involvedLibs), async () => {
    for (const row of rows) {
      const id = toNumber(row.id);
      const srcLibId = toNumber(row.library_id);
      const srcFolder = String(row.folder_path);
      const srcFilename = String(row.filename);
      const srcRoot = String(row.root_path);
      const srcRel = String(row.rel_path);
      const liveRel =
        row.live_photo_rel_path === null
          ? null
          : String(row.live_photo_rel_path);

      if (
        mode === 'move' &&
        srcLibId === targetLibraryId &&
        srcFolder === targetFolderPath
      ) {
        skippedCount++;
        continue;
      }

      try {
        const checkAccess = () => {
          assertDestination?.(targetFolderPath);
          assertSource?.(id);
          if (!db.prepare(`SELECT 1 FROM media WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL
            AND indexed_file_revision IS ? AND live_photo_rel_path IS ?`)
            .get(id, srcLibId, srcRel, row.indexed_file_revision ?? null, liveRel)) throw new FolderOperationError('来源已变化，请刷新后重试', 409);
        };
        checkAccess();
        if (!rootAvailable(dstLib.rootPath, dstLib.rootIdentity)) throw new Error('目标图库原磁盘未连接');
        if (!rootAvailable(srcRoot, row.root_identity)) throw new Error('来源图库原磁盘未连接');
        const srcAbs = resolveSafeMediaPath(srcRoot, srcRel);
        if (!fs.existsSync(srcAbs)) {
          errors.push(`原文件不存在: ${srcFilename}`);
          continue;
        }

        const liveSrcAbs = liveRel
          ? resolveSafeMediaPath(srcRoot, liveRel)
          : null;
        currentId.clear();
        currentId.add(id);
        if (mode === 'move' && [srcAbs, liveSrcAbs].some(file => file && referencedElsewhere(fs.realpathSync(file)))) {
          throw new Error('原文件仍由其他索引引用，可复制到目标文件夹');
        }
        const indexedHash = await indexedSourceHash(row);
        if (!indexedHash) throw new Error('原片内容已变化，请重新扫描');
        // Check a stale revision before staging a copy, then verify the actual transferred bytes too.
        if (row.full_hash && fileRevision(await fsPromises.stat(srcAbs, { bigint: true })) !== row.indexed_file_revision &&
            (await fileIdentity(srcAbs)).hash !== indexedHash) throw new Error('原片内容已变化，请重新扫描');
        const motion = liveSrcAbs ? db.prepare('SELECT motion_hash,file_revision FROM live_fingerprints WHERE media_id=?').get(id) : undefined;
        const motionHash = motion?.motion_hash;
        if (liveSrcAbs && (!motionHash || (fileRevision(await fsPromises.stat(liveSrcAbs, { bigint: true })) !== motion?.file_revision &&
            (await fileIdentity(liveSrcAbs)).hash !== motionHash))) throw new Error('实况视频内容已变化，请重新扫描');
        await transferMediaFiles(srcAbs, liveSrcAbs, destDir, srcFilename, mode, async (primaryFilename, liveFilename, verifiedHashes) => {
          if (!rootAvailable(dstLib.rootPath, dstLib.rootIdentity) || !rootAvailable(srcRoot, row.root_identity)) {
            throw new Error('图库磁盘已更换');
          }
          if (indexedHash !== verifiedHashes[0]) throw new Error('原片内容已变化，请重新扫描');
          if (motionHash && verifiedHashes[1] !== motionHash) throw new Error('实况视频内容已变化，请重新扫描');
          const destAbs = path.join(destDir, primaryFilename);
          const nextRelPath = targetFolderPath
            ? `${targetFolderPath}/${primaryFilename}`
            : primaryFilename;

          const liveDestAbs = liveFilename
            ? path.join(destDir, liveFilename)
            : null;
          const nextLiveRelPath = liveFilename
            ? targetFolderPath
              ? `${targetFolderPath}/${liveFilename}`
              : liveFilename
            : null;

          if (mode === 'move') {
            const destStat = await fsPromises.stat(destAbs, { bigint: true });
            const destRevision = fileRevision(destStat);
            const destMtimeMs = Math.round(fileMtimeMs(destStat));
            const liveStat =
              liveDestAbs && fs.existsSync(liveDestAbs)
                ? await fsPromises.stat(liveDestAbs, { bigint: true })
                : null;
            const nowIso = new Date().toISOString();
            withTransaction(db, () => {
              checkAccess();
              const restoreMobile = mobileMoveBinder(db)(id,indexedHash,verifiedHashes[1]);
              const update = updateMovedStmt.run(
                targetLibraryId,
                targetFolderPath,
                nextRelPath,
                primaryFilename,
                destMtimeMs,
                indexedHash,
                `${destStat.dev}:${destStat.ino}`,
                destRevision,
                nextLiveRelPath,
                nowIso,
                id, srcLibId, srcRel,
              );
              if (update.changes !== 1) throw new Error('来源已变化，请刷新后重试');
              if (liveStat && verifiedHashes[1]) {
                db.prepare(
                  'INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms, file_revision) VALUES (?, ?, ?, ?)',
                ).run(id, verifiedHashes[1], fileMtimeMs(liveStat), fileRevision(liveStat));
              }
              if (markOrganized) {
                db.prepare('UPDATE media SET manual_organized = 1 WHERE id = ?').run(id);
                recomputeOrganizedFlag(db, [id]);
              }
              restoreMobile?.();
              clearDeletedFoldersForActiveWrite(db, targetLibraryId, targetFolderPath);
              syncMediaFts(db, id);
            });
          } else {
            const destStat = await fsPromises.stat(destAbs, { bigint: true });
            const destFileSize = Number(destStat.size);
            const destMtimeMs = Math.round(fileMtimeMs(destStat));
            const destFileKey = `${destStat.dev}:${destStat.ino}`;
            const destRevision = fileRevision(destStat);
            const liveStat =
              liveDestAbs && fs.existsSync(liveDestAbs)
                ? await fsPromises.stat(liveDestAbs, { bigint: true })
                : null;
            const liveSize = liveStat ? Number(liveStat.size) : null;
            const quickHash = await computeQuickHash(destAbs, destFileSize);
            const fullHash = verifiedHashes[0];
            const classified = classifyFile(primaryFilename);
            const nowIso = new Date().toISOString();

            withTransaction(db, () => {
              checkAccess();
              const newId = cloneMediaRow(
                db,
                row,
                {
                  libraryId: targetLibraryId,
                  relPath: nextRelPath,
                  folderPath: targetFolderPath,
                  filename: primaryFilename,
                  mimeType: classified?.mimeType ?? String(row.mime_type),
                  fileSize: destFileSize,
                  mtimeMs: destMtimeMs,
                  quickHash,
                  fullHash,
                  indexedFileKey: destFileKey,
                  indexedFileRevision: destRevision,
                  livePhotoRelPath: nextLiveRelPath,
                  livePhotoSize: liveSize,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                { copyTagsFromId: id, personalOwner },
              );
              if (liveStat && verifiedHashes[1]) {
                db.prepare(
                  'INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms, file_revision) VALUES (?, ?, ?, ?)',
                ).run(newId, verifiedHashes[1], fileMtimeMs(liveStat), fileRevision(liveStat));
              }
              clearDeletedFoldersForActiveWrite(db, targetLibraryId, targetFolderPath);
              recomputeOrganizedFlag(db, [newId]);
              syncMediaFts(db, newId);
            });
          }
        }, destinationReserved, false, checkAccess);
        if (mode === 'move') movedCount++;
        else copiedCount++;
      } catch (err) {
        errors.push(`${srcFilename}: ${(err as Error).message}`);
      }
    }
  });

  for (const r of involvedRoots) {
    invalidateFolderTreeCache(r);
  }

  if (copiedCount > 0) {
    scanner.processPendingThumbnails().catch(() => debugFallback('folderAlbums.scheduleThumbnails'));
  }

  void cfg;
  return { movedCount, copiedCount, skippedCount, errors };
}
