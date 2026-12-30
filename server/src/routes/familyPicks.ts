import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { withTransaction } from '../db/connection.js';
import { buildPrivacySqlCondition } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds } from './auth.js';

type Access = {
  account(req: FastifyRequest): {id: number; readonly: boolean};
  membership(album: number, account: number): Record<string, SQLOutputValue> | undefined;
  visible(req: FastifyRequest, ids: number[]): number[];
};
type Params = {id: string};
type Cut = {
  kind: 'trip' | 'movie'; version: number; title: string; ids: number[];
  rebuildStamp?: string;
  seconds: number; portrait: boolean; fade: boolean; sound: string; hd: boolean;
};

function validCut(value: Cut): boolean {
  return !!value && (value.kind === 'trip' || value.kind === 'movie') &&
    Number.isSafeInteger(value.version) && value.version >= 0 &&
    typeof value.title === 'string' && value.title.trim().length > 0 && Array.from(value.title).length <= 60 &&
    Array.isArray(value.ids) && value.ids.length > 0 && value.ids.length <= (value.kind === 'trip' ? 1000 : 120) &&
    value.ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(value.ids).size === value.ids.length &&
    Number.isInteger(value.seconds) && value.seconds >= 2 && value.seconds <= 8 &&
    ['舒缓','轻快','无配乐'].includes(value.sound) &&
    [value.hd,value.fade,value.portrait].every(v => typeof v === 'boolean');
}

