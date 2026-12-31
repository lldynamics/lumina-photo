import { validTriage, type LocalPick } from './triageDraft';
import type { TriageSnapshot } from './types';

type Cards = Pick<TriageSnapshot, 'ids' | 'versions'>;
type Head = Omit<LocalPick, 'draft'> & { token: string; progress: Omit<TriageSnapshot, keyof Cards> };

function openDatabase() {
  return new Promise<IDBDatabase>((resolve,reject) => {
    const request = indexedDB.open('lumina-picking', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('请关闭旧的挑片页面后再试'));
  });
}

// Keep a large ordered selection out of the per-swipe write. The revision
// check and both records share one transaction to protect other open tabs.
export class PickDisk {
  private token: string | undefined;
  private cards?: Cards;
  private queue: Promise<void> = Promise.resolve();

  constructor(private scope: string) {}

  // Reads also publish a revision token. Only the caller of a failed operation
  // should see its error, so another read can recover from a stale token.
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  read(): Promise<LocalPick | null> {
    return this.enqueue(() => this.load());
  }

  private async load(): Promise<LocalPick | null> {
    const db = await openDatabase();
    try {
      return await new Promise<LocalPick | null>((resolve,reject) => {
        const transaction = db.transaction('drafts','readonly');
        const store = transaction.objectStore('drafts');
        const head = store.get(this.scope);
        const cards = store.get(this.scope + '.cards');
        transaction.onabort = () => reject(transaction.error);
        transaction.oncomplete = () => {
          const saved = head.result as Head | undefined;
          this.token = saved?.token;
          this.cards = cards.result;
          if (!saved) return resolve(null);
          const draft = { ...saved.progress, ...cards.result };
          if (!validTriage(draft)) return reject(new Error('本机挑片进度不完整'));
          resolve({draft, label:saved.label, savedAt:saved.savedAt});
        };
      });
    } finally { db.close(); }
  }

  save(next: LocalPick | null): Promise<void> {
    return this.enqueue(() => this.commit(next));
  }

  private async commit(next: LocalPick | null) {
    const db = await openDatabase();
    try {
      await new Promise<void>((resolve,reject) => {
        const transaction = db.transaction('drafts','readwrite');
        const store = transaction.objectStore('drafts');
        const head = store.get(this.scope);
        const token = crypto.getRandomValues(new Uint32Array(4)).join('.');
        transaction.onabort = () => reject(transaction.error);
        transaction.oncomplete = () => {
          this.token = next ? token : undefined;
          this.cards = next?.draft;
          resolve();
        };
        head.onsuccess = () => {
          if (head.result?.token !== this.token) {
            reject(new Error('其他页面已更新挑片草稿。请重新打开，避免覆盖新的进度。'));
            transaction.abort();
            return;
          }
          if (!next) {
            store.delete(this.scope);
            store.delete(this.scope + '.cards');
            return;
          }
          const {ids, versions, ...progress} = next.draft;
          if (this.cards?.ids !== ids || this.cards.versions !== versions) {
            store.put({ids,versions}, this.scope + '.cards');
          }
          store.put({token, progress, savedAt: next.savedAt, label: next.label} satisfies Head, this.scope);
        };
      });
    } finally { db.close(); }
  }
}
