/** Each resource commits only the response to its latest request. */
export class ResourceRefresh<Key extends string = string> {
  private active = new Map<Key, AbortController>();
  private queued: Set<Key> | null = null;

  enqueue(keys: readonly Key[], refresh: (key: Key) => void): void {
    if (!keys.length) return;
    if (this.queued) {
      for (const key of keys) this.queued.add(key);
      return;
    }
    const batch = new Set(keys);
    this.queued = batch;
    queueMicrotask(() => {
      if (this.queued !== batch) return;
      this.queued = null;
      for (const key of batch) refresh(key);
    });
  }

  cancel(key: Key): void {
    this.queued?.delete(key);
    this.active.get(key)?.abort();
    this.active.delete(key);
  }

  async load<T>(key: Key, read: (signal: AbortSignal) => Promise<T>,
    apply: (value: T) => void, onError: (error: unknown) => void): Promise<void> {
    this.active.get(key)?.abort();
    const request = new AbortController();
    this.active.set(key, request);
    try {
      const value = await read(request.signal);
      if (!request.signal.aborted) apply(value);
    } catch (error) {
      if (!request.signal.aborted) onError(error);
    } finally {
      if (this.active.get(key) === request) this.active.delete(key);
    }
  }

  cancelAll(): void {
    this.queued = null;
    for (const request of this.active.values()) request.abort();
    this.active.clear();
  }
}
