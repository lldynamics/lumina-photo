import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import QRCode from 'qrcode';
import { newSharePasscodeError } from '../../../shared/sharePasscode.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildAllowedLibraryCondition,
  getAlbumTree,
  getDescendantAlbumIds,
  getMediaFilePaths,
  getOnlineMediaFilePaths,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
} from '../db/queries.js';
import type { MediaAccessGuard } from '../media/accessGuard.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { liveMotionMime } from '../media/formats.js';
import { ShareStorage } from '../media/shareStorage.js';
import { normalizeFolderPath } from '../media/folderPath.js';
import {
  buildPrivacySqlCondition,
  canonicalizeLibraryFolderPathById,
  filterUnlockedMediaIds,
  getUnlockedFolderKeys,
  isFolderTreeLockedForMutation,
} from '../media/folderPrivacy.js';
import { renderPrivacyStrippedPhotoBuffer } from '../media/imagePipeline.js';
import { resolveSafeMediaPath, sharedFolderIdentity } from '../media/osTrash.js';
import {
  ensurePrivateVideo,
  HLS_SEGMENT_FILENAME_RE,
  parseVideoTranscodeQuality,
  serveHlsMasterPlaylist,
  serveHlsPlaylist,
  serveHlsSegment,
} from '../media/videoPipeline.js';
import { appendZipBuffer, appendZipFile } from '../media/zipEntries.js';
import {
  extractClientIp,
  rateLimitAddress,
  getOrCreateHmacSecret,
  hashSecretAsync,
  MAX_SECRET_LENGTH,
  safeCompareHex,
  SlidingWindowRateLimiter,
  signTokenHmac,
  verifySecretAsync,
} from '../services/cryptoAuth.js';
import type { LanDiscoveryService } from '../services/lanDiscovery.js';
import type { AlbumNode, MediaItem, ShareItem } from '../types.js';
import {
  getAllowedLibraryIds,
  getRequestAuth,
  isGlobalAdmin,
  isLibraryAllowed,
  isSecureRequest,
  parseAllowedLibraryIds,
} from './auth.js';
import {
  filterIdsToAllowedLibraries,
  isRegularFileAsync,
  isTruthyQueryFlag,
  type OnlineMediaInfo,
  parsePositiveIdArray,
  requirePositiveId,
  resolveOnlineMediaFile,
  safeZipFilename,
  sendCheckedFileStream,
  serveLivePhotoBundle,
  serveMediaThumbnail,
  serveVideoOrLiveStream,
  streamMediaZipArchive,
} from './routeUtils.js';

const SHARE_UNLOCK_TTL_SEC = 7 * 24 * 3600;
const SHARE_UNLOCK_TTL_MS = SHARE_UNLOCK_TTL_SEC * 1000;
const SHARE_PAGE_SIZE = 120;

const computeSharePasscodeFp = (passcodeHash: string) =>
  crypto.createHash('sha256').update(`share-pw:${passcodeHash}`).digest('hex').slice(0, 16);

function signShareCookie(token: string, passcodeHash: string, secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ t: token, fp: computeSharePasscodeFp(passcodeHash), exp: Date.now() + SHARE_UNLOCK_TTL_MS }),
    'utf8',
  ).toString('base64url');
  return `${payload}.${signTokenHmac(`share-v2:${payload}`, secret)}`;
}

