import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getRequestAuth, isGlobalAdmin } from './routes/auth.js';
import type { ImportResult } from './types.js';

interface Entry {
  source: 'iphone' | 'inbox' | 'web' | 'local';
  status: 'success' | 'partial' | 'failed' | 'cancelled';
  importedCount: number;
  duplicateCount: number;
  errorCount: number;
  bytes?: number;
  receiptId?: string | null;
  watcherId?: number;
  deviceId?: string | null;
  deviceName?: string | null;
  backupVerified?: boolean;
  userId?: number | null;
  userName?: string;
}

const label = (s: string | null | undefined) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
const count = (n?: number) => Number.isSafeInteger(n) && n! > 0 ? n! : 0;
const retentionMs = 90 * 86400_000;
const lastPrune = new WeakMap<DatabaseSync, number>();

// Aggregate counts only. No source paths, file names, pairing data or server addresses.
export function recordTransfer(db: DatabaseSync, entry: Entry): void {
  try {
    const now = Date.now();
    const device = label(entry.deviceId) || (entry.watcherId ? 'inbox-' + entry.watcherId : entry.source);
    // IDs are the pagination cursor. A reissued receipt replaces the old event
    // at the head of the history without duplicating it on subsequent pages.
    db.prepare(`INSERT INTO transfer_history
      (recorded_at,source,device_id,device_name,user_id,user_name,status,imported,duplicates,errors,bytes,receipt,backup_verified)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source,device_id,receipt) DO UPDATE SET
        id=excluded.id,recorded_at=excluded.recorded_at,device_name=excluded.device_name,
        status=excluded.status,imported=excluded.imported,
        duplicates=excluded.duplicates,errors=excluded.errors,bytes=excluded.bytes,
        backup_verified=COALESCE(excluded.backup_verified,transfer_history.backup_verified)`)
      .run(now, entry.source, device, label(entry.deviceName) || device, entry.userId ?? null, label(entry.userName),
        entry.status, count(entry.importedCount), count(entry.duplicateCount), count(entry.errorCount), count(entry.bytes),
        label(entry.receiptId) || null, entry.backupVerified == null ? null : Number(entry.backupVerified));
    if (now - (lastPrune.get(db) ?? 0) > 3600_000) {
      db.prepare('DELETE FROM transfer_history WHERE recorded_at < ?').run(now - retentionMs);
      lastPrune.set(db, now);
    }
  } catch (error) {
    // A diagnostics write must never turn an already committed upload into a retry.
    console.warn('[transfer] failed to record history', (error as Error).message);
  }
}

export function recordImportResult(
  db: DatabaseSync, req: FastifyRequest,
  result: Pick<ImportResult, 'importedCount' | 'duplicateCount' | 'errorCount' | 'importedBytes'>,
  source: 'web' | 'local', outcome?: 'cancelled' | 'failed',
): void {
  const user = getRequestAuth(req)?.currentUser;
  const id = String(req.headers['x-lumina-device'] ?? '');
  const deviceId = /^[a-f0-9-]{36}$/i.test(id) ? id : 'browser';
  recordTransfer(db, {
    source, deviceId, deviceName: deviceId === 'browser' ? '浏览器' : '浏览器 · ' + deviceId.slice(0, 6),
    userId: user?.id, userName: user?.username,
    status: outcome ?? (result.errorCount ? result.importedCount || result.duplicateCount ? 'partial' : 'failed' : 'success'),
    importedCount: result.importedCount, duplicateCount: result.duplicateCount,
    errorCount: result.errorCount, bytes: result.importedBytes,
  });
}

export function registerTransferHistory(app: FastifyInstance, db: DatabaseSync): void {
  app.get<{ Querystring: Record<string, string> }>('/api/import/history', { config: { minRole: 'member' } }, async (req, reply) => {
    const user = getRequestAuth(req)?.currentUser;
    const admin = isGlobalAdmin(req);
    if (!user || user.role === 'viewer' || (!admin && user.id == null)) {
      return reply.code(403).send({ error: '没有上传记录访问权限' });
    }
    const q = req.query;
    const now = Date.now();
    const start = Number(q.from || 0);
    const end = Number(q.until || now + 1);
    const before = Number(q.before || Number.MAX_SAFE_INTEGER);
    if (![start, end, before].every(Number.isSafeInteger) || start >= end || before < 1) {
      return reply.code(400).send({ error: '请选择有效的时间范围' });
    }
    const clauses = ['recorded_at >= ?', 'recorded_at < ?'];
    const values: (string | number)[] = [Math.max(now - retentionMs, start), end];
    if (!admin) {
      clauses.push('user_id = ?');
      values.push(user.id!);
    }
    if (q.source) { clauses.push('source = ?'); values.push(label(q.source)); }
    if (q.device) { clauses.push('device_id = ?'); values.push(label(q.device)); }
    if (admin && q.user) { clauses.push('user_name = ?'); values.push(label(q.user)); }
    if (q.status === 'errors') {
      clauses.push("(status IN ('failed', 'partial') OR errors > 0)");
    } else if (q.status) {
      if (!['success', 'partial', 'failed', 'cancelled'].includes(q.status)) {
        return reply.code(400).send({ error: '无效的传输状态筛选条件' });
      }
      clauses.push('status = ?');
      values.push(q.status);
    }
    if (q.backup) {
      if (q.backup === 'verified') {
        clauses.push("source = 'iphone' AND status = 'success' AND backup_verified = 1");
      } else if (q.backup === 'unverified') {
        clauses.push("source = 'iphone' AND status = 'success' AND COALESCE(backup_verified, 0) = 0");
      } else {
        return reply.code(400).send({ error: '无效的独立备份筛选条件' });
      }
    }
    const where = clauses.join(' AND ');
    const devices = admin && !q.before ? db.prepare(`SELECT latest.device_id AS deviceId, latest.device_name AS deviceName,
      summary.lastSeen, summary.lastSuccess, summary.lastBackup, summary.errors,
      summary.imported, summary.duplicates, summary.bytes,
      summary.verifiedCount, summary.unverifiedCount FROM (
        SELECT MAX(id) AS latestId, MAX(recorded_at) AS lastSeen,
          MAX(CASE WHEN status='success' THEN recorded_at END) AS lastSuccess,
          MAX(CASE WHEN source='iphone' AND status='success' AND backup_verified=1 THEN recorded_at END) AS lastBackup,
          SUM(errors) AS errors,
          SUM(imported) AS imported,
          SUM(duplicates) AS duplicates,
          SUM(bytes) AS bytes,
          SUM(CASE WHEN source='iphone' AND status='success' AND backup_verified=1 THEN 1 ELSE 0 END) AS verifiedCount,
          SUM(CASE WHEN source='iphone' AND status='success' AND COALESCE(backup_verified,0)=0 THEN 1 ELSE 0 END) AS unverifiedCount
        FROM transfer_history WHERE ${where}
        GROUP BY device_id ORDER BY lastSeen DESC, latestId DESC LIMIT 100
      ) summary JOIN transfer_history latest ON latest.id=summary.latestId
      ORDER BY summary.lastSeen DESC, summary.latestId DESC`).all(...values) : [];
    const rows = db.prepare(`SELECT id, recorded_at AS recordedAt, source, device_id AS deviceId,
      device_name AS deviceName,user_name AS userName,status,imported,duplicates,errors,bytes,
      backup_verified AS backupVerified FROM transfer_history WHERE ${where} AND id < ?
      ORDER BY id DESC LIMIT 51`).all(...values, before);
    return reply.header('Cache-Control', 'private, no-store').send({
      entries: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null, devices,
    });
  });
}