// The poll, travel collection and movie storyboard never make an item visible
// to another member. Only reveal or replace a complete cut within the caller's scope.
export function registerFamilyPicks(app: FastifyInstance, db: DatabaseSync, access: Access) {
  function member(req: FastifyRequest, album: number) {
    const user = access.account(req);
    const grant = Number.isSafeInteger(album) && album > 0 ? access.membership(album, user.id) : null;
    if (!grant) throw Object.assign(new Error('未加入家庭相册'), {statusCode:403});
    const owner = !user.readonly && grant.owner === user.id;
    return { id: user.id, owner, edit: owner || (!user.readonly && grant.role === 'add') };
  }

  function visibleItems(req: FastifyRequest, album: number, ids?: number[]) {
    const rows = db.prepare(`SELECT f.media_id, m.media_type FROM family_items f JOIN media m ON m.id=f.media_id
      WHERE f.album=? AND (? IS NULL OR f.media_id IN (SELECT value FROM json_each(?)))`)
      .all(album, ids ? 1 : null, JSON.stringify(ids ?? []));
    const types = new Map(rows.map(row => [Number(row.media_id), row.media_type === 'video']));
    const allowed = access.visible(req, [...types.keys()]);
    return new Map(allowed.map(id => [id, types.get(id)!]));
  }

  function pollFor(album: number) {
    return db.prepare('SELECT id,closes_ms AS closes FROM family_polls WHERE album=?').get(album);
  }
  function pages(album: number, kind: string) {
    return db.prepare('SELECT media_id FROM family_pages WHERE album=? AND kind=? ORDER BY position')
      .all(album,kind).map(row => Number(row.media_id));
  }
  function liveGlobalPages(album: number, kind: string) {
    const privacy = buildPrivacySqlCondition(db, 'm', { kind: 'global' });
    const privacyAnd = privacy.clause ? ` AND ${privacy.clause}` : '';
    return db.prepare(
      `SELECT p.media_id FROM family_pages p JOIN media m ON m.id=p.media_id
       WHERE p.album=? AND p.kind=? AND m.deleted_at IS NULL${privacyAnd}
       ORDER BY p.position`,
    ).all(album, kind, ...privacy.params).map(row => Number(row.media_id));
  }

  // A missing page must not make an existing work look like a new project.
  // Only its owner, with access to every library, can explicitly replace it.
  function rebuildStamp(req: FastifyRequest, album: number, kind: string, version: number, ids: number[], live: number[]) {
    if (!ids.length || ids.length === live.length) return;
    const libs = getAllowedLibraryIds(req);
    if (libs !== null) {
      const rows = db.prepare('SELECT DISTINCT library_id FROM media WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(ids));
      if (rows.some(row => !libs.includes(Number(row.library_id)))) return;
    }
    return createHash('sha256').update(JSON.stringify([album, kind, version, ids, live])).digest('hex');
  }

  // Virtual albums are recomputed from currently visible members of the
  // parent album. No copies, changes to membership or calendar writes.
  app.get<{Params:Params}>('/api/family/:id/years', { config: { minRole: 'viewer' } }, async (req,reply) => {
    const album = Number(req.params.id);
    member(req,album);
    const allowed = visibleItems(req,album);
    const rows = db.prepare("SELECT id, CASE WHEN day_bucket GLOB '[0-9][0-9][0-9][0-9]-??-??' " +
      "THEN substr(day_bucket,1,4) ELSE strftime('%Y',taken_at_ts/1000.0,'unixepoch','localtime') END AS year " +
      "FROM media WHERE estimated_period IS NULL AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?)) " +
      "ORDER BY taken_at_ts DESC, id DESC").iterate(JSON.stringify([...allowed.keys()]));
    const output = new Map<number,number[]>();
    for (const row of rows) {
      const year = Number(row.year);
      if (year < 1000 || year > 9999) continue;
      if (!output.has(year)) output.set(year, []);
      output.get(year)!.push(Number(row.id));
    }
    const years = Array.from(output, ([year, ids]) => ({year,ids})).sort((a,b) => b.year-a.year);
    return reply.header('Cache-Control','private, no-store').send({years});
  });

  app.get<{Params:Params}>('/api/family/:id/picks', { config: { minRole: 'viewer' } }, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const album = Number(req.params.id);
    const user = member(req,album);
    const shown = visibleItems(req,album);
    const poll = pollFor(album);
    const votes = poll ? db.prepare(`SELECT v.media_id,v.actor FROM family_votes v
      LEFT JOIN users u ON u.id=v.actor WHERE v.poll=? AND (v.actor=0 OR (u.is_active=1 AND u.role<>'viewer'))`)
      .all(poll.id) : [];
    const voters = new Set<number>();
    const counts = new Map<number,number>();
    const mine = new Set<number>();
    for (const row of votes) {
      const id = Number(row.media_id);
      if (!shown.has(id)) continue;
      counts.set(id,(counts.get(id) ?? 0)+1);
      voters.add(Number(row.actor));
      if (row.actor === user.id) mine.add(id);
    }
    const items = Array.from(shown, ([id,video]) => ({id,video,count:counts.get(id) ?? 0,mine:mine.has(id)}));
    items.sort((a,b) => b.count-a.count);
    const projects = [];
    const restricted = [];
    const rebuild: Record<string, {version: number; stamp: string}> = {};
    for (const project of db.prepare('SELECT kind,title,version,settings FROM family_projects WHERE album=?').all(album)) {
      const kind = String(project.kind);
      const ids = pages(album, kind);
      if (ids.length === 0) continue;
      if (ids.some(id => !shown.has(id))) {
        const live = liveGlobalPages(album, kind);
        const version = Number(project.version);
        const stamp = user.owner && live.every(id => shown.has(id)) && rebuildStamp(req, album, kind, version, ids, live);
        if (stamp) rebuild[kind] = {version, stamp};
        else restricted.push(project.kind);
        continue;
      }
      projects.push({kind:project.kind,title:project.title,version:project.version,ids,...JSON.parse(String(project.settings))});
    }
    return {poll:poll ?? null,now:Date.now(),owner:user.owner,edit:user.edit,participants:voters.size,items,projects,restricted,rebuild};
  });

  app.post<{Params:Params;Body:{closes:number;previous:number}}>('/api/family/:id/picks/deadline', { config: { minRole: 'member' } }, async (req,reply) => {
    const album = Number(req.params.id);
    if (!member(req,album).owner) return reply.code(403).send({error:'仅创建者可设置截止时间'});
    const {closes,previous} = req.body ?? {};
    if (!Number.isSafeInteger(closes) || closes <= Date.now() || closes > 8640000000000000)
      return reply.code(400).send({error:'请选择将来的截止时间'});
    const updated = withTransaction(db, () => {
      const current = pollFor(album);
      if ((current?.closes ?? 0) !== previous) return false;
      db.prepare(`INSERT INTO family_polls(album,closes_ms) VALUES(?,?)
        ON CONFLICT(album) DO UPDATE SET closes_ms=excluded.closes_ms`).run(album,closes);
      return true;
    });
    if (!updated) return reply.code(409).send({error:'截止时间已变更，请刷新'});
    return {ok:true};
  });

  app.post<{Params:Params;Body:{poll:number;mediaId:number;selected:boolean}}>('/api/family/:id/picks/vote', { config: { minRole: 'member' } }, async (req,reply) => {
    const album = Number(req.params.id);
    const user = member(req,album);
    if (!user.edit) return reply.code(403).send({error:'仅可添加成员能投票'});
    const {poll,mediaId,selected} = req.body ?? {};
    if (!Number.isSafeInteger(poll) || !Number.isSafeInteger(mediaId) || mediaId < 1 || typeof selected !== 'boolean')
      return reply.code(400).send({error:'选片参数无效'});
    if (!visibleItems(req,album,[mediaId]).has(mediaId)) return reply.code(404).send({error:'项目不可用'});
    const accepted = withTransaction(db, () => {
      const current = pollFor(album);
      if (current?.id !== poll || Number(current.closes) <= Date.now()) return false;
      if (selected) db.prepare('INSERT OR IGNORE INTO family_votes(poll,album,media_id,actor) VALUES(?,?,?,?)')
        .run(poll,album,mediaId,user.id);
      else db.prepare('DELETE FROM family_votes WHERE poll=? AND media_id=? AND actor=?').run(poll,mediaId,user.id);
      return true;
    });
    if (!accepted) return reply.code(409).send({error:'选片已截止或状态发生变化'});
    return {ok:true};
  });

  app.post<{Params:Params;Body:Cut}>('/api/family/:id/picks/project', { config: { minRole: 'member' } }, async (req,reply) => {
    const album = Number(req.params.id);
    const actor = member(req,album);
    if (!actor.edit) return reply.code(403).send({error:'没有共同制作权限'});
    if (!validCut(req.body)) return reply.code(400).send({error:'请核对共同作品设置'});
    const {kind,title,version,ids,seconds,portrait,fade,hd,sound} = req.body;
    let nextVersion = version + 1;
    const result = withTransaction(db, () => {
      const current = db.prepare('SELECT version FROM family_projects WHERE album=? AND kind=?').get(album,kind);
      const existingAll = pages(album, kind);
      const existingLive = liveGlobalPages(album, kind);
      const check = [...new Set([...ids, ...existingLive])];
      const allowed = visibleItems(req,album,check);
      if (allowed.size !== check.length) return 403;
      const expectedVersion = current ? Number(current.version) : 0;
      if (current && (!existingAll.length || existingAll.length !== existingLive.length)) {
        if (!actor.owner || !req.body.rebuildStamp) return 403;
        const stamp = rebuildStamp(req, album, kind, expectedVersion, existingAll, existingLive);
        if (!stamp) return 403;
        if (req.body.rebuildStamp !== stamp) return 409;
      } else if (req.body.rebuildStamp !== undefined) return 409;
      if (expectedVersion !== version) return 409;
      if (kind === 'movie' && ids.some(id => allowed.get(id))) return 400;
      nextVersion = expectedVersion + 1;
      db.prepare('DELETE FROM family_pages WHERE album=? AND kind=?').run(album,kind);
      db.prepare(`INSERT INTO family_projects(album,kind,version,title,settings) VALUES(?,?,?,?,?)
        ON CONFLICT(album,kind) DO UPDATE SET version=excluded.version,title=excluded.title,settings=excluded.settings`)
        .run(album,kind,nextVersion,title.trim(),JSON.stringify({seconds,portrait,fade,hd,sound}));
      const insert = db.prepare('INSERT INTO family_pages(album,kind,position,media_id) VALUES(?,?,?,?)');
      ids.forEach((id,index) => insert.run(album,kind,index,id));
      return 200;
    });
    if (result === 409) return reply.code(409).send({error:'其他成员已更新作品，请刷新'});
    if (result === 403) return reply.code(403).send({error:'作品包含不可用的项目'});
    if (result === 400) return reply.code(400).send({error:'回忆视频只支持照片'});
    return {ok:true,version:nextVersion};
  });
}