function isShareUnlocked(req: FastifyRequest, share: { token: string; passcode_hash: string | null }, secret: string): boolean {
  if (!share.passcode_hash) return true;
  const cookieVal = req.cookies?.[`lumina_share_${share.token}`];
  if (!cookieVal) return false;
  const dot = cookieVal.indexOf('.');
  if (dot <= 0) return false;
  const payload = cookieVal.slice(0, dot);
  const sig = cookieVal.slice(dot + 1);
  if (!safeCompareHex(sig, signTokenHmac(`share-v2:${payload}`, secret))) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { t?: string; fp?: string; exp?: number };
    return (
      parsed.t === share.token &&
      Boolean(parsed.fp) &&
      typeof parsed.exp === 'number' &&
      parsed.exp > Date.now() &&
      safeCompareHex(parsed.fp!, computeSharePasscodeFp(share.passcode_hash))
    );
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

interface ShareRow extends ShareScope {
  id: number;
  token: string;
  title: string;
  share_type: 'album' | 'selection' | 'folder';
  album_id: number | null;
  library_id: number | null;
  folder_path: string | null;
  folder_identity: string | null;
  passcode_hash: string | null;
  allow_download: number;
  strip_exif: number;
  expires_at: string | null;
  created_at: string;
}

function mapShareRow(row: Record<string, unknown>, allowedLibraries: number[] | null): ShareRow {
  return {
    allowedLibraries,
    id: toNumber(row.id),
    token: String(row.token),
    title: String(row.title),
    share_type: row.share_type as ShareRow['share_type'],
    album_id: row.album_id === null ? null : toNumber(row.album_id),
    library_id: row.library_id === null ? null : toNumber(row.library_id),
    folder_path: row.folder_path === null ? null : String(row.folder_path),
    folder_identity: row.folder_identity == null ? null : String(row.folder_identity),
    passcode_hash: row.passcode_hash === null ? null : String(row.passcode_hash),
    allow_download: toNumber(row.allow_download),
    strip_exif: toNumber(row.strip_exif),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
    created_at: String(row.created_at),
  };
}

function toShareItem(
  share: Pick<ShareRow, 'id' | 'token' | 'title' | 'share_type' | 'album_id' | 'library_id' | 'folder_path' | 'passcode_hash' | 'allow_download' | 'strip_exif' | 'expires_at' | 'created_at'>,
  itemCount: number,
  baseUrl: string | null | undefined,
  qrSvg: string | undefined,
): ShareItem {
  return {
    id: share.id,
    token: share.token,
    title: share.title,
    shareType: share.share_type,
    albumId: share.album_id,
    libraryId: share.library_id,
    folderPath: share.folder_path,
    hasPasscode: Boolean(share.passcode_hash),
    allowDownload: share.allow_download === 1,
    stripExif: share.strip_exif === 1,
    expiresAt: share.expires_at,
    createdAt: share.created_at,
    itemCount,
    sharePath: `/s/${share.token}`,
    qrSvg,
    qrBaseUrl: baseUrl ?? undefined,
  };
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
      // B-tree range prefix ('/' = 0x2F, '0' = 0x30) allows idx_media_folder_period instead of full-scan instr().
      conditions.push('(m.folder_path = ? OR (m.folder_path >= ? AND m.folder_path < ?))');
      params.push(folder, `${folder}/`, `${folder}0`);
    }
  } else {
    conditions.push(singleItem ? 'EXISTS (SELECT 1 FROM share_media WHERE share_id=? AND media_id=m.id)' : 'm.id IN (SELECT media_id FROM share_media WHERE share_id = ?)');
    params.push(share.id);
  }
  const scope = buildAllowedLibraryCondition('m.library_id', share.allowedLibraries);
  if (scope.clause) {
    conditions.push(scope.clause);
    params.push(...scope.params);
  }
  const priv =
    share.share_type === 'folder' && share.library_id
      ? buildPrivacySqlCondition(db, 'm', { kind: 'folder', targetLibraryId: share.library_id, targetFolderPath: normalizeFolderPath(share.folder_path ?? '') })
      : buildPrivacySqlCondition(db, 'm', { kind: share.share_type === 'album' ? 'global' : 'all_locked' });
  if (priv.clause) {
    conditions.push(priv.clause);
    params.push(...priv.params);
  }
  return { where: conditions.join(' AND '), params };
}

function countShareItems(db: DatabaseSync, share: ShareScope): number {
  const { where, params } = sharePredicate(db, share);
  return toNumber(db.prepare(`SELECT COUNT(*) AS n FROM media m WHERE ${where}`).get(...params)?.n);
}

