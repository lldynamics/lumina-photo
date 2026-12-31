import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { catalogRevision } from '../db/catalogRevisions.js';
import { buildScopedMediaFilter } from '../db/queries.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';

// Return only visible IDs. The client intersects these with its usual scoped
// timeline (or AI) results. Device backup receipts never leave the phone.
export function registerSearchConditions(app: FastifyInstance, db: DatabaseSync,
  current?: (req: FastifyRequest, unlocked: string[]) => boolean) {
  let nightScans = 0;
  type Query = {
    album?: string; family?: string; group?: string; city?: string; person?: string; night?: string;
    timeZone?: string; minBytes?: string; unfavorited?: string; screenshotsOrChat?: string;
  };
  app.get<{Querystring:Query}>('/api/mobile/search-conditions', { config: { minRole: 'viewer' } }, async (req,reply) => {
    const auth = getRequestAuth(req);
    const user = auth?.currentUser;
    if (!auth?.authenticated || !user) return reply.code(401).send({error:'请登录'});
    const {album,family,group,city,person,night,timeZone,minBytes,unfavorited,screenshotsOrChat} = req.query;
    const flags = ['family','group','person','night','unfavorited','screenshotsOrChat'];
    const keys = Object.keys(req.query);
    if (!keys.length || keys.some(key => ![...flags,'album','city','timeZone','minBytes'].includes(key)) ||
        flags.some(key => key in req.query && req.query[key as keyof Query] !== '1') ||
        (album !== undefined && album !== 'in' && album !== 'out') ||
        (city !== undefined && (typeof city !== 'string' || city.length > 100 || !city.trim())) ||
        (minBytes !== undefined && (typeof minBytes !== 'string' || !/^[1-9]\d*$/.test(minBytes) || !Number.isSafeInteger(+minBytes))) ||
        (timeZone !== undefined && (!night || typeof timeZone !== 'string' || timeZone.length > 100))) {
      return reply.code(400).send({error:'请检查组合搜索条件'});
    }
    let clock: Intl.DateTimeFormat | undefined;
    if (night) {
      try { clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone }); }
      catch { return reply.code(400).send({error:'请检查所选时区'}); }
    }
    const privacy = clock ? catalogRevision(db, ['privacy']) : null;
    const scope = buildScopedMediaFilter(db,'m',getAllowedLibraryIds(req),{kind:'global',unlockedKeys:family ? undefined : getUnlockedFolderKeys(req)});
    const extra: string[] = [];
    const args: (number|string)[] = [];
    if (city) {
      // Same component boundaries as SearchConditions.matchesCity in the app.
      // A landmark may follow the city in a manually assigned place.
      const value = city.trim().replaceAll(' ', '').replace(/市$/, '');
      if (!value) return reply.code(400).send({error:'请检查城市名称'});
      const place = "('·' || replace(m.location_name, ' ', '') || '·')";
      extra.push(`(instr(${place},?) > 0 OR instr(${place},?) > 0)`);
      args.push(`·${value}·`, `·${value}市·`);
    }
    if (album) {
      const exists = 'EXISTS (SELECT 1 FROM album_media am WHERE am.media_id=m.id)';
      extra.push(album === 'out' ? 'NOT '+exists : exists);
    }
    if (family) {
      extra.push(`EXISTS (SELECT 1 FROM family_items i JOIN family_albums a ON a.id=i.album
        WHERE i.media_id=m.id AND (a.owner=? OR EXISTS (SELECT 1 FROM family_members r WHERE r.album=a.id AND r.user_id=?)))`);
      args.push(user.id ?? 0,user.id ?? 0);
    }
    if (group || person) {
      extra.push("m.media_type='photo' AND EXISTS (SELECT 1 FROM media_faces f LEFT JOIN people p ON p.id=f.person_id " +
        "WHERE f.media_id=m.id AND COALESCE(p.is_hidden,0)=0 LIMIT 1 OFFSET ?)");
      args.push(group ? 1 : 0);
    }
    if (unfavorited) extra.push('m.is_favorite=0');
    if (minBytes) { extra.push('m.file_size >= ?'); args.push(+minBytes); }
    if (screenshotsOrChat) {
      extra.push("m.media_type='photo' AND (m.is_screenshot=1 OR m.filename LIKE 'mmexport%' OR " +
        "m.filename LIKE '%wechat%' OR m.filename LIKE '%微信%' OR lower(substr(m.filename,1,9))='wx_camera' OR " +
        "m.folder_path LIKE '%微信%' OR m.folder_path LIKE '%wechat%')");
    }
    if (night) extra.push('m.estimated_period IS NULL AND m.taken_at_ts BETWEEN -8640000000000000 AND 8640000000000000');
    const query = 'SELECT m.id,m.taken_at_ts FROM media m WHERE m.deleted_at IS NULL ' + scope.andSql +
      ' AND ' + extra.join(' AND ');
    const ids: number[] = [];
    if (!clock) {
      for (const row of db.prepare(query + ' ORDER BY m.id').iterate(...scope.params,...args)) ids.push(Number(row.id));
    } else {
      if (nightScans >= 2) return reply.code(429).send({error:'夜间照片检索繁忙，请稍后重试'});
      nightScans++;
      try {
        const unlocked = [...getUnlockedFolderKeys(req)];
        const page = db.prepare(query + ' AND m.id > ? ORDER BY m.id LIMIT 1024');
        let last = 0;
        for (;;) {
          const rows = page.all(...scope.params,...args,last);
          for (const row of rows) {
            last = Number(row.id);
            const hour = Number(clock.format(Number(row.taken_at_ts)));
            if (hour < 6 || hour >= 18) ids.push(last);
          }
          if (rows.length === 1024) await new Promise<void>(resolve => setImmediate(resolve));
          if (reply.raw.destroyed) return;
          if (privacy !== catalogRevision(db, ['privacy']) || (current && !current(req, unlocked))) {
            return reply.code(403).send({error:'访问权限已变化，请重新检索'});
          }
          if (rows.length < 1024) break;
        }
      } finally { nightScans--; }
    }
    return reply.header('Cache-Control','private, no-store').send({ids});
  });
}
