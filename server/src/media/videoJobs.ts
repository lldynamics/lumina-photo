import { FFMPEG_BIN } from './videoEncoding.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createAccessGuardTransform } from './accessGuard.js';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply } from 'fastify';
import { debugFallback } from '../services/logger.js';

export interface CachePruneOptions {
  inFlight: Map<string, Promise<void>>;
  dirPath: string;
  maxBytes: number;
  recursive?: boolean;
  fileFilter: (name: string) => boolean;
  canDelete?: (filePath: string) => boolean;
  canRemoveDir?: (dir: string) => boolean;
  targetFraction: number;
  minAgeMs?: number;
  walkConcurrency?: number;
  statConcurrency?: number;
}

export async function pruneCacheDirectory(opts: CachePruneOptions): Promise<void> {
  const dirKey = path.resolve(opts.dirPath);
  const existing = opts.inFlight.get(dirKey);
  if (existing) return existing;

  const walkConcurrency = opts.walkConcurrency ?? 8;
  const statConcurrency = opts.statConcurrency ?? 32;
  const task = (async () => {
    const candidates: string[] = [];
    const possiblyEmpty = new Set<string>();
    const queue = [dirKey];
    for (let head = 0; head < queue.length; ) {
      const batch = queue.slice(head, head + walkConcurrency);
      head += batch.length;
      const listings = await Promise.all(batch.map((dir) => fsPromises.readdir(dir, { withFileTypes: true }).catch(() => [])));
      for (let i = 0; i < batch.length; i++) {
        if (!listings[i].length) possiblyEmpty.add(batch[i]);
        for (const ent of listings[i]) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(batch[i], ent.name);
          if (ent.isDirectory()) {
            if (opts.recursive) queue.push(full);
          } else if (ent.isFile() && opts.fileFilter(ent.name)) {
            candidates.push(full);
          }
        }
      }
    }

    const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (let head = 0; head < candidates.length; head += statConcurrency) {
      const batch = candidates.slice(head, head + statConcurrency);
      const stats = await Promise.all(batch.map((p) => fsPromises.stat(p).catch(() => null)));
      for (let i = 0; i < batch.length; i++) {
        const st = stats[i];
        if (st && st.isFile()) {
          totalBytes += st.size;
          files.push({ filePath: batch[i], size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }

    const now = Date.now();
    const toRemove: string[] = [];
    if (totalBytes > opts.maxBytes || (opts.minAgeMs && files.some((f) => now - f.mtimeMs >= opts.minAgeMs!))) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const targetBytes = Math.floor(opts.maxBytes * opts.targetFraction);
      for (const f of files) {
        if (opts.canDelete && !opts.canDelete(f.filePath)) continue;
        if (totalBytes <= targetBytes && (!opts.minAgeMs || now - f.mtimeMs < opts.minAgeMs)) break;
        toRemove.push(f.filePath);
        totalBytes -= f.size;
      }
    }

    for (let head = 0; head < toRemove.length; head += statConcurrency) {
      await Promise.all(toRemove.slice(head, head + statConcurrency).map(async (p) => {
        if (opts.canDelete && !opts.canDelete(p)) return;
        await fsPromises.rm(p, { force: true }).catch(() => debugFallback('videoPipeline.removeCacheEntry'));
        possiblyEmpty.add(path.dirname(p));
      }));
    }
    // Keep fixed cache shards and the root. rmdir never removes a session
    // containing a new segment or a partially written file.
    if (opts.canRemoveDir) {
      for (let i = queue.length - 1; i > 0; i--) {
        const dir = queue[i];
        if (!possiblyEmpty.has(dir) || !opts.canRemoveDir(dir)) continue;
        try {
          await fsPromises.rmdir(dir);
          possiblyEmpty.add(path.dirname(dir));
        } catch (error) {
          if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            debugFallback('videoPipeline.removeEmptySession');
          }
        }
      }
    }
  })().finally(() => {
    if (opts.inFlight.get(dirKey) === task) opts.inFlight.delete(dirKey);
  });

  opts.inFlight.set(dirKey, task);
  return task;
}

const activeFfmpegChildren = new Set<ReturnType<typeof spawn>>();

export function trackFfmpegChild(child: ReturnType<typeof spawn>): ReturnType<typeof spawn> {
  activeFfmpegChildren.add(child);
  const untrack = () => { activeFfmpegChildren.delete(child); };
  child.once('close', untrack);
  child.once('error', untrack);
  return child;
}

export function killActiveVideoProcesses(): void {
  for (const child of Array.from(activeFfmpegChildren)) {
    try {
      if (!child.killed) child.kill('SIGKILL');
    } catch { debugFallback('videoPipeline.terminateTranscoder'); }
    activeFfmpegChildren.delete(child);
  }
}

export function sendAccessGuardedStream(reply: FastifyReply, stream: fs.ReadStream, checkAccess?: () => void) {
  const guarded = createAccessGuardTransform(checkAccess);
  const cancel = () => guarded.destroy();
  reply.raw.once('close', cancel);
  guarded.once('close', () => reply.raw.off('close', cancel));
  void pipeline(stream, guarded).catch(error => guarded.destroy(error));
  if (reply.raw.destroyed || reply.raw.closed) {
    cancel();
    return reply;
  }
  return reply.send(guarded);
}

export async function spawnFfmpeg(
  args: string[],
  opts: { timeout: number; fd?: number; signal?: AbortSignal; errorMsg: string },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = trackFfmpegChild(spawn(FFMPEG_BIN, args, {
      stdio: opts.fd === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', 'ignore', 'ignore', opts.fd],
      timeout: opts.timeout,
      signal: opts.signal,
      killSignal: 'SIGKILL',
    }));
    let failure: Error | undefined;
    child.once('error', (error) => { failure = error; });
    child.once('close', (code) => {
      if (failure || code !== 0) reject(failure ?? new Error(opts.errorMsg));
      else resolve();
    });
  });
}
