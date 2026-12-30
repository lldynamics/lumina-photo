import { debugFallback } from './debug';
import type { DecodedThumbBatchItem } from '../../../shared/timelineBinary';
import { api } from './api';
import {
  createIndexedDbThumbStore,
  type PersistedThumbRecord,
  type PersistentThumbStore,
} from './persistentThumbStore';
import { getAdaptiveClientBudgets } from './timelineScheduler';
import { clearThumbHashCache } from './thumbhash';

export interface ThumbBatchRequestItem {
  id: number;
  mtimeMs?: number;
  timelineIndex: number;
}

export interface ThumbCacheEntry {
  key: string;
  id: number;
  mtimeMs: number;
  objectUrl: string;
  // Only alias the revision which caused this network fetch. File mtimes can also move backwards.
  requestedMtimeMs?: number;
  byteLength: number;
  timelineIndex: number;
  lastAccessSeq: number;
}

type ThumbBatch = DecodedThumbBatchItem[] & { persistAllowed?: boolean };

export interface ThumbCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  batchSize?: number;
  createObjectUrl?: (bytes: Uint8Array) => string;
  revokeObjectUrl?: (url: string) => void;
  fetchBatch?: (ids: number[], signal?: AbortSignal) => Promise<ThumbBatch>;
  persistentStore?: PersistentThumbStore | null;
}

const DEFAULT_BATCH_SIZE = 32;
const VIEWPORT_PROTECT_RADIUS = 320;
const MAX_SEEN_DIRECT_URLS = 4000;

export function makeThumbKey(id: number, mtimeMs?: number): string {
  return `${id}:${mtimeMs ?? 0}`;
}

interface ActiveBatchFlight {
  controller: AbortController;
  ids: Set<number>;
  minIndex: number;
  maxIndex: number;
}

export class SmallThumbCache {
  private maxBytes: number;
  private maxEntries: number;
  private batchSize: number;
  private readonly createObjectUrl: (bytes: Uint8Array) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly fetchBatch: (
    ids: number[],
    signal?: AbortSignal,
  ) => Promise<ThumbBatch>;
  private readonly persistentStore: PersistentThumbStore | null;
  private scopeKey: string | null = null;
  private persistenceAllowed = false;
  private needsScopeCheck = false;
  private scopeEnsurePromise: Promise<boolean> | null = null;

  private entries = new Map<string, ThumbCacheEntry>();
  private idToKey = new Map<number, string>();
  private totalBytes = 0;
  private accessSeq = 0;
  private viewportCenterIndex = 0;
  private epoch = 0;

  private inFlightIds = new Set<number>();
  private activeFlights = new Set<ActiveBatchFlight>();
  private pendingNetQueue: Array<{
    flight: ActiveBatchFlight;
    start: () => void;
  }> = [];
  private activeNetworkFetches = 0;
  private static readonly MAX_CONCURRENT_NETWORK_FETCHES = 3;
  private pendingById = new Map<number, { mtimeMs: number | null; expiresAt: number }>();
  private deniedById = new Map<number, number | null>();
  private seenDirectUrls = new Set<string>();
  private listenersById = new Map<number, Set<() => void>>();
  private static readonly MAX_TRACKED_STATUS_ENTRIES = 8000;
  private static readonly TRANSIENT_PENDING_TTL_MS = 15_000;

