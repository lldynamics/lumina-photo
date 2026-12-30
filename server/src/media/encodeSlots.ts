type Release = () => void;
interface Waiter {
  shareId?: number;
  grant: (release: Release) => void;
}

/** Charge actual encoder jobs, not cache hits or additional viewers of the same job. */
export class EncodeSlots {
  private active = 0;
  private readonly shares = new Set<number>();
  private readonly queue: Waiter[] = [];

  constructor(
    private readonly capacity: number,
    private readonly options: {
      reserved: number;
      queue?: { capacity: number; publicLimit: number; perShare: number; timeoutMs: number };
    },
  ) {}

  tryAcquire(shareId?: number): Release | undefined {
    if (this.active >= this.capacity) return;
    if (shareId !== undefined) {
      if (this.shares.has(shareId) || this.shares.size >= this.capacity - this.options.reserved)
        return;
      this.shares.add(shareId);
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (shareId !== undefined) this.shares.delete(shareId);
      // Skip a blocked link without blocking another eligible job behind it.
      // Reserve before resolving so a new arrival cannot take the same slot.
      for (const waiter of this.queue) {
        const grant = this.tryAcquire(waiter.shareId);
        if (!grant) continue;
        this.queue.splice(this.queue.indexOf(waiter), 1);
        waiter.grant(grant);
        break;
      }
    };
  }

  async acquire(signal: AbortSignal, shareId?: number): Promise<Release> {
    signal.throwIfAborted();
    const slot = this.tryAcquire(shareId);
    if (slot) return slot;
    const limits = this.options.queue;
    if (!limits || this.queue.length >= limits.capacity) {
      throw Object.assign(new Error('当前正在转码的 HLS 分片较多，请稍后重试'), {
        statusCode: 503,
      });
    }
    if (
      shareId !== undefined &&
      (this.queue.filter((entry) => entry.shareId !== undefined).length >= limits.publicLimit ||
        this.queue.filter((entry) => entry.shareId === shareId).length >= limits.perShare)
    ) {
      throw Object.assign(new Error('分享视频分片请求过于频繁，请稍后重试'), { statusCode: 429 });
    }

    return new Promise<Release>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = {
        shareId,
        grant(release) {
          cleanup();
          resolve(release);
        },
      };
      const remove = (error: unknown) => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        cleanup();
        reject(error);
      };
      const onAbort = () => remove(signal.reason ?? new Error('请求已关闭'));
      const timer = setTimeout(
        () =>
          remove(
            Object.assign(new Error('视频分片排队超时，请稍后重试'), {
              statusCode: 503,
            }),
          ),
        limits.timeoutMs,
      ).unref();
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }
}

export const streamSlots = new EncodeSlots(2, { reserved: 1 });
export const hlsSlots = new EncodeSlots(3, {
  reserved: 1,
  queue: { capacity: 12, publicLimit: 6, perShare: 2, timeoutMs: 15_000 },
});
// This pool is exclusively for derivatives of shared videos; gallery playback
// uses the two pools above. Still allow only one conversion per link.
export const privateVideoSlots = new EncodeSlots(2, { reserved: 0 });
