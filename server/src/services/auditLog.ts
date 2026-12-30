import { debugFallback } from './logger.js';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import type { AuditLogEntry } from '../types.js';

const MAX_AUDIT_ROWS = 10_000;
const PRUNE_INTERVAL_INSERTS = 100;
let insertsSincePrune = 0;

export interface RecordAuditParams {
  actorUserId?: number | null;
  actorUsername: string;
  actorRole: string;
  action: string;
  target?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown> | null;
}

/**
 * Records a security-relevant administrative or authentication event.
 * Reports a diagnostic without event details if the table is unavailable.
 */
export function recordAuditLog(db: DatabaseSync, entry: RecordAuditParams): void {
  try {
    const detailJson = entry.detail ? JSON.stringify(entry.detail).slice(0, 2000) : null;
    db.prepare(
      `INSERT INTO audit_logs (created_at, actor_user_id, actor_username, actor_role, action, target, ip, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      entry.actorUserId ?? null,
      entry.actorUsername.slice(0, 64),
      entry.actorRole.slice(0, 32),
      entry.action.slice(0, 64),
      entry.target ? entry.target.slice(0, 256) : null,
      entry.ip ? entry.ip.slice(0, 64) : null,
      detailJson,
    );
    insertsSincePrune++;
    if (insertsSincePrune >= PRUNE_INTERVAL_INSERTS) {
      insertsSincePrune = 0;
      db.prepare(
        'DELETE FROM audit_logs WHERE id <= (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 1 OFFSET ?)',
      ).run(MAX_AUDIT_ROWS);
    }
  } catch {
    // Never break request handling on audit table absence in synthetic fixtures.
    debugFallback('auditLog.recordEvent');
  }
}

export function listAuditLogs(
  db: DatabaseSync,
  opts: { limit?: number; beforeId?: number; action?: string } = {},
): { items: AuditLogEntry[]; hasMore: boolean } {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts.beforeId && Number.isInteger(opts.beforeId) && opts.beforeId > 0) {
    clauses.push('id < ?');
    params.push(opts.beforeId);
  }
  if (opts.action && opts.action.trim()) {
    clauses.push('action = ?');
    params.push(opts.action.trim());
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, created_at, actor_user_id, actor_username, actor_role, action, target, ip, detail_json
       FROM audit_logs ${where}
       ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  return {
    hasMore,
    items: sliced.map((r) => {
      let detail: Record<string, unknown> | null = null;
      if (typeof r.detail_json === 'string' && r.detail_json) {
        try {
          detail = JSON.parse(r.detail_json) as Record<string, unknown>;
        } catch {
          detail = null;
        }
      }
      return {
        id: toNumber(r.id),
        createdAt: String(r.created_at),
        actorUserId: r.actor_user_id == null ? null : toNumber(r.actor_user_id),
        actorUsername: String(r.actor_username),
        actorRole: String(r.actor_role),
        action: String(r.action),
        target: r.target == null ? null : String(r.target),
        ip: r.ip == null ? null : String(r.ip),
        detail,
      };
    }),
  };
}
