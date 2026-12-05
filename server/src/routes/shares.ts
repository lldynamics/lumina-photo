import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { ZipArchive } from 'archiver';
import QRCode from 'qrcode';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildAllowedLibraryCondition,
  getDescendantAlbumIds,
  getOnlineMediaFilePaths,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
} from '../db/queries.js';
import { once } from 'node:events';
import { appendZipBuffer, appendZipFile, ZipEntryNames } from '../media/zipEntries.js';
import { normalizeFolderPath } from '../media/folderAlbums.js';
import {
  buildPrivacySqlCondition,
  canonicalizeLibraryFolderPathById,
  filterUnlockedMediaIds,
  getUnlockedFolderKeys,
  isFolderTreeLockedForMutation,
} from '../media/folderPrivacy.js';
import {
  ensureLargePreview,
  generateSmallThumbAndHash,
  getSmallThumbPath,
  renderPrivacyStrippedPhotoBuffer,
} from '../media/imagePipeline.js';
import { openCheckedReadFile, resolveSafeMediaPath } from '../media/osTrash.js';
import {
  ensurePrivateVideo,
  streamTranscodedVideo,
  streamVideoRange,
} from '../media/videoPipeline.js';
import {
  extractClientIp,
  getOrCreateHmacSecret,
  hashSecretAsync,
  MAX_SECRET_LENGTH,
  safeCompareHex,
  signTokenHmac,
  SlidingWindowRateLimiter,
  verifySecretAsync,
} from '../services/cryptoAuth.js';
import type { LanDiscoveryService } from '../services/lanDiscovery.js';
import type { MediaItem, ShareItem } from '../types.js';
import { getRequestAuth, parseAllowedLibraryIds, getAllowedLibraryIds, isLibraryAllowed, isSecureRequest } from './auth.js';

async function isRegularFileAsync(filePath: string): Promise<boolean> {
  try {
    const st = await fsPromises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

const SHARE_UNLOCK_TTL_SEC = 7 * 24 * 3600;
const SHARE_UNLOCK_TTL_MS = SHARE_UNLOCK_TTL_SEC * 1000;

function computeSharePasscodeFp(passcodeHash: string): string {
  return crypto
    .createHash('sha256')
    .update(`share-pw:${passcodeHash}`)
    .digest('hex')
    .slice(0, 16);
}

function signShareCookie(
  token: string,
  passcodeHash: string,
  secret: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      t: token,
      fp: computeSharePasscodeFp(passcodeHash),
      exp: Date.now() + SHARE_UNLOCK_TTL_MS,
    }),
    'utf8',
  ).toString('base64url');
  const sig = signTokenHmac(`share-v2:${payload}`, secret);
  return `${payload}.${sig}`;
}

