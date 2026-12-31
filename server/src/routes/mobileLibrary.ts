import { registerPickDrafts } from './pickDrafts.js';
import { isDeepStrictEqual } from 'node:util';
import { initialAdjustments } from '../../../shared/photoAdjustments.js';
import { statfs } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { catalogSummaryCache } from '../db/catalogRevisions.js';
import { withTransaction } from '../db/connection.js';
import { sourceRevision, contentKey, currentVersion } from '../db/mobileVersion.js';
import { buildScopedMediaFilter, getMediaItemsByIds } from '../db/queries.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';

interface Change {
  kind: string;
  item: number;
  revision: number;
  payload: string;
  mtime?: number;
  bytes?: number;
  contentKey?: string;
  sourceVersion?: string;
}

function samePayload(previous: unknown, change: Change) {
  if (previous === change.payload) return true;
  if (typeof previous !== 'string' || change.kind !== 'adjust') return false;
  try {
    const old = JSON.parse(previous);
    if (!old || typeof old !== 'object' || Array.isArray(old)) return false;
    return isDeepStrictEqual(
      { ...initialAdjustments, ...old },
      { ...initialAdjustments, ...JSON.parse(change.payload) },
    );
  } catch {
    return false;
  }
}

function account(req: FastifyRequest) {
  const auth = getRequestAuth(req);
  if (!auth?.authenticated || !auth.currentUser) throw Object.assign(new Error('请登录'), {statusCode:401});
  return { id: auth.currentUser.id ?? 0, readonly: auth.currentUser.role === 'viewer' };
}

function validate(change: Change): boolean {
  if (!change || typeof change.payload !== 'string' || change.payload.length > 16384 ||
      !Number.isSafeInteger(change.revision) || change.revision < 0 || !Number.isSafeInteger(change.item) ||
      (change.kind === 'layout' ? change.item !== 0 : change.item < 1)) return false;
  let data: Record<string, unknown>;
  try { data = JSON.parse(change.payload); } catch { return false; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const keys = (...allowed: string[]) => Object.keys(data).every(k => allowed.includes(k));
  const number = (v: unknown, min: number, max: number) => typeof v === 'number' && v >= min && v <= max;
  switch (change.kind) {
    case 'layout':
      return keys('order','hidden','pins') && typeof data.order === 'string' && typeof data.hidden === 'string' &&
        data.order.length < 400 && data.hidden.length < 400 && Array.isArray(data.pins) &&
        data.pins.every(k=>typeof k === 'string' && /^[0-9a-f]{64}$/.test(k));
    case 'wall': return keys('source') && (data.source === 'all' || data.source === 'nas');
    case 'progress': return keys('seconds') && number(data.seconds,0,31536000);
    case 'review':
      return keys('pending','kept','ignored') && typeof data.pending === 'boolean' &&
        [data.kept,data.ignored].every(arr=> Array.isArray(arr) && arr.every(s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s)));
    case 'adjust':
      return keys('turn','exposure','crop','x','y','ratio','filter','brightness','contrast','saturation','warmth','vertical','horizontal',
        'cropHeight','flipH','flipV','angle','highlights','shadows','sharpness','vignette') &&
        Number.isInteger(data.turn) && number(data.turn,0,3) && number(data.exposure,-2,2) && number(data.crop,0.25,1) &&
        number(data.x,0,1) && number(data.y,0,1) && typeof data.ratio === 'string' &&
        (data.cropHeight === undefined || number(data.cropHeight,0.25,1)) &&
        ['原比例','自由','方形','横幅','竖幅'].includes(data.ratio) && typeof data.filter === 'string' &&
        ['原色','黑白','鲜明','怀旧','冷调'].includes(data.filter) &&
        ['flipH','flipV'].every(k=>data[k] === undefined || typeof data[k] === 'boolean') &&
        (data.angle === undefined || number(data.angle,-45,45)) &&
        ['sharpness','vignette'].every(k=>data[k] === undefined || number(data[k],0,1)) &&
        ['brightness','warmth','vertical','horizontal','highlights','shadows'].every(k=>data[k] === undefined || number(data[k],-1,1)) &&
        ['contrast','saturation'].every(k=>data[k] === undefined || number(data[k],0,2));
    default: return false;
  }
}

