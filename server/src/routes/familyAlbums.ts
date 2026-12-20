import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { buildScopedMediaFilter } from '../db/queries.js';
import { withTransaction } from '../db/connection.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';
import { parsePositiveIdArray } from './routeUtils.js';
import { registerFamilyPicks } from './familyPicks.js';

// Family membership grants access to the collection only. Library and folder
// permissions still apply to each photo, including after membership changes.
export function registerFamilyAlbums(app: FastifyInstance, db: DatabaseSync) {
  const account = (req: FastifyRequest) => {
    const auth = getRequestAuth(req);
    const user = auth?.currentUser;
    if (!auth?.authenticated || !user) throw Object.assign(new Error('请登录'), { statusCode: 401 });
    return { id: user.id ?? 0, readonly: user.role === 'viewer' };
  };
  function visible(req: FastifyRequest, ids: number[]) {
    if (!ids.length) return [];
    const scope = buildScopedMediaFilter(db,'m',getAllowedLibraryIds(req));
    return db.prepare(`SELECT m.id FROM media m WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?))
      ${scope.andSql} ORDER BY m.taken_at_ts DESC,m.id DESC`)
      .all(JSON.stringify(ids),...scope.params).map(row => Number(row.id));
  }
  function membership(album: number, account: number) {
    return db.prepare(`SELECT a.owner,r.role FROM family_albums a LEFT JOIN family_roles r
      ON r.album=a.id AND r.user_id=? WHERE a.id=? AND (a.owner=? OR r.role IS NOT NULL)`).get(account, album, account);
  }
  function record(album: number, media: number, actor: number, kind: string, message: string | null = null) {
    db.prepare(`INSERT OR IGNORE INTO family_events(album,media_id,actor,created_ms,kind,message)
      VALUES(?,?,?,?,?,?)`).run(album, media, actor, Date.now(), kind, message);
  }

  registerFamilyPicks(app, db, {account, membership, visible});

  // Retain the additions-only response for older clients. New clients can
  // opt in to visible reactions and comments using the same monotone cursor.
  app.get<{Querystring:{interactions?:string}}>('/api/family/updates', async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const interactions = req.query.interactions === '1';
    const { id } = account(req);
    const scope = buildScopedMediaFilter(db, 'm', getAllowedLibraryIds(req));
    const updates = db.prepare(`SELECT e.album, MAX(e.id) AS latest
      ${interactions ? ", MAX(CASE WHEN e.kind='add' THEN e.id END) AS added, MAX(CASE WHEN e.kind<>'add' THEN e.id END) AS reacted" : ""} FROM family_events e
      JOIN family_albums a ON a.id=e.album JOIN media m ON m.id=e.media_id
      WHERE ${interactions ? '' : "e.kind='add' AND "} e.actor<>? AND m.deleted_at IS NULL AND (a.owner=? OR EXISTS
        (SELECT 1 FROM family_roles r WHERE r.album=a.id AND r.user_id=?))
      ${scope.andSql} GROUP BY e.album`).all(id,id,id,...scope.params);
    return { updates };
  });
  app.get('/api/family', async req => {
    const user = account(req);
    const rows = db.prepare(`SELECT a.*, r.role FROM family_albums a LEFT JOIN family_roles r
      ON r.album=a.id AND r.user_id=? WHERE a.owner=? OR r.role IS NOT NULL ORDER BY a.id DESC`).all(user.id, user.id);
    return { canCreate: !user.readonly, albums: rows.map(a => {
      const role = user.readonly ? 'read' : a.owner === user.id ? 'owner' : a.role;
      const ids = db.prepare('SELECT media_id FROM family_items WHERE album=?').all(a.id).map(r => Number(r.media_id));
      const members = role === 'owner' ? db.prepare(`SELECT u.username,r.role FROM family_roles r
        JOIN users u ON u.id=r.user_id WHERE r.album=? ORDER BY u.username`).all(a.id) : [];
      const shown = visible(req,ids);
      const cover = db.prepare('SELECT media_id FROM family_covers WHERE album=?').get(a.id);
      const coverId = cover && shown.includes(Number(cover.media_id)) ? cover.media_id : (shown[0] ?? null);
      return { id: a.id, name: a.name, ids: shown, role, members, coverId, activity: true, picks: true, annual: true };
    }) };
  });
  app.post<{Body: {name?: string}}>('/api/family', async (req, reply) => {
    const user = account(req);
    if (user.readonly) return reply.code(403).send({error:'账号只读'});
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 100) return reply.code(400).send({error:'请填写相册名'});
    const row = db.prepare('INSERT INTO family_albums(name,owner) VALUES(?,?)').run(name,user.id);
    return { id: Number(row.lastInsertRowid) };
  });
  app.post<{Params:{id:string}; Body:{username?:string; role?:string}}>('/api/family/:id/member', async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    if (user.readonly || !db.prepare('SELECT id FROM family_albums WHERE id=? AND owner=?').get(album,user.id))
      return reply.code(403).send({error:'仅相册创建者可管理成员'});
    const {username, role} = req.body ?? {};
    if (typeof username !== 'string' || (role !== 'read' && role !== 'add' && role !== 'remove'))
      return reply.code(400).send({error:'请指定成员和权限'});
    const target = db.prepare('SELECT id, role, is_active FROM users WHERE username=?').get(username.trim());
    if (!target || target.id === user.id || (!target.is_active && role !== 'remove'))
      return reply.code(404).send({error:'请选择其他有效成员'});
    if (role === 'add' && target.role === 'viewer') return reply.code(403).send({error:'该账号只读'});
    if (role === 'remove') db.prepare('DELETE FROM family_roles WHERE album=? AND user_id=?').run(album,target.id);
    else db.prepare(`INSERT INTO family_roles(album,user_id,role) VALUES(?,?,?)
      ON CONFLICT(album,user_id) DO UPDATE SET role=excluded.role`).run(album,target.id,role);
    return {ok:true};
  });
  app.post<{Params:{id:string}; Body:{ids?:number[]}}>('/api/family/:id/items',async (req,reply) => {
    const user = account(req);
    const album = Number(req.params.id);
    const allowed = db.prepare(`SELECT id FROM family_albums WHERE id=? AND (owner=? OR EXISTS
      (SELECT 1 FROM family_roles WHERE album=? AND user_id=? AND role='add'))`).get(album,user.id,album,user.id);
    if (user.readonly || !allowed) return reply.code(403).send({error:'没有添加权限'});
    const ids = parsePositiveIdArray(req.body?.ids);
    if (!ids.length || ids.length > 1000) return reply.code(400).send({error:'每次可添加 1 至 1000 项'});
    if (visible(req,ids).length !== ids.length) return reply.code(403).send({error:'部分项目不可用'});
    const add = db.prepare('INSERT OR IGNORE INTO family_items(album,media_id) VALUES(?,?)');
    withTransaction(db, () => {
      for (const id of ids) if (add.run(album, id).changes) record(album,id,user.id,'add');
    });
    return {ok:true};
  });

  app.get<{Params:{id:string}; Querystring:{mediaId?:string; before?:string}}>('/api/family/:id/activity', async (req,reply) => {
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
    const scope = buildScopedMediaFilter(db, 'm', getAllowedLibraryIds(req));
    const rows = db.prepare(`SELECT e.id,e.media_id AS mediaId,e.kind,e.message,e.created_ms AS created,
      e.actor=? AS mine,CASE WHEN e.actor=0 THEN '管理员' ELSE COALESCE(NULLIF(u.display_name,''),u.username,'已注销成员') END AS author
      FROM family_events e JOIN media m ON m.id=e.media_id LEFT JOIN users u ON u.id=e.actor
      WHERE e.album=? AND e.id<? AND m.deleted_at IS NULL ${mediaId === null ? '' : 'AND e.media_id=?'}
      ${scope.andSql} ORDER BY e.id DESC LIMIT 51`)
      .all(user.id,album,before,...(mediaId === null ? [] : [mediaId]),...scope.params);
    return {events:rows.slice(0,50).map(e=>({...e,mine:!!e.mine})),more:rows.length>50,likes,liked};
  });

  app.post<{Params:{id:string}; Body:{mediaId?:number; kind?:string; message?:string}}>('/api/family/:id/activity',async (req,reply) => {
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
        record(album,mediaId,user.id,kind,message.trim());
        break;
      default: return reply.code(400).send({error:'无效的操作'});
    }
    return {ok:true};
  });
}
