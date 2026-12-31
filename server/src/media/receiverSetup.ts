import { CLOCK_SKEW_MS, validTransfer } from '../../../mobile/nas/transferSigning.mjs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { IngestWatcher, ReceiverSetup } from '../types.js';
import { ImportSource } from './importSource.js';
import { TRANSFER_QUEUE, targetFor } from './transferIngest.js';

type Target = Pick<IngestWatcher, 'id' | 'targetLibraryId' | 'targetFolderPath'>;
export function receiverTarget(watcher: Target) {
  return targetFor(watcher.id, watcher.targetLibraryId, watcher.targetFolderPath);
}

// A recent status marker helps diagnose a shared mount. Never use it for a
// deletion decision, authentication or proof that any media was copied.
export async function readReceiverSetup(watcher: Target & { sourcePath: string }, available: boolean): Promise<ReceiverSetup> {
  const empty: ReceiverSetup = {
    state: 'unavailable', observedAt: null, primaryReady: false, backupMounted: false, syntheticOnly: false,
  };
  if (!available) return empty;
  let source: ImportSource | undefined;
  try {
    const root = new ImportSource(watcher.sourcePath);
    source = root;
    if (root.root !== watcher.sourcePath) return empty;
    const queue = await root.withDirectory('', dir => lstat(path.join(dir, TRANSFER_QUEUE), { bigint: true }));
    root.rememberDirectory(TRANSFER_QUEUE, queue);
    return await root.withDirectory(TRANSFER_QUEUE, async dir => {
      const file = path.join(dir, 'receiver-status.json');
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.size > 2048n) return empty;
      const pin = await root.pin(file, info);
      try {
        const data = JSON.parse(await readFile(pin.path, 'utf8'));
        if (!validTransfer('setup',data) || !Number.isSafeInteger(data.at) || data.at <= 0 || data.at > 8.64e15 || data.exportReady !== true ||
            typeof data.syntheticOnly !== 'boolean' || typeof data.backupMounted !== 'boolean' ||
            typeof data.primaryReady !== 'boolean') return empty;
        const age = Date.now() - data.at;
        if (age > 120_000 || age < -CLOCK_SKEW_MS) return { ...empty, state: 'stale' as const, observedAt: data.at };
        const state: ReceiverSetup['state'] = !data.targetLabel ? 'unbound'
          : data.targetLabel === receiverTarget(watcher) ? 'matched' : 'mismatch';
        return { state, observedAt: data.at, primaryReady: data.primaryReady, backupMounted: data.backupMounted, syntheticOnly: data.syntheticOnly };
      } finally { await pin.close(); }
    });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { ...empty, state: 'unseen' } : empty;
  } finally { await source?.close(); }
}