export function registerMobileLibrary(app: FastifyInstance, db: DatabaseSync, dataDir: string) {
  registerPickDrafts(app, db, account);
  const scope = (req:FastifyRequest) => buildScopedMediaFilter(db,'m',getAllowedLibraryIds(req),
    {kind:'global', unlockedKeys:getUnlockedFolderKeys(req)});
  const items = (req:FastifyRequest, ids:number[]) => getMediaItemsByIds(db,ids,{
    includeUnlockedForSync:true, allowedLibraryIds:getAllowedLibraryIds(req) ?? undefined, unlockedFolderKeys:[...getUnlockedFolderKeys(req)],
  },true);

  app.get('/api/mobile/capacity', { config: { minRole: 'viewer' } }, async req => {
    account(req);
    const info = await statfs(dataDir).catch(()=>null);
    if (!info || info.bsize <= 0 || info.blocks <= 0) return { total:null, free:null };
    return { total:info.blocks*info.bsize, free:info.bavail*info.bsize };
  });

  const readOverview = catalogSummaryCache<{ months: object[]; devices: object[]; visits: object[] }>(['media', 'privacy'], 4);

  // Statistics span the full authorized collection, independently of the loaded timeline page.
  app.get<{Querystring:{year?:string}}>('/api/mobile/overview', { config: { minRole: 'viewer' } }, async (req,reply) => {
    account(req);
    const year = req.query.year;
    if (year !== undefined && (typeof year !== 'string' || !/^\d{4}$/.test(year))) return reply.code(400).send({error:'无效的年份'});
    const allowed = scope(req);
    const unscopedFull = year === undefined && !Array.isArray(getAllowedLibraryIds(req));
    const yearFilter =
      year === undefined
        ? ''
        : ` AND ((m.estimated_period IS NULL AND m.month_bucket BETWEEN ? AND ?)
        OR (substr(m.estimated_period,1,4) BETWEEN '0001' AND ? AND substr(m.estimated_period,6,4)>=?))`;
    const whereScan = `FROM media m WHERE ${unscopedFull ? '+m.deleted_at' : 'm.deleted_at'} IS NULL ${allowed.andSql}${yearFilter}`;
    const whereIndexed = `FROM media m WHERE m.deleted_at IS NULL ${allowed.andSql}${yearFilter}`;
    const params = [...allowed.params,...(year === undefined ? [] : [year+'-01',year+'-12',year,year])];
    return readOverview(db, JSON.stringify([whereIndexed, params]), () => {
      const months = db.prepare(`SELECT COALESCE(m.estimated_period,m.month_bucket) AS month,m.media_type AS type,COUNT(*) AS count,
        SUM(m.file_size+COALESCE(m.live_photo_size,0)) AS bytes ${whereScan}
        GROUP BY COALESCE(m.estimated_period,m.month_bucket),m.media_type ORDER BY month DESC,type`).all(...params);
      const devices = db.prepare(`SELECT TRIM(COALESCE(NULLIF(m.camera_model,''),m.camera_make)) AS name,COUNT(*) AS count
        ${whereScan} AND TRIM(COALESCE(NULLIF(m.camera_model,''),m.camera_make,'')) <> ''
        GROUP BY name ORDER BY count DESC,name LIMIT 30`).all(...params);
      const visits = db.prepare(`SELECT COALESCE(m.estimated_period,m.day_bucket) AS day,m.location_name AS city,COUNT(*) AS count,
        AVG(m.gps_lat) AS latitude,AVG(m.gps_lng) AS longitude,MIN(m.taken_at_ts) AS taken
        ${whereIndexed} AND m.location_name IS NOT NULL AND m.location_name != '' GROUP BY COALESCE(m.estimated_period,m.day_bucket),m.location_name ORDER BY taken,city`).all(...params);
      return {months,devices,visits};
    });
  });

  // A newly available digest is not an edit. A replaced original, including the motion
  // component, must not inherit a prior revision even when size and mtime are unchanged.
  const joined = 'mobile_state s LEFT JOIN media m ON s.item=m.id LEFT JOIN live_fingerprints lf ON lf.media_id=m.id';

  // One current version per account and key. Never send credentials, vault material,
  // local asset identifiers or a user's data to a different account.
  // A lightbox needs one account-scoped revision, never the entire sync log.
  app.get<{Params:{id:string}}>('/api/mobile/adjust/:id', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const user = account(req);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(400).send({error:'照片编号无效'});
    const photo = items(req, [id])[0];
    if (!photo || photo.isMissing || photo.mediaType !== 'photo') return reply.code(404).send({error:'照片不可用'});
    const allowed = scope(req);
    const entry = db.prepare(`SELECT s.revision,s.item,s.kind,s.payload FROM ${joined}
      WHERE s.account=? AND s.kind='adjust' AND s.item=? AND m.deleted_at IS NULL
      AND ${currentVersion} ${allowed.andSql}`).get(user.id, id, ...allowed.params);
    reply.header('Cache-Control', 'no-store');
    return { photo, entry, readonly: user.readonly };
  });

  app.get<{Querystring:{after?:string}}>('/api/mobile/sync',{ config: { minRole: 'viewer' } }, async (req,reply) => {
    const user = account(req);
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after<0) return reply.code(400).send({error:'同步位置无效'});
    const allowed = scope(req);
    const rows = db.prepare(`SELECT s.revision,s.item,s.kind,s.payload FROM ${joined}
      WHERE s.account=? AND s.revision>? AND
      (s.item=0 OR (m.id IS NOT NULL AND m.deleted_at IS NULL AND ${currentVersion} ${allowed.andSql})) ORDER BY s.revision LIMIT 129`)
      .all(user.id,after,...allowed.params);
    const changes = rows.slice(0,128);
    return {changes, more:rows.length>128, photos:items(req,changes.map(c=>Number(c.item))), readonly:user.readonly};
  });

  app.post<{Body:{changes?:Change[]}}>('/api/mobile/sync',{ config: { minRole: 'member' } }, async (req,reply) => {
    const user = account(req);
    if (user.readonly) return reply.code(403).send({error:'账号只读'});
    const changes = req.body?.changes;
    if (!Array.isArray(changes) || changes.length<1 || changes.length>100 || !changes.every(validate) ||
        new Set(changes.map(c=>c.kind === 'wall' ? 'wall' : c.kind+':'+c.item)).size !== changes.length)
      return reply.code(400).send({error:'同步记录无效'});
    const photos = new Map(items(req,changes.map(c=>c.item)).map(p=>[p.id,p]));
    if (changes.some(c=>c.item && (!photos.has(c.item) || photos.get(c.item)?.isMissing || photos.get(c.item)?.mtimeMs !== c.mtime || photos.get(c.item)?.fileSize !== c.bytes ||
        (c.sourceVersion !== undefined && c.sourceVersion !== photos.get(c.item)?.sourceVersion) ||
        (c.contentKey !== undefined && c.contentKey !== photos.get(c.item)?.contentKey))))
      return reply.code(409).send({error:'照片已更改或不可用，请刷新后再同步'});
    if (changes.some(c => (c.kind === 'progress' && photos.get(c.item)?.mediaType !== 'video') ||
        (c.kind === 'adjust' && photos.get(c.item)?.mediaType !== 'photo')))
      return reply.code(400).send({error:'记录与媒体类型不符'});
    const read = db.prepare(`SELECT s.revision,s.payload FROM ${joined}
      WHERE s.account=? AND s.kind=? AND s.item=? AND (s.item=0 OR (${currentVersion}))`);
    // A previous bookmark might have disappeared from this account's visible libraries.
    // Allow replacing it without exposing its item id, revision or payload.
    const allowed = scope(req);
    const wall = db.prepare(`SELECT s.revision,s.payload,s.item FROM ${joined}
      WHERE s.account=? AND s.kind='wall' AND m.deleted_at IS NULL AND ${currentVersion} ${allowed.andSql}`);
    const write = db.prepare(`INSERT OR REPLACE INTO mobile_state(account,kind,item,payload,changed_ms,source_revision,content_key)
      SELECT ?,?,?,?, ?, ${sourceRevision}, ${contentKey} FROM (SELECT ? AS item) p
      LEFT JOIN media m ON p.item=m.id LEFT JOIN live_fingerprints lf ON lf.media_id=m.id`);
    const result = withTransaction(db,()=>changes.map(c=>{
      const current = c.kind === 'wall' ? wall.get(user.id,...allowed.params) : read.get(user.id,c.kind,c.item);
      const same = current && samePayload(current.payload, c) && (c.kind !== 'wall' || current.item === c.item);
      const conflict = !same && Number(current?.revision ?? 0) !== c.revision;
      const revision = conflict || same ? Number(current?.revision ?? 0) :
        Number(write.run(user.id,c.kind,c.item,c.payload,Date.now(),c.item).lastInsertRowid);
      return {kind:c.kind,item:c.item,revision,conflict};
    }));
    return {result};
  });
}