  constructor(opts: ThumbCacheOptions = {}) {
    const budgets = getAdaptiveClientBudgets();
    this.maxBytes = opts.maxBytes ?? budgets.thumbMaxBytes;
    this.maxEntries = opts.maxEntries ?? budgets.thumbMaxEntries;
    this.batchSize = Math.min(48, Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE));
    this.createObjectUrl =
      opts.createObjectUrl ??
      ((bytes) => {
        const view = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
        return URL.createObjectURL(new Blob([view], { type: 'image/webp' }));
      });
    this.revokeObjectUrl =
      opts.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
    this.fetchBatch =
      opts.fetchBatch ?? ((ids, signal) => api.getSmallThumbBatch(ids, signal));
    this.persistentStore = opts.persistentStore ?? null;
  }

  private triggerEnsureScope(activeScope: string): Promise<boolean> {
    if (!this.persistentStore?.ensureScope) {
      this.needsScopeCheck = false;
      return Promise.resolve(true);
    }
    const myEpoch = this.epoch;
    this.needsScopeCheck = false;
    const p = this.persistentStore
      .ensureScope(activeScope)
      .then((ok) => {
        const succeeded = ok !== false;
        if (!succeeded && this.scopeKey === activeScope && this.epoch === myEpoch) {
          this.needsScopeCheck = true;
        }
        return succeeded;
      })
      .catch(() => {
        if (this.scopeKey === activeScope && this.epoch === myEpoch) {
          this.needsScopeCheck = true;
        }
        return false;
      })
      .finally(() => {
        if (this.scopeEnsurePromise === p) this.scopeEnsurePromise = null;
      });
    this.scopeEnsurePromise = p;
    return p;
  }

  /**
   * Binds persistent IndexedDB thumbnail storage to the active auth/library scope.
   * Switching to a different non-null scope or clearing auth immediately wipes persisted thumbnails.
   */
  setScope(nextScopeKey: string | null): void {
    if (this.scopeKey === nextScopeKey) return;
    const hadScope = this.scopeKey !== null;
    this.scopeKey = nextScopeKey;
    this.persistenceAllowed = false;
    this.scopeEnsurePromise = null;
    if (hadScope) void this.clearAll();
    if (nextScopeKey) {
      this.needsScopeCheck = true;
      void this.triggerEnsureScope(nextScopeKey);
    } else {
      this.needsScopeCheck = false;
    }
  }

  /**
   * Disables persistent thumbnail writes while any locked/private folder is unlocked in the session.
   */
  setPersistenceAllowed(allowed: boolean): void {
    this.persistenceAllowed = allowed;
  }

  refreshAdaptiveBudget(): void {
    const budgets = getAdaptiveClientBudgets();
    this.maxBytes = budgets.thumbMaxBytes;
    this.maxEntries = budgets.thumbMaxEntries;
    this.evictIfNeeded();
  }

  setViewportCenter(index: number): void {
    this.viewportCenterIndex = Math.max(0, index);
  }

  getStats(): { entryCount: number; totalBytes: number; inFlightCount: number } {
    return {
      entryCount: this.entries.size,
      totalBytes: this.totalBytes,
      inFlightCount: this.inFlightIds.size,
    };
  }

  getObjectUrl(id: number, mtimeMs?: number): string | null {
    const key = this.idToKey.get(id);
    if (!key) return null;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (mtimeMs !== undefined && entry.mtimeMs !== mtimeMs && entry.requestedMtimeMs !== mtimeMs) return null;
    entry.lastAccessSeq = ++this.accessSeq;
    return entry.objectUrl;
  }

  isPendingFallback(id: number, mtimeMs?: number): boolean {
    const rec = this.pendingById.get(id);
    if (!rec) return false;
    if (rec.expiresAt > 0 && Date.now() >= rec.expiresAt) {
      this.pendingById.delete(id);
      return false;
    }
    return mtimeMs === undefined || rec.mtimeMs === null || rec.mtimeMs === mtimeMs;
  }

  isDenied(id: number, mtimeMs?: number): boolean {
    if (!this.deniedById.has(id)) return false;
    const recMtime = this.deniedById.get(id) ?? null;
    return mtimeMs === undefined || recMtime === null || recMtime === mtimeMs;
  }

  private markPending(id: number, mtimeMs: number | undefined, expiresAt = 0): void {
    if (this.pendingById.size >= SmallThumbCache.MAX_TRACKED_STATUS_ENTRIES && !this.pendingById.has(id)) {
      const oldest = this.pendingById.keys().next().value;
      if (oldest !== undefined) this.pendingById.delete(oldest);
    }
    this.pendingById.set(id, { mtimeMs: mtimeMs ?? null, expiresAt });
  }

  private markDenied(id: number, mtimeMs: number | undefined): void {
    if (this.deniedById.size >= SmallThumbCache.MAX_TRACKED_STATUS_ENTRIES && !this.deniedById.has(id)) {
      const oldest = this.deniedById.keys().next().value;
      if (oldest !== undefined) this.deniedById.delete(oldest);
    }
    this.deniedById.set(id, mtimeMs ?? null);
  }

  markDirectUrlLoaded(url: string): void {
    if (this.seenDirectUrls.has(url)) return;
    if (this.seenDirectUrls.size >= MAX_SEEN_DIRECT_URLS) {
      const oldest = this.seenDirectUrls.values().next().value;
      if (oldest !== undefined) this.seenDirectUrls.delete(oldest);
    }
    this.seenDirectUrls.add(url);
  }

  isDirectUrlLoaded(url: string): boolean {
    return this.seenDirectUrls.has(url);
  }

  subscribe(id: number, listener: () => void): () => void {
    let set = this.listenersById.get(id);
    if (!set) {
      set = new Set();
      this.listenersById.set(id, set);
    }
    set.add(listener);
    return () => {
      const cur = this.listenersById.get(id);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.listenersById.delete(id);
    };
  }

  private notifyIds(ids: Iterable<number>): void {
    for (const id of ids) {
      const set = this.listenersById.get(id);
      if (!set) continue;
      for (const fn of set) fn();
    }
  }

  put(
    id: number,
    mtimeMs: number,
    bytes: Uint8Array,
    timelineIndex: number,
    opts?: { deferEvict?: boolean; requestedMtimeMs?: number },
  ): string {
    const key = makeThumbKey(id, mtimeMs);
    const existing = this.entries.get(key);
    if (existing) {
      existing.timelineIndex = timelineIndex;
      existing.requestedMtimeMs = opts?.requestedMtimeMs;
      existing.lastAccessSeq = ++this.accessSeq;
      return existing.objectUrl;
    }

    // Revoke stale version of the same media ID if mtime changed (e.g. rotated/cropped)
    const prevKey = this.idToKey.get(id);
    if (prevKey && prevKey !== key) {
      this.deleteKey(prevKey);
    }

    const objectUrl = this.createObjectUrl(bytes);
    const entry: ThumbCacheEntry = {
      key,
      id,
      mtimeMs,
      requestedMtimeMs: opts?.requestedMtimeMs,
      objectUrl,
      byteLength: bytes.byteLength,
      timelineIndex,
      lastAccessSeq: ++this.accessSeq,
    };
    this.entries.set(key, entry);
    this.idToKey.set(id, key);
    this.totalBytes += bytes.byteLength;
    this.pendingById.delete(id);
    this.deniedById.delete(id);
    if (!opts?.deferEvict) {
      this.evictIfNeeded();
    }
    return objectUrl;
  }

  rejectBlob(id: number, mtimeMs: number | undefined, url: string): void {
    // A late decode error must not invalidate a newer batch or a denied item.
    if (this.getObjectUrl(id, mtimeMs) !== url) return;
    this.invalidateMedia(id, { mtimeMs });
  }

  invalidateMedia(id: number, fallback?: { mtimeMs: number | undefined }): void {
    // Membership is per flight. A replacement request may start immediately,
    // and an older flight can neither publish nor clear the newer request.
    for (const flight of this.activeFlights) flight.ids.delete(id);
    this.inFlightIds.delete(id);
    const prevKey = this.idToKey.get(id);
    const removed = prevKey ? this.removeKey(prevKey) : null;
    if (fallback) this.markPending(id, fallback.mtimeMs);
    else this.pendingById.delete(id);
    this.deniedById.delete(id);
    if (this.persistentStore && this.scopeKey) {
      void this.persistentStore.delete(this.scopeKey, id);
    }
    this.notifyIds([id]);
    if (removed) {
      this.safeRevokeUrl(removed.objectUrl);
    }
  }

  private safeRevokeUrl(url: string): void {
    try {
      this.revokeObjectUrl(url);
    } catch {
      // ignore revoke errors
      debugFallback('thumbCache.revokeObjectURL');
    }
  }

  private removeKey(key: string): { id: number; objectUrl: string } | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    if (this.idToKey.get(entry.id) === key) {
      this.idToKey.delete(entry.id);
    }
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteLength);
    return { id: entry.id, objectUrl: entry.objectUrl };
  }

  private deleteKey(key: string): number | null {
    const removed = this.removeKey(key);
    if (!removed) return null;
    this.safeRevokeUrl(removed.objectUrl);
    return removed.id;
  }

  private evictIfNeeded(): void {
    if (this.totalBytes <= this.maxBytes && this.entries.size <= this.maxEntries) {
      return;
    }

    const targetBytes = this.maxEntries >= 64 ? Math.round(this.maxBytes * 0.85) : this.maxBytes;
    const targetEntries = this.maxEntries >= 64 ? Math.round(this.maxEntries * 0.85) : this.maxEntries;

    const farCandidates: Array<{ key: string; distance: number; seq: number }> = [];
    const nearUnmounted: Array<{ key: string; distance: number; seq: number }> = [];
    const nearMounted: Array<{ key: string; distance: number; seq: number }> = [];

    for (const entry of this.entries.values()) {
      const distance = Math.abs(entry.timelineIndex - this.viewportCenterIndex);
      const isMounted = this.listenersById.has(entry.id);
      if (distance > VIEWPORT_PROTECT_RADIUS && !isMounted) {
        farCandidates.push({ key: entry.key, distance, seq: entry.lastAccessSeq });
      } else if (!isMounted) {
        nearUnmounted.push({ key: entry.key, distance, seq: entry.lastAccessSeq });
      } else {
        nearMounted.push({ key: entry.key, distance, seq: entry.lastAccessSeq });
      }
    }

    const evictedSubscribedIds: number[] = [];
    const mountedUrlsToRevoke: string[] = [];

    farCandidates.sort((a, b) => b.distance - a.distance || a.seq - b.seq);
    for (const cand of farCandidates) {
      if (this.totalBytes <= targetBytes && this.entries.size <= targetEntries) {
        return;
      }
      this.deleteKey(cand.key);
    }

    // Evict oldest unmounted near entries whenever budget is still exceeded so we don't thrash
    // in the [maxBytes, hardByteCap] band, while protecting mounted entries up to hardByteCap.
    if (this.totalBytes > this.maxBytes || this.entries.size > this.maxEntries) {
      nearUnmounted.sort((a, b) => a.seq - b.seq);
      for (const cand of nearUnmounted) {
        if (this.totalBytes <= targetBytes && this.entries.size <= targetEntries) {
          break;
        }
        this.deleteKey(cand.key);
      }
    }

    const hardByteCap = Math.round(this.maxBytes * 1.25);
    if (this.totalBytes > hardByteCap || this.entries.size > this.maxEntries) {
      nearMounted.sort((a, b) => a.seq - b.seq);
      for (const cand of nearMounted) {
        if (this.totalBytes <= this.maxBytes && this.entries.size <= this.maxEntries) {
          break;
        }
        const removed = this.removeKey(cand.key);
        if (removed) {
          mountedUrlsToRevoke.push(removed.objectUrl);
          if (this.listenersById.has(removed.id)) {
            evictedSubscribedIds.push(removed.id);
          }
        }
      }
    }

    if (evictedSubscribedIds.length > 0) {
      this.notifyIds(evictedSubscribedIds);
    }
    for (const url of mountedUrlsToRevoke) {
      this.safeRevokeUrl(url);
    }
  }

  abortOutsideRange(minIndex: number, maxIndex: number): void {
    for (const flight of Array.from(this.activeFlights)) {
      if (flight.maxIndex < minIndex || flight.minIndex > maxIndex) {
        flight.controller.abort();
        this.activeFlights.delete(flight);
        for (const id of flight.ids) this.inFlightIds.delete(id);
      }
    }
    this.pendingNetQueue = this.pendingNetQueue.filter((q) => this.activeFlights.has(q.flight) && !q.flight.controller.signal.aborted);
    this.drainNetworkQueue();
  }

  abortAllInFlight(): void {
    for (const flight of Array.from(this.activeFlights)) {
      flight.controller.abort();
      for (const id of flight.ids) this.inFlightIds.delete(id);
    }
    this.activeFlights.clear();
    this.pendingNetQueue = [];
  }

  private drainNetworkQueue(): void {
    while (
      this.activeNetworkFetches < SmallThumbCache.MAX_CONCURRENT_NETWORK_FETCHES &&
      this.pendingNetQueue.length > 0
    ) {
      let bestIdx = 0;
      let bestDist = Infinity;
      const center = this.viewportCenterIndex;
      for (let i = 0; i < this.pendingNetQueue.length; i++) {
        const f = this.pendingNetQueue[i].flight;
        if (!this.activeFlights.has(f) || f.controller.signal.aborted) {
          this.pendingNetQueue.splice(i, 1);
          i--;
          continue;
        }
        const mid = (f.minIndex + f.maxIndex) * 0.5;
        const dist = Math.abs(mid - center);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (this.pendingNetQueue.length === 0) break;
      const [next] = this.pendingNetQueue.splice(bestIdx, 1);
      if (this.activeFlights.has(next.flight) && !next.flight.controller.signal.aborted) {
        next.start();
      }
    }
  }

  requestBatch(items: ThumbBatchRequestItem[], opts?: { persist?: boolean }): void {
    if (items.length === 0) return;
    const needed: ThumbBatchRequestItem[] = [];
    const seen = new Set<number>();

    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (this.inFlightIds.has(item.id)) continue;
      if (this.getObjectUrl(item.id, item.mtimeMs)) continue;
      if (this.isPendingFallback(item.id, item.mtimeMs)) continue;
      if (this.isDenied(item.id, item.mtimeMs)) continue;
      needed.push(item);
    }

    if (needed.length === 0) return;

    const myEpoch = this.epoch;
    const activeScope = this.scopeKey;
    const ensurePromise = activeScope && this.needsScopeCheck
      ? this.triggerEnsureScope(activeScope)
      : this.scopeEnsurePromise;
    const canReadPersist = Boolean(this.persistentStore && activeScope);
    const canWritePersist = Boolean(canReadPersist && this.persistenceAllowed && opts?.persist !== false);

    for (let i = 0; i < needed.length; i += this.batchSize) {
      const slice = needed.slice(i, i + this.batchSize);
      const ids = slice.map((s) => s.id);
      const indexById = new Map<number, number>();
      const reqMtimeById = new Map<number, number | undefined>();
      let minIndex = Number.MAX_SAFE_INTEGER;
      let maxIndex = 0;

      for (const s of slice) {
        this.inFlightIds.add(s.id);
        indexById.set(s.id, s.timelineIndex);
        reqMtimeById.set(s.id, s.mtimeMs);
        if (s.timelineIndex < minIndex) minIndex = s.timelineIndex;
        if (s.timelineIndex > maxIndex) maxIndex = s.timelineIndex;
      }

      const controller = new AbortController();
      const flight: ActiveBatchFlight = {
        controller,
        ids: new Set(ids),
        minIndex,
        maxIndex,
      };
      this.activeFlights.add(flight);

      const finishFlight = () => {
        // Only clear inFlightIds if this flight wasn't already retired by abortOutsideRange / abortAllInFlight
        if (this.activeFlights.delete(flight)) {
          for (const id of flight.ids) this.inFlightIds.delete(id);
        }
      };

      const fetchNetworkIds = (netIds: number[]) => {
        netIds = netIds.filter(id => flight.ids.has(id));
        if (netIds.length === 0) {
          finishFlight();
          return;
        }
        const runNetworkFetch = () => {
          const activeNetIds = netIds.filter((id) => flight.ids.has(id));
          if (myEpoch !== this.epoch || controller.signal.aborted || activeNetIds.length === 0) {
            finishFlight();
            this.drainNetworkQueue();
            return;
          }
          const netSlice = slice.filter((s) => activeNetIds.includes(s.id));
          this.activeNetworkFetches += 1;
          void this.fetchBatch(activeNetIds, controller.signal)
            .then((decoded) => {
              if (myEpoch !== this.epoch || controller.signal.aborted) return;
              const changedIds: number[] = [];
              const toPersist: PersistedThumbRecord[] = [];
              let addedAny = false;
              for (const res of decoded) {
                if (!flight.ids.has(res.id)) continue;
                const idx = indexById.get(res.id) ?? this.viewportCenterIndex;
                const requestedMtime = reqMtimeById.get(res.id);
                if (res.status === 'ok' && res.bytes && res.bytes.byteLength > 0) {
                  this.put(res.id, res.mtimeMs, res.bytes, idx, { deferEvict: true, requestedMtimeMs: requestedMtime });
                  addedAny = true;
                  changedIds.push(res.id);
                  if (canWritePersist && decoded.persistAllowed !== false && activeScope === this.scopeKey) {
                    toPersist.push({ id: res.id, mtimeMs: res.mtimeMs, bytes: res.bytes });
                  }
                } else if (res.status === 'pending') {
                  this.markPending(res.id, requestedMtime ?? res.mtimeMs);
                  changedIds.push(res.id);
                } else {
                  this.markDenied(res.id, requestedMtime);
                  changedIds.push(res.id);
                }
              }
              if (addedAny) {
                this.evictIfNeeded();
              }
              if (changedIds.length > 0) {
                this.notifyIds(changedIds);
              }
              if (toPersist.length > 0 && this.persistenceAllowed && this.persistentStore && activeScope && activeScope === this.scopeKey && myEpoch === this.epoch) {
                const write = () => {
                  if (this.persistenceAllowed && this.persistentStore && activeScope === this.scopeKey && myEpoch === this.epoch) {
                    const current = toPersist.filter(rec => flight.ids.has(rec.id));
                    if (current.length) void this.persistentStore.putMany(activeScope, current);
                  }
                };
                if (ensurePromise) {
                  return ensurePromise.then((ok) => { if (ok) write(); });
                } else {
                  write();
                }
              }
              return undefined;
            })
            .catch(() => {
              // On transient network error (non-abort), fall back temporarily to direct single-image loading
              if (myEpoch !== this.epoch || controller.signal.aborted) return;
              const changedIds: number[] = [];
              const expiresAt = Date.now() + SmallThumbCache.TRANSIENT_PENDING_TTL_MS;
              for (const s of netSlice) {
                if (!flight.ids.has(s.id)) continue;
                this.markPending(s.id, s.mtimeMs, expiresAt);
                changedIds.push(s.id);
              }
              this.notifyIds(changedIds);
            })
            .finally(() => {
              this.activeNetworkFetches = Math.max(0, this.activeNetworkFetches - 1);
              finishFlight();
              this.drainNetworkQueue();
            });
        };

        if (this.activeNetworkFetches < SmallThumbCache.MAX_CONCURRENT_NETWORK_FETCHES) {
          runNetworkFetch();
        } else {
          this.pendingNetQueue.push({ flight, start: runNetworkFetch });
        }
      };

      if (canReadPersist && this.persistentStore && activeScope) {
        void this.persistentStore
          .getMany(activeScope, ids)
          .then((persisted) => {
            if (myEpoch !== this.epoch || controller.signal.aborted || activeScope !== this.scopeKey) {
              finishFlight();
              return;
            }
            const hitIds = new Set<number>();
            const changedIds: number[] = [];
            for (const rec of persisted) {
              if (!flight.ids.has(rec.id)) continue;
              const requestedMtime = reqMtimeById.get(rec.id);
              if (requestedMtime !== undefined && rec.mtimeMs !== requestedMtime) continue;
              const idx = indexById.get(rec.id) ?? this.viewportCenterIndex;
              this.put(rec.id, rec.mtimeMs, rec.bytes, idx, { deferEvict: true });
              hitIds.add(rec.id);
              changedIds.push(rec.id);
            }
            if (changedIds.length > 0) {
              this.evictIfNeeded();
              this.notifyIds(changedIds);
            }
            const missed = ids.filter((id) => !hitIds.has(id));
            fetchNetworkIds(missed);
          })
          .catch(() => {
            if (myEpoch !== this.epoch || controller.signal.aborted) {
              finishFlight();
              return;
            }
            fetchNetworkIds(ids);
          });
      } else {
        fetchNetworkIds(ids);
      }
    }
  }

  /**
   * Immediately wipes all cached thumbnail bytes, revokes every Blob URL,
   * clears persistent IndexedDB thumbnail storage, and aborts in-flight requests
   * (used on logout, folder lock, or SSE access-changed).
   */
  async clearAll(): Promise<void> {
    this.epoch += 1;
    this.abortAllInFlight();
    this.scopeEnsurePromise = null;
    this.needsScopeCheck = true;
    const clearing = this.persistentStore?.clear();
    const touchedIds = Array.from(this.listenersById.keys());
    const urlsToRevoke = Array.from(this.entries.values(), (entry) => entry.objectUrl);
    this.entries.clear();
    this.idToKey.clear();
    this.pendingById.clear();
    this.deniedById.clear();
    this.seenDirectUrls.clear();
    clearThumbHashCache();
    this.totalBytes = 0;
    if (touchedIds.length > 0) {
      this.notifyIds(touchedIds);
    }
    for (const url of urlsToRevoke) {
      this.safeRevokeUrl(url);
    }
    await clearing;
  }
}

export const sharedSmallThumbCache = new SmallThumbCache({
  persistentStore: createIndexedDbThumbStore(),
});
