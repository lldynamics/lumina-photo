import type { DatabaseSync } from 'node:sqlite';

// These expressions are shared by sync reads, writes and verified relocations.
export const sourceRevision = "json_array(m.indexed_file_revision || coalesce(m.source_epoch,''),m.live_photo_rel_path IS NOT NULL,lf.file_revision)";
export const contentKey = "CASE WHEN m.live_photo_rel_path IS NULL THEN m.full_hash ELSE m.full_hash || ':' || lf.motion_hash END";
export const currentVersion = `(m.source_epoch IS NULL OR m.indexed_file_revision IS NOT NULL) AND s.source_revision=${sourceRevision} AND (s.content_key IS NULL OR s.content_key=${contentKey})`;

// Capture only currently valid account records in the caller's transaction.
// A move can change mtime and trigger mobile_item_replaced. Reinsert with a
// fresh cursor only if the destination proves the same still AND motion bytes.
export function mobileMoveBinder(db: DatabaseSync) {
  const read = db.prepare(`SELECT s.account,s.kind,s.payload,s.changed_ms FROM mobile_state s
    JOIN media m ON m.id=s.item LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE s.item=? AND m.indexed_file_revision IS NOT NULL AND m.deleted_at IS NULL
      AND ${currentVersion} AND (m.full_hash IS NULL OR m.full_hash=?)
      AND ((m.live_photo_rel_path IS NULL AND ? IS NULL) OR
           (m.live_photo_rel_path IS NOT NULL AND lf.motion_hash=? AND lf.file_revision IS NOT NULL))`);
  const insert = db.prepare(`INSERT OR REPLACE INTO mobile_state(account,kind,item,payload,changed_ms,source_revision,content_key)
    SELECT ?,?,m.id,?,?,${sourceRevision},${contentKey}
    FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.id=? AND m.indexed_file_revision IS NOT NULL AND ${contentKey}=?`);
  return (id: number, primary: string | null | undefined, motion?: string | null) => {
    if (!primary) return;
    const records = read.all(id,primary,motion ?? null,motion ?? null);
    if (!records.length) return;
    const expected = motion ? primary + ':' + motion : primary;
    return () => {
      for (const row of records) {
        insert.run(row.account,row.kind,row.payload,row.changed_ms,id,expected);
      }
    };
  };
}
