import { createHash } from 'node:crypto';

// Compare the audience of a restricted library without retaining login data
// or a list of members and their grants in the sanitized archive.
/** @param {import('node:sqlite').DatabaseSync} db */
export function tagLibraryScopes(db) {
  const members = db.prepare(`
    SELECT a.uid, u.is_active, u.allowed_library_ids AS grants FROM users u
    JOIN tag_accounts a ON a.user_id=u.id ORDER BY a.uid
  `).all().map(({ uid, is_active, grants }) => {
    const identity = [uid, is_active];
    if (grants == null || grants === '') return { identity, allowed: null };
    let ids;
    try { ids = JSON.parse(String(grants)); } catch { ids = []; }
    return { identity, allowed: new Set(Array.isArray(ids) ? ids.map(Number) : []) };
  });
  const scopes = new Map();
  for (const { id, stable_id } of db.prepare('SELECT id,stable_id FROM libraries').iterate()) {
    const readers = members.filter(m => !m.allowed || m.allowed.has(Number(id))).map(m => m.identity);
    const restricted = readers.length !== members.length;
    const audience = createHash('sha256').update(JSON.stringify(readers)).digest('hex');
    scopes.set(Number(id), { stableId: stable_id, audience, restricted });
  }
  return scopes;
}
