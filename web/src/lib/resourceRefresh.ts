/** Each resource commits only the response to its latest request. */
export class ResourceRefresh {
  private active = new Map<string, AbortController>();

  async load<T>(key: string, read: (signal: AbortSignal) => Promise<T>,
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
    for (const request of this.active.values()) request.abort();
    this.active.clear();
  }
}
