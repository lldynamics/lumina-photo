import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TriageSnapshot, TriageExchange } from '../types.js';
import { withTransaction } from '../db/connection.js';
import { validMediaVersions, visibleMediaVersions } from '../db/timelineQueries.js';
import { getAllowedLibraryIds } from './auth.js';
import { SlidingWindowRateLimiter } from '../services/cryptoAuth.js';

const maxItems = 100_000;
const path = '/api/mobile/pick-draft';
const changed = () => Object.assign(new Error('另一台设备更新了进度，请重新读取后再决定是否覆盖'), { statusCode: 409 });

function valid(d: TriageSnapshot): boolean {
  if (!d || typeof d !== 'object' || !validMediaVersions(d.ids, d.versions, maxItems) ||
      typeof d.marks !== 'string' || d.marks.length > d.ids.length || !/^[ksft]*$/.test(d.marks) ||
      (d.batchSize !== 0 && d.batchSize !== 20) || typeof d.review !== 'boolean' ||
      !Number.isInteger(d.batchStart) || d.batchStart < 0 || d.batchStart > d.marks.length ||
      (d.selectionRevision !== undefined && (!Number.isSafeInteger(d.selectionRevision) || d.selectionRevision < 0)) ||
      Object.keys(d).some(k => !['ids','versions','marks','preferred','batchSize','batchStart','review','selectionRevision'].includes(k))) return false;
  if (d.preferred !== undefined && (!d.ids.includes(d.preferred) || d.marks[d.ids.indexOf(d.preferred)] === 't')) return false;
  // Unvisited, not-yet-loaded pages can be bound here. Never bind an old
  // decision, the current card or the preferred item to a new original.
  return d.ids.every((id,i) => (i > d.marks.length && id !== d.preferred) || !!d.versions[id]);
}

// Query only the scan identity. A personal folder unlock isn't transferable.
// Recheck both parts of a Live Photo, even on a read after a permission change.
function visible(db: DatabaseSync, req: FastifyRequest, draft: TriageSnapshot): TriageSnapshot {
  const versions = visibleMediaVersions(db, draft.ids, getAllowedLibraryIds(req), draft.versions, false, draft.selectionRevision);
  const ids: number[] = [];
  let marks = '', batchStart = 0;
  draft.ids.forEach((id,i) => {
    if (!versions[id]) return;
    ids.push(id);
    if (i < draft.marks.length) marks += draft.marks[i];
    if (i < draft.batchStart) batchStart++;
  });
  const preferred = draft.preferred && versions[draft.preferred] ? draft.preferred : undefined;
  return { ids, versions, marks, preferred, batchSize: draft.batchSize, batchStart, review: draft.review };
}

export function registerPickDrafts(app: FastifyInstance, db: DatabaseSync,
  account: (req: FastifyRequest) => { id: number; readonly: boolean }) {
  const limit = new SlidingWindowRateLimiter(30, 60_000);
  const reads = new SlidingWindowRateLimiter(60, 60_000);
  const read = (id: number) => db.prepare('SELECT revision, saved_ms, payload FROM pick_drafts WHERE account=?').get(id);
  // Opening the progress panel should not download or rehash a 100k-card
  // payload. Historical counts describe the save, never current access.
  const header = (id: number) => db.prepare(
    'SELECT revision, saved_ms, item_count, seen_count FROM pick_drafts WHERE account=?'
  ).get(id);
  app.get<{Querystring: {summary?:string}}>(path, { config: { minRole: 'viewer' } }, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const user = account(req);
    if (user.readonly) return reply.code(403).send({error:'账号只读'});
    if (!reads.reserve(String(user.id))) return reply.code(429).send({error:'读取过于频繁，请稍后重试'});
    if (req.query.summary === '1') {
      const info = header(user.id);
      if (!info) return { revision: null, removed: 0 };
      if (info.item_count != null && info.seen_count != null) return {
        revision: String(info.revision), savedAt: Number(info.saved_ms), removed: 0,
        summary: { count: Number(info.item_count), viewed: Number(info.seen_count) },
      } satisfies TriageExchange;
    }
    const row = read(user.id);
    if (!row) return { revision: null, removed: 0 };
    const saved = JSON.parse(String(row.payload)) as TriageSnapshot;
    const current = visible(db, req, saved);
    return { revision: String(row.revision), savedAt: Number(row.saved_ms),
      removed: saved.ids.length - current.ids.length, draft: current.ids.length ? current : undefined } satisfies TriageExchange;
  });

  type Write = { revision: string | null; draft: TriageSnapshot | null; summary?: boolean };
  app.post<{Body: Write}>(path, { config: { minRole: 'member' }, bodyLimit: 12 * 1024 * 1024 }, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const user = account(req);
    if (user.readonly) return reply.code(403).send({error:'账号只读'});
    if (!limit.reserve(String(user.id))) return reply.code(429).send({error:'同步过于频繁，请稍后重试'});
    const { draft, revision } = req.body ?? {};
    if ((revision !== null && typeof revision !== 'string') || (draft !== null && !valid(draft))) {
      return reply.code(400).send({error:'请核对挑片范围、进度和原件版本（最多 10 万项）'});
    }
    return withTransaction(db, (): TriageExchange => {
      if ((header(user.id)?.revision ?? null) !== revision) throw changed();
      if (draft === null) {
        db.prepare('DELETE FROM pick_drafts WHERE account=?').run(user.id);
        return { revision: null, removed: 0 };
      }
      const snapshot = visible(db, req, draft);
      if (snapshot.ids.length !== draft.ids.length) {
        throw Object.assign(new Error('含失效、未完成索引或不可同步的原件，请重新核对范围'), {statusCode:409});
      }
      const version = randomUUID(), savedAt = Date.now();
      const count = snapshot.ids.length, viewed = snapshot.marks.length;
      db.prepare('INSERT OR REPLACE INTO pick_drafts(account,revision,saved_ms,item_count,seen_count,payload) VALUES(?,?,?,?,?,?)')
        .run(user.id,version,savedAt,count,viewed,JSON.stringify(snapshot));
      return req.body.summary === true
        ? {revision: version, savedAt, removed: 0, summary: {count, viewed}}
        : {revision: version, savedAt, removed: 0, draft: snapshot};
    });
  });
}
