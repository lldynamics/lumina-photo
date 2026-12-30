import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { createLogger } from './logger.js';
import {
  createDatabaseSnapshot, getSnapshotsDir, pruneAutoDatabaseSnapshots, snapshotInProgress, verifyDatabaseSnapshots,
} from './dbSnapshotService.js';

const log = createLogger('snapshot');
const HOUR = 3600_000;
const RETRY = 60_000;
const key = 'snapshot_schedule_v1';

export function startSnapshotSchedule(cfg: AppConfig, db: DatabaseSync, busy: () => boolean) {
  const hours = Number(process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS);
  const interval = Number.isSafeInteger(hours) && hours > 0 ? Math.min(hours, 720) * HOUR : 0;
  const keep = Number(process.env.LUMINA_AUTO_SNAPSHOT_KEEP);
  const retention = Number.isSafeInteger(keep) && keep > 0 ? Math.min(30, keep) : 5;
  let closed = false;
  let job: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let lastFailure: string | null = null;
  let lastSuccess = 0;
  const persist = (anchor: number) => db.prepare(
    'INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
  ).run(key, JSON.stringify({ anchor, lastSuccess, lastFailure }), new Date().toISOString());

  if (interval) {
    let anchor = 0;
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
    if (row) {
      try {
        const saved = JSON.parse(String(row.value));
        if (Number.isSafeInteger(saved.anchor) && saved.anchor > 0 && saved.anchor <= Date.now()) anchor = saved.anchor;
        if (Number.isSafeInteger(saved.lastSuccess) && saved.lastSuccess > 0 && saved.lastSuccess <= anchor) lastSuccess = saved.lastSuccess;
        if (typeof saved.lastFailure === 'string' && Number.isFinite(Date.parse(saved.lastFailure))) lastFailure = saved.lastFailure;
      } catch { log.warn('无法读取自动快照计划，将重新核验'); }
    }
    if (!anchor) {
      anchor = Date.now();
      persist(anchor);
    }
    due = anchor + interval;
  }

  // Verify the on-disk recovery points on restart and daily. Do not start a
  // second worker while a previous rotation, a ZIP job or a manual check is active.
  let checkAt = lastSuccess || existsSync(getSnapshotsDir(cfg)) ? Date.now() : Infinity;
  const run = async () => {
    if (Date.now() >= checkAt) {
      const items = await verifyDatabaseSnapshots(cfg);
      checkAt = Date.now() + 24 * HOUR;
      if (interval) {
        const latest = items.find(i => i.automatic && i.verified && Date.parse(i.createdAt) <= Date.now());
        if (latest) {
          lastSuccess = Date.parse(latest.createdAt);
          due = lastSuccess + interval;
          persist(lastSuccess);
        } else if (lastSuccess || items.some(i => i.automatic)) due = Date.now();
      }
    }
    if (!interval || closed || Date.now() < due || busy()) return;
    const item = await createDatabaseSnapshot(cfg, db, { automatic: true });
    lastSuccess = Date.parse(item.createdAt);
    due = lastSuccess + interval;
    lastFailure = null;
    persist(lastSuccess);
    await pruneAutoDatabaseSnapshots(cfg, retention);
    checkAt = Math.min(checkAt, Date.now() + 24 * HOUR);
  };
  const schedule = (retry = false) => {
    if (closed) return;
    const next = Math.min(due || Infinity, checkAt);
    if (!Number.isFinite(next)) return;
    const delay = retry ? RETRY : Math.min(HOUR, Math.max(1, next - Date.now()));
    timer = setTimeout(() => {
      if (closed) return;
      if (Date.now() < next) return schedule();
      if (busy() || snapshotInProgress(cfg)) return schedule(true);
      let failed = false;
      job = run().catch(err => {
        failed = true;
        lastFailure = new Date().toISOString();
        log.warn('scheduled database snapshot failed', { err });
        if (interval) {
          try { persist(due - interval); } catch (error) { log.warn('failed to record snapshot status', { error }); }
        }
      }).finally(() => {
        job = undefined;
        schedule(failed || busy());
      });
    }, delay);
    timer.unref?.();
  };
  schedule();
  return {
    created() {
      if (!Number.isFinite(checkAt)) {
        checkAt = Date.now() + 24 * HOUR;
        clearTimeout(timer);
        schedule();
      }
    },
    running: () => Boolean(job),
    status: () => ({ intervalHours: interval / HOUR, keep: retention, nextDueAt: due ? new Date(due).toISOString() : null, lastFailure }),
    stop() { closed = true; clearTimeout(timer); },
    async drain() { await job; },
  };
}
