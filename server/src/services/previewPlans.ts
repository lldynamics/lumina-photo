import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// Keep only a bounded number of short-lived, one-use preview fingerprints.
// A restart or eviction requires a new preview, never a wider operation.
export function previewPlans() {
  const byDatabase = new WeakMap<DatabaseSync, Map<string,{expires:number; fingerprint:string}>>();
  return {
    issue(db: DatabaseSync, fingerprint: string) {
      const entries = byDatabase.get(db) ?? new Map();
      byDatabase.set(db,entries);
      const now = Date.now();
      for (const [id,plan] of entries) if (plan.expires <= now) entries.delete(id);
      while (entries.size >= 32) entries.delete(entries.keys().next().value!);
      const id = randomUUID();
      entries.set(id,{expires:now + 15 * 60_000,fingerprint});
      return id;
    },
    consume(db: DatabaseSync, id: unknown, fingerprint: string) {
      if (typeof id !== 'string') return false;
      const entries = byDatabase.get(db);
      const plan = entries?.get(id);
      entries?.delete(id);
      return !!plan && plan.expires > Date.now() && plan.fingerprint === fingerprint;
    },
  };
}
