import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from '../config.js';
import type { DiskLevel } from '../types.js';

export const DISK_RESERVE = 1024 ** 3;
const RESUME_AT = DISK_RESERVE + 256 * 1024 ** 2;
const POLL_MS = 10_000;
export const DISK_MESSAGE = '服务器磁盘空间不足，写入已暂停。请释放空间后重试。';

export function isDiskFull(error: unknown): boolean {
  const err = error as { code?: string; errcode?: number };
  return err?.code === 'ENOSPC' || err?.code === 'EDQUOT' ||
    (err?.code === 'ERR_SQLITE_ERROR' && err.errcode === 13);
}

// A capacity preflight can reject a large operation without filling the volume.
export function isSpaceError(error: unknown): boolean {
  return isDiskFull(error) || (error as { statusCode?: number })?.statusCode === 507;
}

async function available(directory: string): Promise<number | null> {
  try {
    const { bavail, bsize } = await fs.statfs(directory);
    const bytes = Number(bavail) * Number(bsize);
    return Number.isFinite(bytes) && bsize > 0 ? bytes : null;
  } catch (error) {
    return isDiskFull(error) ? 0 : null;
  }
}

// Check the destination itself, including an external library on another volume.
export async function requireFreeSpace(directory: string, bytes: number): Promise<void> {
  const free = await available(directory);
  if (free !== null && free < DISK_RESERVE + bytes) {
    throw Object.assign(new Error('目标磁盘空间不足，请释放空间后重试。'), { statusCode: 507 });
  }
}

class DiskSpace {
  private readonly directories: string[];
  private readonly listeners = new Set<(level: DiskLevel) => void>();
  private pending?: Promise<DiskLevel>;
  private nextCheck = 0;
  private holdUntil = 0;
  private level: DiskLevel = 'unknown';

  constructor(cfg: AppConfig) {
    this.directories = [...new Set([cfg.dataDir, path.dirname(cfg.dbPath), cfg.tmpDir])];
  }

  private publish(level: DiskLevel) {
    if (level !== this.level) {
      this.level = level;
      for (const listener of this.listeners) listener(level);
    }
    return level;
  }

  subscribe(listener: (level: DiskLevel) => void) {
    this.listeners.add(listener);
    listener(this.level);
    return () => this.listeners.delete(listener);
  }

  get blocked() { return this.level === 'blocked'; }

  reportFull() {
    this.holdUntil = Date.now() + POLL_MS;
    this.publish('blocked');
  }

  async check(force = false): Promise<DiskLevel> {
    if (this.pending) return this.pending;
    if (!force && Date.now() < this.nextCheck) return this.level;
    this.pending = Promise.all(this.directories.map(available)).then(values => {
      this.nextCheck = Date.now() + 2000;
      const min = Math.min(...values.map(n => n ?? Infinity));
      // A failed probe cannot prove a full volume has recovered.
      if (Date.now() < this.holdUntil || min < DISK_RESERVE ||
        (this.level === 'blocked' && (min < RESUME_AT || values.includes(null)))) {
        return this.publish('blocked');
      }
      if (min < 2 * DISK_RESERVE) return this.publish('warning');
      return this.publish(values.includes(null) ? 'unknown' : 'ok');
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  monitor() {
    const timer = setInterval(() => void this.check(true), POLL_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  // Only wait between work units, never with a SQLite transaction open.
  async wait(stopped: () => boolean): Promise<boolean> {
    while (!stopped()) {
      if (await this.check() !== 'blocked') return !stopped();
      await delay(1000);
    }
    return false;
  }
}

const guards = new WeakMap<AppConfig, DiskSpace>();
export function diskSpace(cfg: AppConfig, original = cfg) {
  let guard = guards.get(original);
  if (!guard) {
    guard = new DiskSpace(original);
    guards.set(original, guard);
  }
  // Credential migration may return a copy after the scanner was created.
  if (original !== cfg) guards.set(cfg, guard);
  return guard;
}