function isShareUnlocked(
  req: FastifyRequest,
  share: { token: string; passcode_hash: string | null },
  secret: string,
): boolean {
  if (!share.passcode_hash) return true;
  const cookieVal = req.cookies?.[`lumina_share_${share.token}`];
  if (!cookieVal) return false;
  const dot = cookieVal.indexOf('.');
  if (dot <= 0) return false;
  const payload = cookieVal.slice(0, dot);
  const sig = cookieVal.slice(dot + 1);
  const expectedSig = signTokenHmac(`share-v2:${payload}`, secret);
  if (!safeCompareHex(sig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as { t?: string; fp?: string; exp?: number };
    if (
      parsed.t !== share.token ||
      !parsed.fp ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Date.now()
    ) {
      return false;
    }
    return safeCompareHex(parsed.fp, computeSharePasscodeFp(share.passcode_hash));
  } catch {
    return false;
  }
}

interface ShareScope {
  allowedLibraries?: number[] | null;
  id: number;
  share_type: string;
  album_id: number | null;
  library_id?: number | null;
  folder_path?: string | null;
  strip_exif?: number;
  allow_download?: number;
}

function sharePredicate(db: DatabaseSync, share: ShareScope, singleItem = false) {
  const conditions = ['m.deleted_at IS NULL'];
  const params: (string | number)[] = [];
  if (share.share_type === 'album' && share.album_id !== null) {
    if (singleItem) {
      conditions.push(`EXISTS (WITH RECURSIVE parents(id) AS (
        SELECT album_id FROM album_media WHERE media_id=m.id
        UNION SELECT a.parent_id FROM albums a JOIN parents p ON p.id=a.id WHERE a.parent_id IS NOT NULL
      ) SELECT 1 FROM parents WHERE id=?)`);
      params.push(share.album_id);
    } else {
      conditions.push('m.id IN (SELECT media_id FROM album_media WHERE album_id IN (SELECT value FROM json_each(?)))');
      params.push(JSON.stringify(getDescendantAlbumIds(db, share.album_id)));
    }
  } else if (share.share_type === 'folder' && share.library_id) {
    conditions.push('m.library_id = ?');
    params.push(share.library_id);
    const folder = normalizeFolderPath(share.folder_path ?? '');
    if (folder) {
      conditions.push("(m.folder_path = ? OR instr(m.folder_path, ?) = 1)");
      params.push(folder, folder + '/');
    }
  } else {
    conditions.push(singleItem ? 'EXISTS (SELECT 1 FROM share_media WHERE share_id=? AND media_id=m.id)'
      : 'm.id IN (SELECT media_id FROM share_media WHERE share_id = ?)');
    params.push(share.id);
  }
  const scope = buildAllowedLibraryCondition('m.library_id', share.allowedLibraries);
  if (scope.clause) { conditions.push(scope.clause); params.push(...scope.params); }
  const priv =
    share.share_type === 'folder' && share.library_id
      ? buildPrivacySqlCondition(db, 'm', {
          kind: 'folder',
          targetLibraryId: share.library_id,
          targetFolderPath: normalizeFolderPath(share.folder_path ?? ''),
        })
      : share.share_type === 'album'
        ? buildPrivacySqlCondition(db, 'm', { kind: 'global' })
        : buildPrivacySqlCondition(db, 'm', { kind: 'all_locked' });
  if (priv.clause) { conditions.push(priv.clause); params.push(...priv.params); }
  return { where: conditions.join(' AND '), params };
}

function countShareItems(db: DatabaseSync, share: ShareScope): number {
  const { where, params } = sharePredicate(db, share);
  return toNumber(db.prepare(`SELECT COUNT(*) AS n FROM media m WHERE ${where}`).get(...params)?.n);
}

const SHARE_PAGE_SIZE = 120;

function getShareItems(db: DatabaseSync, share: ShareScope, offset: number): MediaItem[] {
  const { where, params } = sharePredicate(db, share);
  const rows = db.prepare(`SELECT ${MEDIA_ITEM_SELECT} FROM media m WHERE ${where}
    ORDER BY m.taken_at_ts DESC, m.id DESC LIMIT ? OFFSET ?`).all(...params, SHARE_PAGE_SIZE, offset);

  return rows.map((row) => {
    const mapped = mapMediaRow(row);
    // Strip private owner-only curation fields when serving public share visitors
    return {
      ...mapped,
      libraryId: 0,
      isFavorite: false,
      rating: 0,
      isOrganized: false,
      locationName: share.strip_exif === 1 || share.allow_download === 0 ? null : mapped.locationName,
    };
  });
}

function isMediaInShare(
  db: DatabaseSync,
  share: ShareScope,
  mediaId: number,
): boolean {
  const { where, params } = sharePredicate(db, share, true);
  return Boolean(db.prepare(`SELECT 1 FROM media m WHERE m.id = ? AND ${where}`).get(mediaId, ...params));
}

interface ShareRow extends ShareScope {
  id: number;
  token: string;
  title: string;
  share_type: 'album' | 'selection' | 'folder';
  album_id: number | null;
  library_id: number | null;
  folder_path: string | null;
  passcode_hash: string | null;
  allow_download: number;
  strip_exif: number;
  expires_at: string | null;
  created_at: string;
}

function withinManagementScope(db: DatabaseSync, row: Record<string, unknown>, allowed: number[] | null) {
  if (allowed === null) return true;
  if (row.share_type === 'folder') return allowed.includes(toNumber(row.library_id));
  if (row.share_type === 'album' || allowed.length === 0) return false;
  const outOfScope = db.prepare(`SELECT 1 FROM share_media sm JOIN media m ON m.id = sm.media_id
    WHERE sm.share_id = ? AND m.library_id NOT IN (${allowed.map(() => '?').join(',')}) LIMIT 1`);
  return !outOfScope.get(toNumber(row.id), ...allowed);
}

function loadValidShare(
  db: DatabaseSync,
  token: string,
  reply?: FastifyReply,
): ShareRow | null {
  reply?.header('Cache-Control', 'private, no-store');
  const row = db
    .prepare('SELECT * FROM shares WHERE token = ?')
    .get(token) as Record<string, unknown> | undefined;

  if (!row) {
    reply?.code(404).send({ error: '分享链接不存在或已失效' });
    return null;
  }

  const expiresAt = row.expires_at === null ? null : String(row.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
    reply?.code(410).send({ error: '该分享链接已过期' });
    return null;
  }

  let allowedLibraries: number[] | null = null;
  if (row.creator_user_id != null) {
    const owner = db.prepare('SELECT role, allowed_library_ids FROM users WHERE id = ? AND is_active = 1').get(toNumber(row.creator_user_id));
    if (!owner || owner.role === 'viewer') {
      reply?.code(404).send({ error: '分享已失效' });
      return null;
    }
    allowedLibraries = parseAllowedLibraryIds(owner.allowed_library_ids);
    if (!withinManagementScope(db, row, allowedLibraries)) {
      reply?.code(404).send({ error: '分享已失效' });
      return null;
    }
  }
  return {
    id: toNumber(row.id),
    allowedLibraries,
    token: String(row.token),
    title: String(row.title),
    share_type: row.share_type as 'album' | 'selection' | 'folder',
    album_id: row.album_id === null ? null : toNumber(row.album_id),
    library_id: row.library_id === null ? null : toNumber(row.library_id),
    folder_path: row.folder_path === null ? null : String(row.folder_path),
    passcode_hash:
      row.passcode_hash === null ? null : String(row.passcode_hash),
    allow_download: toNumber(row.allow_download),
    strip_exif: toNumber(row.strip_exif),
    expires_at: expiresAt,
    created_at: String(row.created_at),
  };
}

export function registerShareRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  lan: LanDiscoveryService,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
): void {
  const shareSecret = getOrCreateHmacSecret(cfg, '.share_secret');
  const unlockLimiter = new SlidingWindowRateLimiter(8, 5 * 60_000);
  class ShareAccessRevokedError extends Error {
    readonly statusCode = 404;
    constructor(message: string) {
      super(message);
      this.name = 'ShareAccessRevokedError';
    }
  }
  const activeArchives = new Map<FastifyReply, { shareId: number; ip: string }>();
  const shareQrCache = new Map<string, string>();

  app.get('/api/shares', async (req) => {
    const allowed = getAllowedLibraryIds(req);
    const user = getRequestAuth(req)?.currentUser;
    const globalAdmin = user?.role === 'admin' && allowed === null;
    const ownedRows = globalAdmin
      ? db.prepare('SELECT * FROM shares ORDER BY created_at DESC, id DESC').all()
      : db.prepare('SELECT * FROM shares WHERE creator_user_id = ? ORDER BY created_at DESC, id DESC').all(user?.id ?? -1);

    const rows = ownedRows.filter(row => withinManagementScope(db, row, allowed));
    const net = await lan.getNetworkInfo(cfg.port, cfg.host, { tlsEnabled: Boolean(cfg.tlsCertPath), publicOrigin: cfg.publicOrigin });
    const baseUrl = net.publicUrl ?? net.lanAddresses[0]?.url ?? net.localUrl;

    const shares: ShareItem[] = await Promise.all(
      rows.map(async (r) => {
        const shareObj: ShareRow = {
          allowedLibraries: allowed,
          id: toNumber(r.id),
          token: String(r.token),
          title: String(r.title),
          share_type: r.share_type as 'album' | 'selection' | 'folder',
          album_id: r.album_id === null ? null : toNumber(r.album_id),
          library_id: r.library_id === null ? null : toNumber(r.library_id),
          folder_path: r.folder_path === null ? null : String(r.folder_path),
          passcode_hash:
            r.passcode_hash === null ? null : String(r.passcode_hash),
          allow_download: toNumber(r.allow_download),
          strip_exif: toNumber(r.strip_exif),
          expires_at: r.expires_at === null ? null : String(r.expires_at),
          created_at: String(r.created_at),
        };
        const itemCount = countShareItems(db, shareObj);
        const sharePath = `/s/${shareObj.token}`;
        const qrKey = baseUrl ? `${baseUrl}${sharePath}` : '';
        let qrSvg: string | undefined;
        if (qrKey) {
          qrSvg = shareQrCache.get(qrKey);
          if (!qrSvg) {
            qrSvg = await QRCode.toString(qrKey, {
              type: 'svg',
              margin: 1,
              width: 180,
            });
            if (shareQrCache.size > 256) shareQrCache.clear();
            shareQrCache.set(qrKey, qrSvg);
          }
        }
        return {
          id: shareObj.id,
          token: shareObj.token,
          title: shareObj.title,
          shareType: shareObj.share_type,
          albumId: shareObj.album_id,
          libraryId: shareObj.library_id,
          folderPath: shareObj.folder_path,
          hasPasscode: Boolean(shareObj.passcode_hash),
          allowDownload: shareObj.allow_download === 1,
          stripExif: shareObj.strip_exif === 1,
          expiresAt: shareObj.expires_at,
          createdAt: shareObj.created_at,
          itemCount,
          sharePath,
          qrSvg,
          qrBaseUrl: baseUrl ?? undefined,
        };
      }),
    );

    return { shares };
  });

  app.post<{
    Body: {
      title?: string;
      shareType: 'album' | 'selection' | 'folder';
      albumId?: number;
      libraryId?: number;
      folderPath?: string;
      mediaIds?: number[];
      passcode?: string;
      allowDownload?: boolean;
      stripExif?: boolean;
      expiresInHours?: number | null;
    };
  }>('/api/shares', async (req, reply) => {
    const body = req.body;
    if (
      !body ||
      (body.shareType !== 'album' &&
        body.shareType !== 'selection' &&
        body.shareType !== 'folder')
    ) {
      return reply.code(400).send({ error: '无效的分享类型' });
    }

    const passcode = body.passcode?.trim();
    if (passcode && passcode.length > 256) return reply.code(400).send({ error: '分享口令太长' });
    const passcodeHash = passcode ? await hashSecretAsync(passcode) : null;
    if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '分享权限已变化，请重试' });

    let albumId: number | null = null;
    let libraryId: number | null = null;
    let folderPath: string | null = null;
    let selectionIds: number[] = [];

    const allowed = getAllowedLibraryIds(req);
    if (body.shareType === 'album') {
      if (allowed !== null) {
        return reply
          .code(403)
          .send({ error: '受限成员账号仅支持分享授权图库内的文件夹或已选照片' });
      }
      albumId = Number(body.albumId);
      const album = db
        .prepare('SELECT id, name FROM albums WHERE id = ?')
        .get(albumId) as { id: number | bigint; name: string } | undefined;
      if (!album) return reply.code(404).send({ error: '相册不存在' });
    } else if (body.shareType === 'folder') {
      libraryId = Number(body.libraryId);
      if (!isLibraryAllowed(req, libraryId)) {
        return reply.code(403).send({ error: '无权分享该图库目录' });
      }
      const lib = db
        .prepare('SELECT id FROM libraries WHERE id = ?')
        .get(libraryId);
      if (!lib) return reply.code(404).send({ error: '图库目录不存在' });
      folderPath = body.folderPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, body.folderPath)
        : '';
      // Never allow creating public share links targeting encrypted folders
      if (isFolderTreeLockedForMutation(db, libraryId, folderPath, new Set())) {
        return reply.code(403).send({
          error: '已加密的隐私文件夹不能创建公开分享链接，请先取消加密',
          folderLocked: true,
        });
      }
    } else {
      const rawIds = Array.isArray(body.mediaIds)
        ? Array.from(
            new Set(
              body.mediaIds
                .map(Number)
                .filter((x) => Number.isInteger(x) && x > 0),
            ),
          )
        : [];
      const unlocked = getUnlockedFolderKeys(req);
      // Reject sharing media located inside any encrypted folder (even if unlocked in local session,
      // public share links cannot serve locked folders!)
      const nonLockedIds = filterUnlockedMediaIds(db, rawIds, new Set());
      if (rawIds.length > 0 && nonLockedIds.length === 0) {
        return reply.code(403).send({
          error: '已加密文件夹中的照片不支持创建公开分享链接',
          folderLocked: true,
        });
      }
      void unlocked;
      if (allowed !== null && nonLockedIds.length > 0) {
        if (allowed.length === 0) {
          return reply.code(403).send({ error: '无权分享所选照片' });
        }
        const allowedRows = db
          .prepare(
            `SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND library_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(nonLockedIds), JSON.stringify(allowed)) as Array<{ id: number | bigint }>;
        selectionIds = allowedRows.map((r) => toNumber(r.id));
      } else {
        selectionIds = nonLockedIds;
      }
      if (selectionIds.length === 0) {
        return reply
          .code(400)
          .send({ error: '请至少选择一张允许访问的照片或视频进行分享' });
      }
    }

    const token = crypto.randomBytes(12).toString('base64url');
    const title = body.title?.trim() || '我的共享相册';
    const allowDownload = body.allowDownload === false ? 0 : 1;
    const stripExif = body.stripExif === false ? 0 : 1;
    const expiresAt =
      body.expiresInHours && body.expiresInHours > 0
        ? new Date(Date.now() + body.expiresInHours * 3600_000).toISOString()
        : null;
    const nowIso = new Date().toISOString();

    let shareId = 0;
    withTransaction(db, () => {
      const res = db
        .prepare(
          `
          INSERT INTO shares (
            token, title, share_type, album_id, library_id, folder_path,
            passcode_hash, allow_download, strip_exif, expires_at, created_at, creator_user_id
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          token,
          title,
          body.shareType,
          albumId,
          libraryId,
          folderPath,
          passcodeHash,
          allowDownload,
          stripExif,
          expiresAt,
          nowIso,
          getRequestAuth(req)?.currentUser?.id ?? null,
        );
      shareId = toNumber(res.lastInsertRowid);
      if (body.shareType === 'selection') {
        const stmt = db.prepare(
          'INSERT OR IGNORE INTO share_media (share_id, media_id) VALUES (?, ?)',
        );
        for (const mid of selectionIds) stmt.run(shareId, mid);
      }
    });

    const net = await lan.getNetworkInfo(cfg.port, cfg.host, { tlsEnabled: Boolean(cfg.tlsCertPath), publicOrigin: cfg.publicOrigin });
    const baseUrl = net.publicUrl ?? net.lanAddresses[0]?.url ?? net.localUrl;
    const sharePath = `/s/${token}`;
    const qrSvg = baseUrl ? await QRCode.toString(`${baseUrl}${sharePath}`, {
      type: 'svg',
      margin: 1,
      width: 180,
    }) : undefined;
    const count = countShareItems(db, {
      id: shareId,
      share_type: body.shareType,
      album_id: albumId,
      library_id: libraryId,
      folder_path: folderPath,
    });

    const item: ShareItem = {
      id: shareId,
      token,
      title,
      shareType: body.shareType,
      albumId,
      libraryId,
      folderPath,
      hasPasscode: Boolean(passcodeHash),
      allowDownload: allowDownload === 1,
      stripExif: stripExif === 1,
      expiresAt,
      createdAt: nowIso,
      itemCount: count,
      sharePath,
      qrSvg,
      qrBaseUrl: baseUrl ?? undefined,
    };

    return reply.code(201).send({ share: item });
  });

  app.delete<{ Params: { id: string } }>(
    '/api/shares/:id',
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: '无效的分享 ID' });
      }
      const user = getRequestAuth(req)?.currentUser;
      const globalAdmin = user?.role === 'admin' && getAllowedLibraryIds(req) === null;
      if (!globalAdmin) {
        const row = db.prepare('SELECT * FROM shares WHERE id = ? AND creator_user_id = ?').get(id, user?.id ?? -1);
        if (!row || !withinManagementScope(db, row, getAllowedLibraryIds(req))) {
          return reply.code(404).send({ error: '分享不存在' });
        }
      }
      const result = globalAdmin ? db.prepare('DELETE FROM shares WHERE id = ?').run(id)
        : db.prepare('DELETE FROM shares WHERE id = ? AND creator_user_id = ?').run(id, user?.id ?? -1);
      if (!result.changes) return reply.code(404).send({ error: '分享不存在' });
      return { ok: true };
    },
  );

  const accessCache = new WeakMap<ShareRow, { key: string; share: ShareRow }>();
  function checkCurrentAccess(req: FastifyRequest, original: ShareRow, id: number) {
    const version = db.prepare('SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version').get()!;
    const key = String(version.writes) + '/' + String(version.revision);
    const previous = accessCache.get(original);
    const current = previous?.key === key ? previous.share : loadValidShare(db, original.token);
    if (current && previous?.key !== key) accessCache.set(original, { key, share: current });
    if (!current || (current.expires_at && Date.parse(current.expires_at) <= Date.now()) || current.strip_exif !== original.strip_exif || current.allow_download !== original.allow_download ||
        !isShareUnlocked(req, current, shareSecret) || !isMediaInShare(db, current, id) || !getOnlineMediaFilePaths(db, id)) {
      throw new ShareAccessRevokedError('该项目的分享权限已变化');
    }
  }

  async function videoOutput(req: FastifyRequest, reply: FastifyReply, share: ShareRow,
    info: NonNullable<ReturnType<typeof getOnlineMediaFilePaths>>, source: string, mime: string) {
    if (share.strip_exif === 1 || share.allow_download === 0) {
      return { file: await ensurePrivateVideo(cfg, source, reply, {
        libraryRoot: info.rootPath, checkAccess: () => checkCurrentAccess(req, share, info.id),
      }), mime: 'video/mp4', converted: true };
    }
    return { file: source, mime, converted: false };
  }

  // Public share routes
  app.get<{ Params: { token: string }; Querystring: { page?: string } }>(
    '/api/public/shares/:token',
    async (req, reply) => {
      const share = loadValidShare(db, req.params.token, reply);
      if (!share) return;

      const unlocked = isShareUnlocked(req, share, shareSecret);
      const requested = Number(req.query.page ?? 1);
      if (!Number.isSafeInteger(requested) || requested < 1) return reply.code(400).send({ error: '页码无效' });
      if (!unlocked) {
        return {
          token: share.token,
          title: share.title,
          shareType: share.share_type,
          requiresPasscode: Boolean(share.passcode_hash),
          unlocked: false,
          allowDownload: false,
          stripExif: share.strip_exif === 1,
          expiresAt: share.expires_at,
          itemCount: 0,
          page: 1,
          pageCount: 1,
          items: [],
        };
      }
      const itemCount = countShareItems(db, share);
      const pageCount = Math.max(1, Math.ceil(itemCount / SHARE_PAGE_SIZE));
      const page = Math.min(requested, pageCount);
      const items = getShareItems(db, share, (page - 1) * SHARE_PAGE_SIZE);

      return {
        token: share.token,
        title: share.title,
        shareType: share.share_type,
        requiresPasscode: Boolean(share.passcode_hash),
        unlocked,
        allowDownload: share.allow_download === 1,
        stripExif: share.strip_exif === 1,
        expiresAt: share.expires_at,
        itemCount, page, pageCount,
        items,
      };
    },
  );

  app.post<{ Params: { token: string }; Body: { passcode: string } }>(
    '/api/public/shares/:token/unlock',
    { bodyLimit: 8 * 1024 },
    async (req, reply) => {
      const share = loadValidShare(db, req.params.token, reply);
      if (!share) return;
      const rateKey = `share:${extractClientIp(req, cfg)}:${req.params.token}`;
      const releaseAttempt = unlockLimiter.reserve(rateKey);
      if (!releaseAttempt) {
        return reply
          .code(429)
          .send({ error: '访问口令尝试过于频繁，请 5 分钟后再试' });
      }

      if (!share.passcode_hash) {
        releaseAttempt();
        return { unlocked: true };
      }
      const passcode = req.body?.passcode?.trim() ?? '';
      if (passcode.length > MAX_SECRET_LENGTH) {
        return reply.code(401).send({ error: '访问口令不正确' });
      }
      const valid = await verifySecretAsync(passcode, share.passcode_hash);
      if (!valid) {
        return reply.code(401).send({ error: '访问口令不正确' });
      }

      releaseAttempt();
      const sig = signShareCookie(share.token, share.passcode_hash, shareSecret);
      reply.setCookie(`lumina_share_${share.token}`, sig, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isSecureRequest(req, cfg),
        maxAge: SHARE_UNLOCK_TTL_SEC,
      });

      return { unlocked: true };
    },
  );

  function assertShareMediaAccess(
    req: FastifyRequest,
    reply: FastifyReply,
    token: string,
    mediaId: number,
  ): ShareRow | null {
    const share = loadValidShare(db, token, reply);
    if (!share) return null;

    if (!isShareUnlocked(req, share, shareSecret)) {
      reply.code(401).send({ error: '请先输入分享访问口令' });
      return null;
    }

    if (!isMediaInShare(db, share, mediaId)) {
      reply.code(404).send({ error: '该照片不在当前分享中' });
      return null;
    }

    return share;
  }

  app.get<{ Params: { token: string; mediaId: string; size: string } }>(
    '/api/public/shares/:token/media/:mediaId/thumb/:size',
    async (req, reply) => {
      const mediaId = Number(req.params.mediaId);
      if (!Number.isInteger(mediaId) || mediaId <= 0) {
        return reply.code(400).send({ error: '无效的媒体 ID' });
      }
      const share = assertShareMediaAccess(
        req,
        reply,
        req.params.token,
        mediaId,
      );
      if (!share) return;

      const info = getOnlineMediaFilePaths(db, mediaId);
      if (!info) return reply.code(404).send({ error: '媒体不存在' });

      const absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      if (!(await isRegularFileAsync(absPath))) {
        return reply.code(404).send({ error: '原文件不存在' });
      }

      if (req.params.size === 'lg') {
        const lgPath = await ensureLargePreview(
          cfg,
          mediaId,
          absPath,
          info.ext,
          info.mediaType,
          info.durationMs,
          { libraryRoot: info.rootPath, checkAccess: () => checkCurrentAccess(req, share, mediaId) },
        );
        const stat = await fsPromises.stat(lgPath);
        checkCurrentAccess(req, share, mediaId);
        reply
          .code(200)
          .header('Content-Type', 'image/webp')
          .header('Content-Length', stat.size)
          .header('Cache-Control', 'private, no-store');
        return reply.send(fs.createReadStream(lgPath));
      }

      const smPath = getSmallThumbPath(cfg, mediaId);
      if (!(await isRegularFileAsync(smPath))) {
        await generateSmallThumbAndHash(
          cfg,
          mediaId,
          absPath,
          info.ext,
          info.mediaType,
          info.durationMs,
          { libraryRoot: info.rootPath, checkAccess: () => checkCurrentAccess(req, share, mediaId) },
        );
      }
      const stat = await fsPromises.stat(smPath);
      checkCurrentAccess(req, share, mediaId);
      reply
        .code(200)
        .header('Content-Type', 'image/webp')
        .header('Content-Length', stat.size)
        .header('Cache-Control', 'private, no-store');
      return reply.send(fs.createReadStream(smPath));
    },
  );

  app.get<{
    Params: { token: string; mediaId: string };
    Querystring: { download?: string };
  }>(
    '/api/public/shares/:token/media/:mediaId/original',
    async (req, reply) => {
      const mediaId = Number(req.params.mediaId);
      const share = assertShareMediaAccess(
        req,
        reply,
        req.params.token,
        mediaId,
      );
      if (!share) return;

      if (share.allow_download !== 1) {
        return reply.code(403).send({ error: '分享者未开放原图下载权限' });
      }

      const info = getOnlineMediaFilePaths(db, mediaId);
      if (!info) return reply.code(404).send({ error: '媒体不存在' });

      const absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      if (!(await isRegularFileAsync(absPath))) {
        return reply.code(404).send({ error: '原文件不存在' });
      }

      // Privacy mode: strip GPS & camera EXIF metadata when downloading shared photos
      if (share.strip_exif === 1 && info.mediaType === 'photo') {
        const stripped = await renderPrivacyStrippedPhotoBuffer(
          cfg,
          absPath,
          info.ext,
          info.rootPath,
          () => checkCurrentAccess(req, share, mediaId),
        );
        const dlName = `${path.parse(info.filename).name}${stripped.downloadExt}`;
        checkCurrentAccess(req, share, mediaId);
        reply
          .code(200)
          .header('Content-Type', stripped.mimeType)
          .header('Content-Length', stripped.buffer.length);
        if (req.query.download === '1' || req.query.download === 'true') {
          reply.header(
            'Content-Disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`,
          );
        }
        return reply.send(stripped.buffer);
      }

      const output = info.mediaType === 'video' ? await videoOutput(req, reply, share, info, absPath, info.mimeType)
        : { file: absPath, mime: info.mimeType, converted: false };
      const filename = output.converted ? path.parse(info.filename).name + '.mp4' : info.filename;
      const { handle, stat } = await openCheckedReadFile(output.file, output.converted ? undefined : info.rootPath);
      try { checkCurrentAccess(req, share, mediaId); }
      catch (err) { await handle.close(); throw err; }
      reply
        .code(200)
        .header('Content-Type', output.mime)
        .header('Content-Length', Number(stat.size));

      if (req.query.download === '1' || req.query.download === 'true') {
        reply.header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        );
      }

      return reply.send(handle.createReadStream());
    },
  );

  app.get<{
    Params: { token: string; mediaId: string };
    Querystring: { transcode?: string; start?: string };
  }>('/api/public/shares/:token/media/:mediaId/video', async (req, reply) => {
    const mediaId = Number(req.params.mediaId);
    const share = assertShareMediaAccess(
      req,
      reply,
      req.params.token,
      mediaId,
    );
    if (!share) return;

    const info = getOnlineMediaFilePaths(db, mediaId);
    if (!info || info.mediaType !== 'video') return reply.code(404).send({ error: '媒体不存在' });

    const absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
    if (!(await isRegularFileAsync(absPath))) {
      return reply.code(404).send({ error: '视频文件不存在' });
    }

    const output = await videoOutput(req, reply, share, info, absPath, info.mimeType);
    checkCurrentAccess(req, share, mediaId);
    if (req.query.transcode === '1' || req.query.transcode === 'true') {
      const startSec = req.query.start ? Number(req.query.start) : undefined;
      return await streamTranscodedVideo(req, reply, output.file, startSec, { tmpDir: cfg.tmpDir,
        libraryRoot: output.converted ? undefined : info.rootPath, checkAccess: () => checkCurrentAccess(req, share, mediaId) });
    }

    return streamVideoRange(req, reply, output.file, output.mime, 'private, no-store',
      output.converted ? undefined : info.rootPath, () => checkCurrentAccess(req, share, mediaId));
  });

  app.get<{
    Params: { token: string; mediaId: string };
    Querystring: { download?: string; transcode?: string };
  }>(
    '/api/public/shares/:token/media/:mediaId/live-video',
    async (req, reply) => {
      const mediaId = Number(req.params.mediaId);
      const share = assertShareMediaAccess(
        req,
        reply,
        req.params.token,
        mediaId,
      );
      if (!share) return;

      const isDownload =
        req.query.download === '1' || req.query.download === 'true';
      if (isDownload && share.allow_download !== 1) {
        return reply.code(403).send({ error: '分享者未开放下载权限' });
      }

      const info = getOnlineMediaFilePaths(db, mediaId);
      if (!info || !info.livePhotoRelPath) {
        return reply.code(404).send({ error: '该照片没有关联实况视频' });
      }

      const absPath = resolveSafeMediaPath(
        info.rootPath,
        info.livePhotoRelPath,
      );
      if (!(await isRegularFileAsync(absPath))) {
        return reply.code(404).send({ error: '实况视频文件不存在' });
      }

      const output = await videoOutput(req, reply, share, info, absPath, 'video/quicktime');
      checkCurrentAccess(req, share, mediaId);

      if (req.query.transcode === '1' || req.query.transcode === 'true') {
        return await streamTranscodedVideo(req, reply, output.file, undefined, { tmpDir: cfg.tmpDir,
          libraryRoot: output.converted ? undefined : info.rootPath, checkAccess: () => checkCurrentAccess(req, share, mediaId) });
      }

      if (isDownload) {
        const { handle, stat } = await openCheckedReadFile(output.file, output.converted ? undefined : info.rootPath);
        try { checkCurrentAccess(req, share, mediaId); }
        catch (err) { await handle.close(); throw err; }
        const dlName = output.converted
          ? `${path.parse(info.filename).name}.mp4`
          : path.basename(info.livePhotoRelPath);
        reply
          .code(200)
          .header('Content-Type', output.mime)
          .header('Content-Length', Number(stat.size))
          .header('Cache-Control', 'private, no-store')
          .header(
            'Content-Disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`,
          );
        return reply.send(handle.createReadStream());
      }

      return streamVideoRange(req, reply, output.file, output.mime, 'private, no-store',
        output.converted ? undefined : info.rootPath, () => checkCurrentAccess(req, share, mediaId));
    },
  );

  app.get<{ Params: { token: string; mediaId: string } }>(
    '/api/public/shares/:token/media/:mediaId/live-bundle',
    async (req, reply) => {
      const mediaId = Number(req.params.mediaId);
      const share = assertShareMediaAccess(
        req,
        reply,
        req.params.token,
        mediaId,
      );
      if (!share) return;

      if (share.allow_download !== 1) {
        return reply.code(403).send({ error: '分享者未开放下载权限' });
      }

      const info = getOnlineMediaFilePaths(db, mediaId);
      if (!info || !info.livePhotoRelPath) {
        return reply.code(404).send({ error: '该照片不是实况照片或缺少关联视频' });
      }

      const photoAbs = resolveSafeMediaPath(info.rootPath, info.relPath);
      const liveAbs = resolveSafeMediaPath(info.rootPath, info.livePhotoRelPath);
      const [photoStat, liveStat] = await Promise.all([
        fsPromises.stat(photoAbs).catch(() => null),
        fsPromises.stat(liveAbs).catch(() => null),
      ]);
      if (!photoStat?.isFile() || !liveStat?.isFile()) {
        return reply.code(404).send({ error: '实况照片原图或动态视频文件不存在' });
      }

      const privateOutput = share.strip_exif === 1;
      const parsedPhoto = path.parse(info.filename);
      let photoSource: string | Buffer = photoAbs;
      let photoExt = parsedPhoto.ext;
      if (privateOutput) {
        const stripped = await renderPrivacyStrippedPhotoBuffer(
          cfg,
          photoAbs,
          info.ext,
          info.rootPath,
          () => checkCurrentAccess(req, share, mediaId),
        );
        photoSource = stripped.buffer;
        photoExt = stripped.downloadExt;
      }
      const liveOut = await videoOutput(req, reply, share, info, liveAbs, 'video/quicktime');
      const liveExt = liveOut.converted
        ? '.mp4'
        : path.extname(info.livePhotoRelPath) || '.MOV';
      const entry = new ZipEntryNames().reserve('', `${parsedPhoto.name}${photoExt}`, liveExt);
      checkCurrentAccess(req, share, mediaId);

      const safeStem =
        parsedPhoto.name.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_') ||
        `IMG_${mediaId}`;
      const zipName = `${safeStem}_LivePhoto.zip`;

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/zip',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
      });

      const archive = new ZipArchive({ store: true });
      archive.on('error', (error) => reply.raw.destroy(error));
      archive.pipe(reply.raw);
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) archive.abort();
      });

      try {
        const check = () => checkCurrentAccess(req, share, mediaId);
        check();
        if (Buffer.isBuffer(photoSource)) {
          await appendZipBuffer(archive, reply.raw, photoSource, entry.primary);
        } else {
          await appendZipFile(
            archive,
            reply.raw,
            photoSource,
            entry.primary,
            photoStat.size,
            check,
            info.rootPath,
          );
        }
        await appendZipFile(
          archive,
          reply.raw,
          liveOut.file,
          entry.motion!,
          liveOut.converted ? null : liveStat.size,
          check,
          liveOut.converted ? undefined : info.rootPath,
        );
        await archive.finalize();
      } catch {
        archive.abort();
        reply.raw.destroy();
      }
    },
  );

  app.get<{ Params: { token: string } }>(
    '/api/public/shares/:token/download-zip',
    async (req, reply) => {
      const share = loadValidShare(db, req.params.token, reply);
      if (!share) return;

      if (!isShareUnlocked(req, share, shareSecret)) {
        return reply.code(401).send({ error: '请先输入分享访问口令' });
      }
      if (share.allow_download !== 1) {
        return reply.code(403).send({ error: '分享者未开放下载权限' });
      }

      const clientIp = extractClientIp(req, cfg);
      const activeList = Array.from(activeArchives.values());
      if (
        activeArchives.size >= 4 ||
        activeList.filter((entry) => entry.shareId === share.id).length >= 2 ||
        activeList.filter((entry) => entry.ip === clientIp).length >= 2
      ) {
        return reply.code(429).send({ error: '分享打包任务已达上限，请稍后重试' });
      }
      activeArchives.set(reply, { shareId: share.id, ip: clientIp });
      const release = () => { activeArchives.delete(reply); };
      reply.raw.once('close', release);
      reply.raw.once('finish', release);

      const { where, params } = sharePredicate(db, share);
      const items = db.prepare(`SELECT m.id, m.library_id FROM media m WHERE ${where}
        ORDER BY m.taken_at_ts DESC, m.id DESC`).all(...params)
        .map(row => ({ id: toNumber(row.id), library: toNumber(row.library_id) }));
      const safeName = `${share.title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || 'share'}.zip`;

      const firstByLibrary = new Map<number, number>();
      for (const item of items) if (!firstByLibrary.has(item.library)) firstByLibrary.set(item.library, item.id);
      if (Array.from(firstByLibrary.values()).some(id => !getOnlineMediaFilePaths(db, id))) {
        return reply.code(409).send({ error: '部分图库原磁盘未连接' });
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/zip',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      });

      const archive = new ZipArchive({ store: true });
      archive.on('error', (error) => reply.raw.destroy(error));
      archive.pipe(reply.raw);
      const cancellation = new AbortController();
      reply.raw.once('close', () => {
        cancellation.abort();
        if (!reply.raw.writableFinished) archive.abort();
      });

      const names = new ZipEntryNames();
      const skippedWarnings: string[] = [];
      try {
        for (const item of items) {
          if (cancellation.signal.aborted || reply.raw.destroyed) break;
          const check = () => {
            cancellation.signal.throwIfAborted();
            checkCurrentAccess(req, share, item.id);
          };
          try {
            check();
          } catch {
            // Share revoked/locked/expired mid-download: abort stream immediately
            archive.abort();
            reply.raw.destroy();
            return;
          }
          try {
            const info = getOnlineMediaFilePaths(db, item.id);
            if (!info) throw new Error('图库已离线');
            const file = resolveSafeMediaPath(info.rootPath, info.relPath);
            if (!(await isRegularFileAsync(file))) throw new Error('原片不存在');
            const privateOutput = share.strip_exif === 1;
            const motionExt = info.livePhotoRelPath
              ? privateOutput
                ? '.mp4'
                : path.extname(info.livePhotoRelPath)
              : undefined;
            let filename = info.filename;
            let source: string | Buffer = file;
            if (privateOutput) {
              if ((await fsPromises.stat(file)).size !== info.fileSize)
                throw new Error('原片大小已变化');
              if (info.mediaType === 'photo') {
                const stripped = await renderPrivacyStrippedPhotoBuffer(
                  cfg,
                  file,
                  info.ext,
                  info.rootPath,
                  check,
                );
                source = stripped.buffer;
                filename = path.parse(filename).name + stripped.downloadExt;
              } else {
                source = (await videoOutput(req, reply, share, info, file, info.mimeType))
                  .file;
                filename = path.parse(filename).name + '.mp4';
              }
            }
            const entry = names.reserve('', filename, motionExt);
            check();
            if (Buffer.isBuffer(source)) {
              const written = once(archive, 'entry', {
                signal: cancellation.signal,
              });
              archive.append(source, { name: entry.primary });
              await written;
            } else {
              await appendZipFile(
                archive,
                reply.raw,
                source,
                entry.primary,
                privateOutput ? null : info.fileSize,
                check,
                source === file ? info.rootPath : undefined,
              );
            }
            if (info.livePhotoRelPath && entry.motion) {
              try {
                const live = resolveSafeMediaPath(
                  info.rootPath,
                  info.livePhotoRelPath,
                );
                const liveSt = await fsPromises.stat(live);
                if (
                  info.livePhotoSize !== null &&
                  liveSt.size !== info.livePhotoSize
                ) {
                  throw new Error('实况视频大小已变化');
                }
                const out = await videoOutput(
                  req,
                  reply,
                  share,
                  info,
                  live,
                  'video/quicktime',
                );
                await appendZipFile(
                  archive,
                  reply.raw,
                  out.file,
                  entry.motion,
                  out.converted ? null : info.livePhotoSize,
                  check,
                  out.converted ? undefined : info.rootPath,
                );
              } catch (liveErr) {
                if (cancellation.signal.aborted || liveErr instanceof ShareAccessRevokedError) throw liveErr;
                skippedWarnings.push(`#${item.id}: 实况视频缺失或跳过`);
              }
            }
          } catch (itemErr) {
            if (cancellation.signal.aborted || itemErr instanceof ShareAccessRevokedError) {
              archive.abort();
              reply.raw.destroy();
              return;
            }
            skippedWarnings.push(`#${item.id}: 项目读取失败`);
          }
        }

        if (!cancellation.signal.aborted && !reply.raw.destroyed) {
          if (skippedWarnings.length > 0) {
            archive.append(`${skippedWarnings.join('\n')}\n`, {
              name: '_export_warnings.txt',
            });
          }
          await archive.finalize();
        }
      } catch {
        archive.abort();
        reply.raw.destroy();
        return;
      }
    },
  );
}
