import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { buildScopedMediaFilter } from '../db/queries.js';
import { randomUUID } from 'node:crypto';
import { catalogSummaryCache } from '../db/catalogRevisions.js';
import { withTransaction } from '../db/connection.js';
import { extractClientIp, rateLimitAddress, SlidingWindowRateLimiter } from '../services/cryptoAuth.js';
import type { AppConfig } from '../config.js';
import { adminSummary, getAllowedLibraryIds, getRequestAuth } from './auth.js';
import { registerFamilyPicks } from './familyPicks.js';
import { editPages, editSelectionChanged } from './mediaEdits.js';
import { parsePositiveIdArray } from './routeUtils.js';

// Family membership grants access to the collection only. Library and folder
// permissions still apply to each photo, including after membership changes.
export function registerFamilyAlbums(app: FastifyInstance, db: DatabaseSync, cfg: Pick<AppConfig, 'trustProxy' | 'proxyIpHeader' | 'trustedProxyIps'> = { trustProxy: false }) {
  const creationLimit = new SlidingWindowRateLimiter(30, 60_000);
  const commentLimit = new SlidingWindowRateLimiter(120, 60_000);
  const memberLimit = new SlidingWindowRateLimiter(30, 5 * 60_000);
  const memberIpLimit = new SlidingWindowRateLimiter(90, 5 * 60_000);
  const account = (req: FastifyRequest) => {
    const auth = getRequestAuth(req);
    const user = auth?.currentUser;
    if (!auth?.authenticated || !user) throw Object.assign(new Error('请登录'), { statusCode: 401 });
    return { id: user.id ?? 0, readonly: user.role === 'viewer' };
  };
  // A personal folder unlock must never authorize sharing or collaboration.
  const familyScope = (req: FastifyRequest) => buildScopedMediaFilter(db, 'm', getAllowedLibraryIds(req));
  function visible(req: FastifyRequest, ids: number[]) {
    if (!ids.length) return [];
    const scope = familyScope(req);
    return db.prepare(`SELECT m.id FROM media m WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?))
      ${scope.andSql} ORDER BY m.taken_at_ts DESC,m.id DESC`)
      .all(JSON.stringify(ids),...scope.params).map(row => Number(row.id));
  }
  function membership(album: number, account: number) {
    return db.prepare(`SELECT a.owner,r.role FROM family_albums a LEFT JOIN family_members r
      ON r.album=a.id AND r.user_id=? WHERE a.id=? AND (a.owner=? OR r.role IS NOT NULL)`).get(account, album, account);
  }
  function record(album: number, media: number, actor: number, kind: string, message: string | null = null) {
    db.prepare(`INSERT OR IGNORE INTO family_events(album,media_id,actor,created_ms,kind,message)
      VALUES(?,?,?,?,?,?)`).run(album, media, actor, Date.now(), kind, message);
  }

  registerFamilyPicks(app, db, { account, visible, membership });

  // Retain the additions-only response for older clients. New clients can
  // opt in to visible reactions and comments using the same monotone cursor.
  app.get<{Querystring:{interactions?:string}}>('/api/family/updates', { config: { minRole: 'viewer' } }, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const interactions = req.query.interactions === '1';
    const { id } = account(req);
    const scope = familyScope(req);
    const updates = db.prepare(`SELECT e.album, MAX(e.id) AS latest
      ${interactions ? ", MAX(CASE WHEN e.kind='add' THEN e.id END) AS added, MAX(CASE WHEN e.kind<>'add' THEN e.id END) AS reacted" : ""} FROM family_events e
      JOIN family_albums a ON a.id=e.album JOIN media m ON m.id=e.media_id
      WHERE ${interactions ? '' : "e.kind='add' AND "} e.actor<>? AND m.deleted_at IS NULL AND (a.owner=? OR EXISTS
        (SELECT 1 FROM family_members r WHERE r.album=a.id AND r.user_id=?))
      ${scope.andSql} GROUP BY e.album`).all(id,id,id,...scope.params);
    return { updates };
  });
  const summaries = catalogSummaryCache<{
    version: string; rows: Array<Record<string, unknown>>;
  }>(['media', 'privacy', 'family'], 16);
  const albumsPerPage = 100;
  const itemsPerPage = 1000;
  const gridPageSize = 60;
  app.get<{Querystring:{summary?: string; before?: string}}>('/api/family', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const user = account(req);
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return reply.code(400).send({error:'无效的相册位置'});
    const rows = db.prepare(`SELECT a.*, r.role FROM family_albums a LEFT JOIN family_members r
      ON r.album=a.id AND r.user_id=? WHERE a.id<? AND (a.owner=? OR r.role IS NOT NULL)
      ORDER BY a.id DESC LIMIT ?`).all(user.id, before, user.id, albumsPerPage + 1);
    const more = rows.length > albumsPerPage;
    if (more) rows.pop();
    const albums = rows.map(a => ({
      id: Number(a.id), name: a.name, role: user.readonly ? 'read' : a.owner === user.id ? 'owner' : a.role,
      ids: [] as number[], itemCount: 0, coverId: null as number | null, itemVersion: undefined as string | undefined,
      members: [] as Array<{username: string; role: string}>, activity: true, picks: true, annual: true,
    }));
    const byId = new Map(albums.map(a => [a.id, a]));
    const owned = albums.filter(a => a.role === 'owner').map(a => a.id);
    if (owned.length) {
      const members = db.prepare(`SELECT r.album, CASE WHEN r.user_id=0 THEN ? ELSE u.username END AS username,r.role
        FROM family_members r LEFT JOIN users u ON u.id=r.user_id
        WHERE r.album IN (SELECT value FROM json_each(?)) ORDER BY username COLLATE NOCASE`);
      for (const row of members.iterate(adminSummary(db).username, JSON.stringify(owned))) {
        byId.get(Number(row.album))?.members.push({ username: String(row.username), role: String(row.role) });
      }
    }
    if (albums.length) {
      const scope = familyScope(req);
      const summary = req.query.summary === '1';
      const ranked = `WITH ranked AS (
        SELECT i.album,m.id, ROW_NUMBER() OVER (PARTITION BY i.album ORDER BY m.taken_at_ts DESC,m.id DESC) AS pos,
          COUNT(*) OVER (PARTITION BY i.album) AS total,
          MAX(CASE WHEN c.media_id=m.id THEN m.id END) OVER (PARTITION BY i.album) AS cover
        FROM family_items i JOIN media m ON m.id=i.media_id LEFT JOIN family_covers c ON c.album=i.album
        WHERE i.album IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL ${scope.andSql})
        SELECT * FROM ranked WHERE pos<=? ORDER BY album, pos`;
      const params = [JSON.stringify([...byId.keys()]), ...scope.params];
      // Membership and library scope are resolved on every read. Cache only the bounded summaries.
      const cached = summary ? summaries(db, JSON.stringify([user.id, scope.andSql, params]), () => ({
        version: randomUUID(), rows: db.prepare(ranked).all(...params, 1),
      })) : null;
      for (const row of cached?.rows ?? db.prepare(ranked).iterate(...params, itemsPerPage)) {
        const album = byId.get(Number(row.album))!;
        if (row.pos === 1) {
          album.itemVersion = cached?.version;
          album.itemCount = Number(row.total);
          album.coverId = Number(row.cover ?? row.id);
        }
        if (!summary) album.ids.push(Number(row.id));
      }
    }
    return { canCreate: !user.readonly, createWithItems: true, albums, nextBefore: more ? albums.at(-1)!.id : null };
  });

  app.get<{Params:{id:string}; Querystring:{beforeId?: string; beforeTs?: string; page?: string}}>('/api/family/:id/items', { config: { minRole: 'viewer' } }, async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    if (!membership(album, user.id)) return reply.code(403).send({error:'未加入家庭相册'});
    const { beforeTs, beforeId } = req.query;
    const cursor = beforeTs !== undefined || beforeId !== undefined;
    const page = req.query.page === undefined ? null : Number(req.query.page);
    if (page !== null && (cursor || !Number.isSafeInteger(page * gridPageSize) || page < 0 || !Number.isInteger(page) || String(page) !== req.query.page)) {
      return reply.code(400).send({error:'无效的相册页码'});
    }
    const size = page === null ? itemsPerPage : gridPageSize;
    const ts = Number(beforeTs), id = Number(beforeId);
    if (cursor && (!beforeTs || !Number.isSafeInteger(ts) || !Number.isSafeInteger(id) || id < 1)) {
      return reply.code(400).send({error:'无效的照片位置'});
    }
    const scope = familyScope(req);
    const items = db.prepare(`SELECT m.id,m.taken_at_ts FROM family_items i JOIN media m ON m.id=i.media_id
      WHERE i.album=? AND m.deleted_at IS NULL ${scope.andSql}
      ${cursor ? 'AND (m.taken_at_ts,m.id)<(?,?)' : ''} ORDER BY m.taken_at_ts DESC,m.id DESC LIMIT ? OFFSET ?`)
      .all(album,...scope.params,...(cursor ? [ts,id] : []),size+1,(page ?? 0)*size);
    const last = items[size-1];
    const next = items.length > size ? { ts:last.taken_at_ts, id:last.id } : null;
    return { ...(page === null ? {} : { page }), ids: items.slice(0,size).map(i => Number(i.id)), next };
  });

  function itemIds(raw: unknown) {
    if (!Array.isArray(raw) || raw.length > itemsPerPage || raw.some(id => !Number.isSafeInteger(id) || id <= 0)) return [];
    return parsePositiveIdArray(raw);
  }
  function addItems(album: number, actor: number, ids: number[]) {
    const add = db.prepare('INSERT OR IGNORE INTO family_items(album,media_id) VALUES(?,?)');
    for (const id of ids) if (add.run(album, id).changes) record(album,id,actor,'add');
  }
  // A distinct path prevents older NAS versions silently ignoring a draft's preconditions.
  type CreateAlbum = { Body: { name?: string; ids?: number[]; expectedSourceVersions?: Record<string, string> } };
  for (const path of ['/api/family', '/api/family/from-trip']) app.post<CreateAlbum>(path, { config: { minRole: 'member' } }, async (req, reply) => {
    const user = account(req);
    if (user.readonly) return reply.code(403).send({error:'账号只读'});
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 100) return reply.code(400).send({error:'请填写相册名'});
    const ids = req.body.ids === undefined ? null : itemIds(req.body.ids);
    if (ids && !ids.length) return reply.code(400).send({error:'每次可添加 1 至 1000 项'});
    const versions = req.body.expectedSourceVersions;
    if ((path.endsWith('/from-trip') || versions !== undefined) &&
        (!ids || !versions || typeof versions !== 'object' || Array.isArray(versions) ||
          Object.keys(versions).length !== ids.length || ids.some(id => typeof versions[id] !== 'string' ||
            !/^[a-f0-9]{64}$/.test(versions[id])))) {
      return reply.code(400).send({error:'请核对每一项原件版本'});
    }
    if (!creationLimit.reserve(String(user.id))) return reply.code(429).send({error:'创建相册过于频繁，请稍后再试'});
    const id = withTransaction(db, () => {
      if (ids && visible(req,ids).length !== ids.length) return null;
      if (ids && versions) {
        for (const { rows } of editPages(db, ids, getAllowedLibraryIds(req), new Set())) {
          if (rows.some(item => item.sourceVersion !== versions[item.id])) throw editSelectionChanged();
        }
      }
      const row = db.prepare('INSERT INTO family_albums(name,owner) VALUES(?,?)').run(name,user.id);
      const album = Number(row.lastInsertRowid);
      if (ids) addItems(album, user.id, ids);
      return album;
    });
    if (!id) return reply.code(403).send({error:'部分项目不可用或属于隐私文件夹'});
    return { id };
  });
  app.post<{Params:{id:string}; Body:{username?:string; role?:string}}>('/api/family/:id/member', { config: { minRole: 'member' } }, async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    if (user.readonly || !db.prepare('SELECT id FROM family_albums WHERE id=? AND owner=?').get(album,user.id))
      return reply.code(403).send({error:'仅相册创建者可管理成员'});
    const {username, role} = req.body ?? {};
    if (typeof username !== 'string' || (role !== 'read' && role !== 'add' && role !== 'remove'))
      return reply.code(400).send({error:'请指定成员和权限'});
    const ip = rateLimitAddress(extractClientIp(req, cfg));
    if (!memberIpLimit.reserve(ip) || !memberLimit.reserve(String(user.id)))
      return reply.code(429).send({error:'成员操作过于频繁，请稍后重试'});
    const targetName = username.trim();
    const target = targetName.toLowerCase() === adminSummary(db).username.toLowerCase()
      ? { id: 0, role: 'admin', is_active: 1 }
      : db.prepare('SELECT id, role, is_active FROM users WHERE username=? COLLATE NOCASE').get(targetName);
    if (role === 'remove' && (!target || target.id === user.id)) return {ok:true};
    if (!target || target.id === user.id || (!target.is_active && role !== 'remove') ||
        (role === 'add' && target.role === 'viewer')) return reply.code(403).send({error:'无法授予该成员所选权限'});
    if (target.id === 0) {
      if (role === 'remove') db.prepare('DELETE FROM family_admin_roles WHERE album=?').run(album);
      else db.prepare(`INSERT INTO family_admin_roles(album,role) VALUES(?,?)
        ON CONFLICT(album) DO UPDATE SET role=excluded.role`).run(album,role);
    } else if (role === 'remove') db.prepare('DELETE FROM family_roles WHERE album=? AND user_id=?').run(album,target.id);
    else db.prepare(`INSERT INTO family_roles(album,user_id,role) VALUES(?,?,?)
      ON CONFLICT(album,user_id) DO UPDATE SET role=excluded.role`).run(album,target.id,role);
    return {ok:true};
  });
  app.post<{Params:{id:string}; Body:{ids?:number[]}}>('/api/family/:id/items',{ config: { minRole: 'member' } }, async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    const grant = membership(album,user.id);
    if (user.readonly || !grant || (grant.owner !== user.id && grant.role !== 'add')) return reply.code(403).send({error:'没有添加权限'});
    const ids = itemIds(req.body?.ids);
    if (!ids.length) return reply.code(400).send({error:'每次可添加 1 至 1000 项'});
    const ok = withTransaction(db, () => {
      if (visible(req, ids).length !== ids.length) return false;
      addItems(album, user.id, ids);
      return true;
    });
    if (!ok) return reply.code(403).send({error:'部分项目不可用或属于隐私文件夹'});
    return {ok:true};
  });

  app.get<{Params:{id:string}; Querystring:{mediaId?:string; before?:string}}>('/api/family/:id/activity', { config: { minRole: 'viewer' } }, async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    if (!membership(album,user.id)) return reply.code(403).send({error:'未加入家庭相册'});
    const mediaId = req.query.mediaId === undefined ? null : Number(req.query.mediaId);
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return reply.code(400).send({error:'无效的动态位置'});
    let likes = 0, liked = false;
    if (mediaId !== null) {
      if (!Number.isSafeInteger(mediaId) || !visible(req,[mediaId]).length ||
          !db.prepare('SELECT 1 FROM family_items WHERE album=? AND media_id=?').get(album,mediaId))
        return reply.code(404).send({error:'照片不可用'});
      const stats = db.prepare(`SELECT COUNT(*) AS total,MAX(actor=?) AS liked FROM family_events
        WHERE album=? AND media_id=? AND kind='like'`).get(user.id,album,mediaId)!;
      likes = Number(stats.total);
      liked = !!stats.liked;
    }
    const scope = familyScope(req);
    const rows = db.prepare(`SELECT e.id,e.media_id AS mediaId,e.kind,e.message,e.created_ms AS created,
      e.actor=? AS mine,CASE WHEN e.actor=0 THEN ? ELSE COALESCE(NULLIF(u.display_name,''),u.username,'已注销成员') END AS author
      FROM family_events e JOIN media m ON m.id=e.media_id LEFT JOIN users u ON u.id=e.actor
      WHERE e.album=? AND e.id<? AND m.deleted_at IS NULL ${mediaId === null ? '' : 'AND e.media_id=?'}
      ${scope.andSql} ORDER BY e.id DESC LIMIT 51`)
      .all(user.id,adminSummary(db).displayName,album,before,...(mediaId === null ? [] : [mediaId]),...scope.params);
    return {events:rows.slice(0,50).map(e=>({...e,mine:!!e.mine})),more:rows.length>50,likes,liked};
  });

  app.post<{Params:{id:string}; Body:{mediaId?:number; kind?:string; message?:string}}>('/api/family/:id/activity',{ config: { minRole: 'member' } }, async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    const member = membership(album,user.id);
    const {mediaId,kind,message} = req.body ?? {};
    if (user.readonly || !member || (member.owner !== user.id && (member.role !== 'add' || kind === 'cover')))
      return reply.code(403).send({error:'没有操作权限'});
    if (!mediaId || !Number.isSafeInteger(mediaId) || !visible(req,[mediaId]).length ||
        !db.prepare('SELECT 1 FROM family_items WHERE album=? AND media_id=?').get(album,mediaId))
      return reply.code(404).send({error:'照片不可用'});
    switch (kind) {
      case 'cover':
        withTransaction(db, () => {
          const changed = db.prepare(`INSERT INTO family_covers(album,media_id) VALUES(?,?) ON CONFLICT(album)
            DO UPDATE SET media_id=excluded.media_id WHERE media_id<>excluded.media_id`).run(album,mediaId).changes;
          if (changed) record(album,mediaId,user.id,kind);
        });
        break;
      case 'like': record(album,mediaId,user.id,kind); break;
      case 'unlike':
        db.prepare("DELETE FROM family_events WHERE album=? AND media_id=? AND actor=? AND kind='like'").run(album,mediaId,user.id);
        break;
      case 'comment':
        if (typeof message !== 'string' || !message.trim() || message.length > 500)
          return reply.code(400).send({error:'请输入 1 至 500 字的评论'});
        if (!commentLimit.reserve(String(user.id))) return reply.code(429).send({error:'评论过于频繁，请稍后再试'});
        record(album,mediaId,user.id,kind,message.trim());
        break;
      default: return reply.code(400).send({error:'无效的操作'});
    }
    return {ok:true};
  });
}
