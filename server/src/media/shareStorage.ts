import { Worker } from 'node:worker_threads';
import { createLogger } from '../services/logger.js';
import { macRootDevices } from './libraryRoots.js';

const log = createLogger('share-storage');

interface FolderCheck {
  root: string;
  rootIdentity: string | null;
  folder: string;
  folderIdentity: string | null;
}

/** One lazy worker per server. Never reuse a successful disk check: replacing
 * a folder on an SMB share does not advance SQLite's data_version. */
export class ShareStorage {
  private worker?: Worker;
  private closed = false;
  private stopping = false;
  private nextId = 0;
  private readonly pending = new Map<number, (valid: boolean) => void>();

  private settleAll() {
    for (const resolve of this.pending.values()) resolve(false);
    this.pending.clear();
  }

  private start() {
    const worker = new Worker(new URL('./shareStorageWorker.mjs', import.meta.url), {
      workerData: { source: import.meta.url.endsWith('.ts') },
    });
    worker.on('message', ({ id, valid }: { id: number; valid: boolean }) => {
      if (this.worker !== worker) return;
      this.pending.get(id)?.(valid === true);
    });
    worker.on('error', () => {
      log.warn('分享目录验证线程出错，已中止正在等待的传输');
      if (this.worker === worker) this.settleAll();
    });
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.stopping = false;
      this.settleAll();
    });
    return worker;
  }

  verify(check: FolderCheck): Promise<boolean> {
    if (this.closed || this.stopping || this.pending.size >= 128) return Promise.resolve(false);
    const worker = (this.worker ??= this.start());
    const id = ++this.nextId;
    return new Promise<boolean>((resolve) => {
      const finish = (valid: boolean) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(valid);
      };
      const timer = setTimeout(() => {
        // A stalled system call must not accumulate an unlimited queue of
        // expired checks. Wait for the old thread to exit before restarting.
        this.stopping = true;
        this.settleAll();
        void worker.terminate().catch(() => log.warn('未能停止超时的分享目录验证线程'));
      }, 10_000).unref();
      this.pending.set(id, finish);
      try {
        worker.postMessage({ ...check, id, devices: macRootDevices(check.rootIdentity) });
      } catch {
        finish(false);
      }
    });
  }

  async close() {
    this.closed = true;
    this.settleAll();
    await this.worker?.terminate();
  }
}