function getShareItems(db: DatabaseSync, share: ShareScope, offset: number): MediaItem[] {
  const { where, params } = sharePredicate(db, share);
  const rows = db
    .prepare(`SELECT ${MEDIA_ITEM_SELECT} FROM media m WHERE ${where} ORDER BY m.taken_at_ts DESC, m.id DESC LIMIT ? OFFSET ?`)
    .all(...params, SHARE_PAGE_SIZE, offset);
  return rows.map((row) => {
    const mapped = mapMediaRow(row);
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

function isMediaInShare(db: DatabaseSync, share: ShareScope, mediaId: number): boolean {
  const { where, params } = sharePredicate(db, share, true);
  return Boolean(db.prepare(`SELECT 1 FROM media m WHERE m.id = ? AND ${where}`).get(mediaId, ...params));
}

function withinManagementScope(db: DatabaseSync, row: Record<string, unknown>, allowed: number[] | null) {
  if (allowed === null) return true;
  if (row.share_type === 'folder') return allowed.includes(toNumber(row.library_id));
  if (row.share_type === 'album' || allowed.length === 0) return false;
  const ph = allowed.map(() => '?').join(',');
  return !db
    .prepare(`SELECT 1 FROM share_media sm JOIN media m ON m.id = sm.media_id WHERE sm.share_id = ? AND m.library_id NOT IN (${ph}) LIMIT 1`)
    .get(toNumber(row.id), ...allowed);
}

function readSharePolicy(db: DatabaseSync, token: string, reply?: FastifyReply): ShareRow | null {
  reply?.header('Cache-Control', 'private, no-store');
  const row = db.prepare('SELECT * FROM shares WHERE token = ?').get(token) as Record<string, unknown> | undefined;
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
  return mapShareRow(row, allowedLibraries);
}

function loadValidShare(db: DatabaseSync, token: string, reply: FastifyReply) {
  const row = readSharePolicy(db, token, reply);
  if (!row) return null;
  if (row.share_type === 'folder') {
    const lib = db.prepare('SELECT root_path,root_identity FROM libraries WHERE id=?').get(toNumber(row.library_id));
    if (!lib || !rootAvailable(String(lib.root_path), lib.root_identity) || !row.folder_identity ||
        sharedFolderIdentity(String(lib.root_path), String(row.folder_path ?? '')) !== row.folder_identity) {
      reply?.code(404).send({ error: '分享文件夹已变更，请重新创建链接' });
      return null;
    }
  }
  return row;
}

export function registerShareRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  lan: LanDiscoveryService,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
): void {
  const shareSecret = getOrCreateHmacSecret(cfg, '.share_secret');
  const tokenLimiter = new SlidingWindowRateLimiter(40, 5 * 60_000);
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

  const getBaseShareUrl = async () => {
    const net = await lan.getNetworkInfo(cfg.port, cfg.host, {
      tlsEnabled: Boolean(cfg.tlsCertPath),
      publicOrigin: cfg.publicOrigin,
      includeQr: false,
    });
    return net.publicUrl ?? net.lanAddresses[0]?.url ?? net.localUrl;
  };

  const getShareQrSvg = async (baseUrl: string | null | undefined, sharePath: string) => {
    if (!baseUrl) return undefined;
    const qrKey = `${baseUrl}${sharePath}`;
    let qrSvg = shareQrCache.get(qrKey);
    if (!qrSvg) {
      qrSvg = await QRCode.toString(qrKey, { type: 'svg', margin: 1, width: 180 });
      if (shareQrCache.size > 256) shareQrCache.clear();
      shareQrCache.set(qrKey, qrSvg);
    }
    return qrSvg;
  };

  app.get('/api/shares', { config: { minRole: 'member' } }, async (req) => {
    const allowed = getAllowedLibraryIds(req);
    const user = getRequestAuth(req)?.currentUser;
    const ownedRows = isGlobalAdmin(req)
      ? db.prepare('SELECT * FROM shares ORDER BY created_at DESC, id DESC').all()
      : db.prepare('SELECT * FROM shares WHERE creator_user_id = ? ORDER BY created_at DESC, id DESC').all(user?.id ?? -1);
    const rows = ownedRows.filter((row) => withinManagementScope(db, row, allowed));
    const baseUrl = await getBaseShareUrl();

    const shares: ShareItem[] = await Promise.all(
      rows.map(async (r) => {
        const shareObj = mapShareRow(r, allowed);
        return toShareItem(shareObj, countShareItems(db, shareObj), baseUrl, await getShareQrSvg(baseUrl, `/s/${shareObj.token}`));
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
  }>('/api/shares', { config: { minRole: 'member' } }, async (req, reply) => {
    const body = req.body;
    if (!body || !['album', 'selection', 'folder'].includes(body.shareType)) {
      return reply.code(400).send({ error: '无效的分享类型' });
    }
    if ([body.passcode, body.title, body.folderPath].some(value => value != null && typeof value !== 'string') ||
        [body.allowDownload, body.stripExif].some(value => value !== undefined && typeof value !== 'boolean') ||
        (body.expiresInHours != null && (!Number.isFinite(body.expiresInHours) || body.expiresInHours < 0))) {
      return reply.code(400).send({ error: '分享参数无效' });
    }
    const expiry = body.expiresInHours ? new Date(Date.now() + body.expiresInHours * 3600_000) : null;
    if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getUTCFullYear() > 9999)) {
      return reply.code(400).send({ error: '分享有效期无效' });
    }
    const validationError = newSharePasscodeError(body.passcode);
    if (validationError) return reply.code(400).send({ error: validationError });
    const passcode = body.passcode?.trim();
    const passcodeHash = passcode ? await hashSecretAsync(passcode) : null;
    if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '分享权限已变化，请重试' });

    let albumId: number | null = null;
    let libraryId: number | null = null;
    let folderPath: string | null = null;
    let folderIdentity: string | null = null;
    let selectionIds: number[] = [];

    const hasAlbumInTree = (nodes: AlbumNode[], targetId: number): boolean =>
      nodes.some((n) => n.id === targetId || hasAlbumInTree(n.children, targetId));

    const allowed = getAllowedLibraryIds(req);
    if (body.shareType === 'album') {
      if (allowed !== null) return reply.code(403).send({ error: '受限成员账号仅支持分享授权图库内的文件夹或已选照片' });
      const parsedAlbumId = requirePositiveId(body.albumId, reply, '无效的相册 ID');
      if (!parsedAlbumId) return;
      albumId = parsedAlbumId;
      if (!hasAlbumInTree(getAlbumTree(db, allowed, getUnlockedFolderKeys(req)), albumId)) {
        return reply.code(404).send({ error: '相册不存在' });
      }
      if (!hasAlbumInTree(getAlbumTree(db, allowed, new Set()), albumId)) {
        return reply.code(403).send({ error: '已上锁的文件夹中的相册不支持创建公开分享链接，请先移除访问锁', folderLocked: true });
      }
    } else if (body.shareType === 'folder') {
      const parsedLibId = requirePositiveId(body.libraryId, reply, '无效的图库 ID');
      if (!parsedLibId) return;
      libraryId = parsedLibId;
      if (!isLibraryAllowed(req, libraryId)) return reply.code(403).send({ error: '无权分享该图库目录' });
      if (body.folderPath !== undefined && typeof body.folderPath !== 'string') {
        return reply.code(400).send({ error: '无效的文件夹路径' });
      }
      const lib = db.prepare('SELECT id, root_path, root_identity FROM libraries WHERE id = ?').get(libraryId);
      if (!lib || !rootAvailable(String(lib.root_path), lib.root_identity)) {
        return reply.code(404).send({ error: '图库目录不存在或不可用' });
      }
      let normalizedFolderPath = '';
      try {
        normalizedFolderPath = body.folderPath ? normalizeFolderPath(body.folderPath) : '';
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message || '无效的文件夹路径' });
      }
      if (isFolderTreeLockedForMutation(db, libraryId, normalizedFolderPath, new Set())) {
        return reply.code(403).send({ error: '启用访问锁的文件夹不能创建公开分享链接，请先移除访问锁', folderLocked: true });
      }
      folderPath = normalizedFolderPath ? canonicalizeLibraryFolderPathById(db, libraryId, normalizedFolderPath) : '';
      if (folderPath !== normalizedFolderPath && isFolderTreeLockedForMutation(db, libraryId, folderPath, new Set())) {
        return reply.code(403).send({ error: '启用访问锁的文件夹不能创建公开分享链接，请先移除访问锁', folderLocked: true });
      }
      folderIdentity = sharedFolderIdentity(String(lib.root_path), folderPath);
      if (!folderIdentity) return reply.code(404).send({ error: '分享文件夹不存在或不可用' });
    } else {
      const rawIds = parsePositiveIdArray(body.mediaIds);
      const scoped = filterIdsToAllowedLibraries(db, rawIds, allowed, { activeOnly: true });
      selectionIds = filterUnlockedMediaIds(db, scoped, new Set());
      if (scoped.length > 0 && selectionIds.length === 0) {
        if (filterUnlockedMediaIds(db, scoped, getUnlockedFolderKeys(req)).length > 0) {
          return reply.code(403).send({ error: '已上锁的文件夹中的照片不支持创建公开分享链接', folderLocked: true });
        }
        return reply.code(400).send({ error: '请至少选择一张允许访问的照片或视频进行分享' });
      }
      if (allowed !== null && allowed.length === 0 && rawIds.length > 0) {
        return reply.code(403).send({ error: '无权分享所选照片' });
      }
      if (selectionIds.length === 0) return reply.code(400).send({ error: '请至少选择一张允许访问的照片或视频进行分享' });
    }

    const token = crypto.randomBytes(12).toString('base64url');
    const title = body.title?.trim() || '我的共享相册';
    const allowDownload = body.allowDownload === false ? 0 : 1;
    const stripExif = body.stripExif === false ? 0 : 1;
    const expiresAt = expiry?.toISOString() ?? null;
    const nowIso = new Date().toISOString();

    let shareId = 0;
    withTransaction(db, () => {
      const res = db
        .prepare(
          `INSERT INTO shares (
            token, title, share_type, album_id, library_id, folder_path, folder_identity,
            passcode_hash, allow_download, strip_exif, expires_at, created_at, creator_user_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          token, title, body.shareType, albumId, libraryId, folderPath, folderIdentity,
          passcodeHash, allowDownload, stripExif, expiresAt, nowIso, getRequestAuth(req)?.currentUser?.id ?? null,
        );
      shareId = toNumber(res.lastInsertRowid);
      if (body.shareType === 'selection') {
        const stmt = db.prepare('INSERT OR IGNORE INTO share_media (share_id, media_id) VALUES (?, ?)');
        for (const mid of selectionIds) stmt.run(shareId, mid);
      }
    });

    const baseUrl = await getBaseShareUrl();
    const shareObj: ShareRow = {
      id: shareId, token, title, share_type: body.shareType, album_id: albumId,
      library_id: libraryId, folder_path: folderPath, folder_identity: folderIdentity, passcode_hash: passcodeHash,
      allow_download: allowDownload, strip_exif: stripExif, expires_at: expiresAt, created_at: nowIso,
    };
    const qrSvg = await getShareQrSvg(baseUrl, `/s/${token}`);
    return reply.code(201).send({ share: toShareItem(shareObj, countShareItems(db, shareObj), baseUrl, qrSvg) });
  });

  app.delete<{ Params: { id: string } }>('/api/shares/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的分享 ID');
    if (!id) return;
    const user = getRequestAuth(req)?.currentUser;
    const globalAdmin = isGlobalAdmin(req);
    if (!globalAdmin) {
      const row = db.prepare('SELECT * FROM shares WHERE id = ? AND creator_user_id = ?').get(id, user?.id ?? -1);
      if (!row || !withinManagementScope(db, row, getAllowedLibraryIds(req))) {
        return reply.code(404).send({ error: '分享不存在' });
      }
    }
    const result = globalAdmin
      ? db.prepare('DELETE FROM shares WHERE id = ?').run(id)
      : db.prepare('DELETE FROM shares WHERE id = ? AND creator_user_id = ?').run(id, user?.id ?? -1);
    if (!result.changes) return reply.code(404).send({ error: '分享不存在' });
    return { ok: true };
  });

  const storage = new ShareStorage();
  app.addHook('onClose', async () => storage.close());
  const revision = db.prepare('SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version');
  type Access = { key: string; until: number; share: ShareRow; info: OnlineMediaInfo };
  // The original ShareRow belongs to one request. Never share a cookie grant
  // between clients. Local writes and commits on other connections both matter.
  const accessCache = new WeakMap<ShareRow, Access>();
  const revoked = () => new ShareAccessRevokedError('该项目的分享权限已变化');

  function currentAccess(req: FastifyRequest, original: ShareRow, id: number): Access {
    const version = revision.get()!;
    const key = String(version.writes) + '/' + version.revision;
    let access = accessCache.get(original);
    const now = performance.now();
    if (!access || access.key !== key || access.info.id !== id || now >= access.until) {
      const share = readSharePolicy(db, original.token);
      if (!share || share.id !== original.id || share.share_type !== original.share_type ||
          share.strip_exif !== original.strip_exif || share.allow_download !== original.allow_download ||
          !isMediaInShare(db, share, id)) throw revoked();
      const info = getMediaFilePaths(db, id);
      if (!info || (share.share_type === 'folder' && (!share.folder_identity || info.libraryId !== share.library_id))) throw revoked();
      access = { key, until: now + 1000, share, info };
      accessCache.set(original, access);
    }
    const { share } = access;
    if ((share.expires_at && Date.parse(share.expires_at) <= Date.now()) || !isShareUnlocked(req, share, shareSecret)) throw revoked();
    return access;
  }

  function checkCurrentAccess(req: FastifyRequest, original: ShareRow, id: number) {
    const { share, info } = currentAccess(req, original, id);
    if (!rootAvailable(info.rootPath, info.rootIdentity) || (share.share_type === 'folder' &&
        sharedFolderIdentity(info.rootPath, share.folder_path ?? '') !== share.folder_identity)) throw revoked();
  }

  function mediaGuard(req: FastifyRequest, original: ShareRow, id: number, signal?: AbortSignal): MediaAccessGuard {
    const check: MediaAccessGuard = () => {
      signal?.throwIfAborted();
      checkCurrentAccess(req, original, id);
    };
    if (original.share_type === 'folder') {
      check.checkStream = async () => {
        signal?.throwIfAborted();
        const { share, info } = currentAccess(req, original, id);
        const valid = await storage.verify({
          root: info.rootPath, rootIdentity: info.rootIdentity,
          folder: share.folder_path ?? '', folderIdentity: share.folder_identity,
        });
        signal?.throwIfAborted();
        if (!valid) throw revoked();
        // Never release a chunk against a grant or location that changed
        // while the mount was slow, even inside the one-second SQL cache.
        const latest = currentAccess(req, original, id);
        if (latest.info.rootPath !== info.rootPath || latest.info.rootIdentity !== info.rootIdentity ||
            latest.info.relPath !== info.relPath || latest.info.livePhotoRelPath !== info.livePhotoRelPath ||
            latest.share.folder_path !== share.folder_path || latest.share.folder_identity !== share.folder_identity) throw revoked();
      };
    }
    return check;
  }

  async function videoOutput(req: FastifyRequest, reply: FastifyReply, share: ShareRow, info: OnlineMediaInfo, source: string, mime: string) {
    if (share.strip_exif === 1 || share.allow_download === 0) {
      return {
        file: await ensurePrivateVideo(cfg, source, reply, { shareId: share.id, libraryRoot: info.rootPath, checkAccess: mediaGuard(req, share, info.id) }),
        mime: 'video/mp4',
        converted: true,
      };
    }
    return { file: source, mime, converted: false };
  }

  app.get<{ Params: { token: string }; Querystring: { page?: string } }>('/api/public/shares/:token', { config: { minRole: 'public' } }, async (req, reply) => {
    const share = loadValidShare(db, req.params.token, reply);
    if (!share) return;
    const unlocked = isShareUnlocked(req, share, shareSecret);
    const requested = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(requested) || requested < 1) return reply.code(400).send({ error: '页码无效' });
    if (!unlocked) {
      return {
        token: share.token, title: share.title, shareType: share.share_type,
        requiresPasscode: Boolean(share.passcode_hash), unlocked: false, allowDownload: false,
        stripExif: share.strip_exif === 1, expiresAt: share.expires_at,
        itemCount: 0, page: 1, pageCount: 1, items: [],
      };
    }
    const itemCount = countShareItems(db, share);
    const pageCount = Math.max(1, Math.ceil(itemCount / SHARE_PAGE_SIZE));
    const page = Math.min(requested, pageCount);
    return {
      token: share.token, title: share.title, shareType: share.share_type,
      requiresPasscode: Boolean(share.passcode_hash), unlocked, allowDownload: share.allow_download === 1,
      stripExif: share.strip_exif === 1, expiresAt: share.expires_at,
      itemCount, page, pageCount, items: getShareItems(db, share, (page - 1) * SHARE_PAGE_SIZE),
    };
  });

  app.post<{ Params: { token: string }; Body: { passcode: string } }>(
    '/api/public/shares/:token/unlock',
    { config: { minRole: 'public' }, bodyLimit: 8 * 1024 },
    async (req, reply) => {
      const share = loadValidShare(db, req.params.token, reply);
      if (!share) return;
      const releaseAttempt = unlockLimiter.reserve(`share:${rateLimitAddress(extractClientIp(req, cfg))}:${req.params.token}`);
      if (!releaseAttempt) return reply.code(429).send({ error: '访问口令尝试过于频繁，请 5 分钟后再试' });

      if (!share.passcode_hash) {
        releaseAttempt();
        return { unlocked: true };
      }
      if (req.body?.passcode != null && typeof req.body.passcode !== 'string') {
        return reply.code(400).send({ error: '分享口令必须为文本' });
      }
      const releaseToken = tokenLimiter.reserve(share.token, true);
      if (!releaseToken) return reply.code(429).send({ error: '尝试过于频繁，请稍后重试' });
      const passcode = req.body?.passcode?.trim() ?? '';
      if (passcode.length > MAX_SECRET_LENGTH || !(await verifySecretAsync(passcode, share.passcode_hash))) {
        return reply.code(401).send({ error: '访问口令不正确' });
      }
      releaseToken();
      releaseAttempt();
      reply.setCookie(`lumina_share_${share.token}`, signShareCookie(share.token, share.passcode_hash, shareSecret), {
        path: '/', httpOnly: true, sameSite: 'lax', secure: isSecureRequest(req, cfg), maxAge: SHARE_UNLOCK_TTL_SEC,
      });
      return { unlocked: true };
    },
  );

  function assertShareMediaAccess(req: FastifyRequest, reply: FastifyReply, token: string, mediaId: number): ShareRow | null {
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

  function resolveShareMedia(
    req: FastifyRequest,
    reply: FastifyReply,
    opts?: { downloadError?: string; requireVideo?: boolean; liveMissingMsg?: string },
  ) {
    const params = req.params as { token: string; mediaId: string };
    const mediaId = Number(params.mediaId);
    const share = assertShareMediaAccess(req, reply, params.token, mediaId);
    if (!share) return null;
    if (opts?.downloadError && share.allow_download !== 1) {
      reply.code(403).send({ error: opts.downloadError });
      return null;
    }
    const info = getOnlineMediaFilePaths(db, mediaId);
    if (!info || (opts?.requireVideo && info.mediaType !== 'video')) {
      reply.code(404).send({ error: '媒体不存在' });
      return null;
    }
    if (opts?.liveMissingMsg && !info.livePhotoRelPath) {
      reply.code(404).send({ error: opts.liveMissingMsg });
      return null;
    }
    return { mediaId, share, info };
  }

  app.get<{ Params: { token: string; mediaId: string; size: string } }>(
    '/api/public/shares/:token/media/:mediaId/thumb/:size',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const mediaId = requirePositiveId(req.params.mediaId, reply, '无效的媒体 ID');
      if (!mediaId) return;
      const share = assertShareMediaAccess(req, reply, req.params.token, mediaId);
      if (!share) return;
      return await serveMediaThumbnail(req, reply, {
        cfg, id: mediaId, size: req.params.size === 'lg' ? 'lg' : 'sm',
        cacheControl: 'private, no-store', enableEtag: false, requireOnlineOriginal: true,
        resolveSource: () => getOnlineMediaFilePaths(db, mediaId),
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string }; Querystring: { download?: string } }>(
    '/api/public/shares/:token/media/:mediaId/original',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const ctx = resolveShareMedia(req, reply, { downloadError: '分享者未开放原图下载权限' });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '原文件不存在');
      if (!absPath) return;

      const isDownload = isTruthyQueryFlag(req.query.download);
      if (share.strip_exif === 1 && info.mediaType === 'photo') {
        const stripped = await renderPrivacyStrippedPhotoBuffer(cfg, absPath, info.ext, info.rootPath, mediaGuard(req, share, mediaId));
        const dlName = `${path.parse(info.filename).name}${stripped.downloadExt}`;
        checkCurrentAccess(req, share, mediaId);
        reply.code(200).header('Content-Type', stripped.mimeType).header('Content-Length', stripped.buffer.length);
        if (isDownload) reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`);
        return reply.send(stripped.buffer);
      }

      const output =
        info.mediaType === 'video' ? await videoOutput(req, reply, share, info, absPath, info.mimeType) : { file: absPath, mime: info.mimeType, converted: false };
      const filename = output.converted ? `${path.parse(info.filename).name}.mp4` : info.filename;
      return await sendCheckedFileStream(reply, output.file, {
        contentType: output.mime,
        libraryRoot: output.converted ? undefined : info.rootPath,
        downloadFilename: isDownload ? filename : undefined,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string }; Querystring: { transcode?: string; start?: string; quality?: string } }>(
    '/api/public/shares/:token/media/:mediaId/video',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const ctx = resolveShareMedia(req, reply, { requireVideo: true });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      const transcode = isTruthyQueryFlag(req.query.transcode);
      // When streaming via transcode=1, strip metadata directly in the single FFmpeg pass instead of double-transcoding.
      if (transcode) {
        checkCurrentAccess(req, share, mediaId);
        return await serveVideoOrLiveStream(req, reply, {
          cfg, filePath: absPath, mimeType: info.mimeType, cacheControl: 'private, no-store',
          libraryRoot: info.rootPath,
          transcode: true,
          shareId: share.id,
          quality: parseVideoTranscodeQuality(req.query.quality),
          startSec: req.query.start ? Number(req.query.start) : undefined,
          stripMetadata: share.strip_exif === 1 || share.allow_download === 0,
          checkAccess: mediaGuard(req, share, mediaId),
        });
      }
      const output = await videoOutput(req, reply, share, info, absPath, info.mimeType);
      checkCurrentAccess(req, share, mediaId);
      return await serveVideoOrLiveStream(req, reply, {
        cfg, filePath: output.file, mimeType: output.mime, cacheControl: 'private, no-store',
        libraryRoot: output.converted ? undefined : info.rootPath,
        transcode: false,
        quality: parseVideoTranscodeQuality(req.query.quality),
        startSec: req.query.start ? Number(req.query.start) : undefined,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string } }>(
    '/api/public/shares/:token/media/:mediaId/hls/master.m3u8',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const ctx = resolveShareMedia(req, reply, { requireVideo: true });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      return await serveHlsMasterPlaylist(req, reply, {
        filePath: absPath,
        durationMs: info.durationMs,
        libraryRoot: info.rootPath,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string }; Querystring: { quality?: string } }>(
    '/api/public/shares/:token/media/:mediaId/hls/index.m3u8',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const ctx = resolveShareMedia(req, reply, { requireVideo: true });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      return await serveHlsPlaylist(req, reply, {
        cfg,
        filePath: absPath,
        durationMs: info.durationMs,
        quality: parseVideoTranscodeQuality(req.query.quality),
        libraryRoot: info.rootPath,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string; segment: string }; Querystring: { quality?: string } }>(
    '/api/public/shares/:token/media/:mediaId/hls/:segment',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const match = HLS_SEGMENT_FILENAME_RE.exec(req.params.segment);
      if (!match) return reply.code(400).send({ error: '无效的 HLS 分片名称' });
      const segmentIndex = Number(match[1]);
      const ctx = resolveShareMedia(req, reply, { requireVideo: true });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      return await serveHlsSegment(req, reply, {
        cfg,
        filePath: absPath,
        durationMs: info.durationMs,
        segmentIndex,
        shareId: share.id,
        quality: parseVideoTranscodeQuality(req.query.quality),
        libraryRoot: info.rootPath,
        stripMetadata: share.strip_exif === 1 || share.allow_download === 0,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string }; Querystring: { download?: string; transcode?: string } }>(
    '/api/public/shares/:token/media/:mediaId/live-video',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const isDownload = isTruthyQueryFlag(req.query.download);
      const ctx = resolveShareMedia(req, reply, {
        ...(isDownload ? { downloadError: '分享者未开放下载权限' } : {}),
        liveMissingMsg: '该照片没有关联实况视频',
      });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.livePhotoRelPath!, '实况视频文件不存在');
      if (!absPath) return;
      const transcode = isTruthyQueryFlag(req.query.transcode);
      if (transcode && !isDownload) {
        checkCurrentAccess(req, share, mediaId);
        return await serveVideoOrLiveStream(req, reply, {
          cfg, filePath: absPath, mimeType: liveMotionMime(absPath), cacheControl: 'private, no-store',
          libraryRoot: info.rootPath,
          transcode: true,
          shareId: share.id,
          stripMetadata: share.strip_exif === 1 || share.allow_download === 0,
          checkAccess: mediaGuard(req, share, mediaId),
        });
      }
      const output = await videoOutput(req, reply, share, info, absPath, liveMotionMime(absPath));
      checkCurrentAccess(req, share, mediaId);
      const dlName = output.converted ? `${path.parse(info.filename).name}.mp4` : path.basename(info.livePhotoRelPath!);
      return await serveVideoOrLiveStream(req, reply, {
        cfg, filePath: output.file, mimeType: output.mime, cacheControl: 'private, no-store',
        libraryRoot: output.converted ? undefined : info.rootPath,
        transcode: false,
        downloadFilename: isDownload ? dlName : undefined,
        checkAccess: mediaGuard(req, share, mediaId),
      });
    },
  );

  app.get<{ Params: { token: string; mediaId: string } }>(
    '/api/public/shares/:token/media/:mediaId/live-bundle',
    { config: { minRole: 'public' } }, async (req, reply) => {
      const ctx = resolveShareMedia(req, reply, {
        downloadError: '分享者未开放下载权限',
        liveMissingMsg: '该照片不是实况照片或缺少关联视频',
      });
      if (!ctx) return;
      const { mediaId, share, info } = ctx;
      const checkAccess = mediaGuard(req, share, mediaId);
      return await serveLivePhotoBundle(reply, {
        id: mediaId,
        info,
        checkAccess,
        prepareFiles: async ({ photoAbs, liveAbs }) => {
          let photoSource: Buffer | undefined;
          let photoExt: string | undefined;
          if (share.strip_exif === 1) {
            const stripped = await renderPrivacyStrippedPhotoBuffer(cfg, photoAbs, info.ext, info.rootPath, checkAccess);
            photoSource = stripped.buffer;
            photoExt = stripped.downloadExt;
          }
          const liveOut = await videoOutput(req, reply, share, info, liveAbs, liveMotionMime(liveAbs));
          return { photoSource, photoExt, liveSourcePath: liveOut.file, liveConverted: liveOut.converted };
        },
      });
    },
  );

  app.get<{ Params: { token: string } }>('/api/public/shares/:token/download-zip', { config: { minRole: 'public' } }, async (req, reply) => {
    const share = loadValidShare(db, req.params.token, reply);
    if (!share) return;
    if (!isShareUnlocked(req, share, shareSecret)) return reply.code(401).send({ error: '请先输入分享访问口令' });
    if (share.allow_download !== 1) return reply.code(403).send({ error: '分享者未开放下载权限' });

    const clientIp = rateLimitAddress(extractClientIp(req, cfg));
    const activeList = Array.from(activeArchives.values());
    if (
      activeArchives.size >= 4 ||
      activeList.filter((e) => e.shareId === share.id).length >= 2 ||
      activeList.filter((e) => e.ip === clientIp).length >= 2
    ) {
      return reply.code(429).send({ error: '分享打包任务已达上限，请稍后重试' });
    }

    const { where, params } = sharePredicate(db, share);
    const items = db
      .prepare(`SELECT m.id, m.library_id FROM media m WHERE ${where} ORDER BY m.taken_at_ts DESC, m.id DESC`)
      .all(...params)
      .map((row) => ({ id: toNumber(row.id), library: toNumber(row.library_id) }));

    const firstByLibrary = new Map<number, number>();
    for (const item of items) if (!firstByLibrary.has(item.library)) firstByLibrary.set(item.library, item.id);
    if (Array.from(firstByLibrary.values()).some((id) => !getOnlineMediaFilePaths(db, id))) {
      return reply.code(409).send({ error: '部分图库原磁盘未连接' });
    }

    activeArchives.set(reply, { shareId: share.id, ip: clientIp });
    const release = () => { activeArchives.delete(reply); };
    reply.raw.once('finish', release);

    await streamMediaZipArchive(reply, {
      zipFilename: safeZipFilename(share.title, 'share'),
      items,
      onClose: release,
      onFinally: release,
      isRevokedError: (err) => err instanceof ShareAccessRevokedError,
      formatItemError: (item) => `#${item.id}: 项目读取失败`,
      formatWarningsFile: (warnings) => `${warnings.join('\n')}\n`,
      processItem: async (item, { archive, raw, names, signal, warnings }) => {
        const check = mediaGuard(req, share, item.id, signal);
        check();
        const info = getOnlineMediaFilePaths(db, item.id);
        if (!info) throw new Error('图库已离线');
        const file = resolveSafeMediaPath(info.rootPath, info.relPath);
        if (!(await isRegularFileAsync(file))) throw new Error('原片不存在');

        const privateOutput = share.strip_exif === 1;
        const motionExt = info.livePhotoRelPath ? (privateOutput ? '.mp4' : path.extname(info.livePhotoRelPath)) : undefined;
        let filename = info.filename;
        let source: string | Buffer = file;
        if (privateOutput) {
          if ((await fsPromises.stat(file)).size !== info.fileSize) throw new Error('原片大小已变化');
          if (info.mediaType === 'photo') {
            const stripped = await renderPrivacyStrippedPhotoBuffer(cfg, file, info.ext, info.rootPath, check);
            source = stripped.buffer;
            filename = path.parse(filename).name + stripped.downloadExt;
          } else {
            source = (await videoOutput(req, reply, share, info, file, info.mimeType)).file;
            filename = path.parse(filename).name + '.mp4';
          }
        }
        const entry = names.reserve('', filename, motionExt);
        check();
        if (Buffer.isBuffer(source)) {
          await appendZipBuffer(archive, raw, source, entry.primary);
        } else {
          await appendZipFile(archive, raw, source, entry.primary, privateOutput ? null : info.fileSize, check, source === file ? info.rootPath : undefined);
        }

        if (info.livePhotoRelPath && entry.motion) {
          try {
            const live = resolveSafeMediaPath(info.rootPath, info.livePhotoRelPath);
            const liveSt = await fsPromises.stat(live);
            if (info.livePhotoSize !== null && liveSt.size !== info.livePhotoSize) throw new Error('实况视频大小已变化');
            const out = await videoOutput(req, reply, share, info, live, liveMotionMime(live));
            await appendZipFile(archive, raw, out.file, entry.motion, out.converted ? null : info.livePhotoSize, check, out.converted ? undefined : info.rootPath);
          } catch (liveErr) {
            if (signal.aborted || liveErr instanceof ShareAccessRevokedError) throw liveErr;
            warnings.push(`#${item.id}: 实况视频缺失或跳过`);
          }
        }
      },
    });
  });
}
