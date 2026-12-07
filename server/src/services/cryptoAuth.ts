import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';

export const MAX_SECRET_LENGTH = 256;

export function getOrCreateHmacSecret(cfg: AppConfig, filename: string, required = false): string {
  const secretPath = path.join(cfg.dataDir, filename);
  try {
    if (fs.existsSync(secretPath)) {
      if (required) {
        const st = fs.lstatSync(secretPath);
        if (!st.isFile() || st.nlink !== 1 || (process.platform !== 'win32' &&
            (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0))) {
          throw new Error('本机管理员凭据必须是仅当前用户可读的普通文件');
        }
      }
      const content = fs.readFileSync(secretPath, 'utf8').trim();
      if (required && !/^[0-9a-f]{64}$/.test(content)) throw new Error('本机管理员凭据格式不正确');
      if (content.length >= 32) {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(secretPath, 0o600);
          } catch {
            // ignore chmod failure on read-only or special filesystems
          }
        }
        return content;
      }
    }
    const generated = crypto.randomBytes(32).toString('hex');
    const tmpPath = `${secretPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, generated, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, secretPath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(secretPath, 0o600);
      } catch {
        // ignore chmod failure
      }
    }
    return generated;
  } catch (err) {
    if (required) throw new Error('无法读写本机管理员凭据文件', { cause: err });
    console.error(`[auth] Failed to persist HMAC secret (${filename}), falling back to ephemeral secret:`, err);
    return crypto.randomBytes(32).toString('hex');
  }
}

export function hashSecretAsync(secret: string): Promise<string> {
  if (secret.length > MAX_SECRET_LENGTH) {
    return Promise.reject(new Error(`口令长度不能超过 ${MAX_SECRET_LENGTH} 位字符`));
  }
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, salt, 32, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`${salt}:${derivedKey.toString('hex')}`);
    });
  });
}

export function verifySecretAsync(
  secret: string,
  stored: string,
): Promise<boolean> {
  if (secret.length > MAX_SECRET_LENGTH) return Promise.resolve(false);
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return Promise.resolve(false);
  const expected = Buffer.from(expectedHex, 'hex');
  return new Promise((resolve) => {
    crypto.scrypt(secret, salt, 32, (err, actual) => {
      if (err || actual.length !== expected.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(actual, expected));
    });
  });
}

export function signTokenHmac(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function safeCompareHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === 'localhost'
  );
}

export function extractClientIp(
  req: {
    ip?: string;
    headers: Record<string, string | string[] | undefined>;
    raw: { socket: { remoteAddress?: string } };
  },
  cfg: { trustProxy: boolean },
): string {
  const clampIp = (val: string) => val.trim().slice(0, 64) || 'unknown';
  const remote = clampIp(req.raw.socket.remoteAddress || req.ip || 'unknown');
  if (cfg.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const rawXff = Array.isArray(xff) ? xff.join(',') : xff;
    if (rawXff) {
      const hops = rawXff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isLoopbackAddress(hops[i])) {
          return clampIp(hops[i]);
        }
      }
      if (hops.length > 0) {
        return clampIp(hops[hops.length - 1]);
      }
    }
    const cfIp = req.headers['cf-connecting-ip'];
    const rawCf = Array.isArray(cfIp) ? cfIp[0] : cfIp;
    if (rawCf?.trim()) return clampIp(rawCf);
    const realIp = req.headers['x-real-ip'];
    const rawReal = Array.isArray(realIp) ? realIp[0] : realIp;
    if (rawReal?.trim()) return clampIp(rawReal);
  }
  return remote;
}

export class SlidingWindowRateLimiter {
  private buckets = new Map<string, Array<{ at: number }>>();
  private maxAttempts: number;
  private windowMs: number;
  private maxKeys: number;
  private lastCleanup = Date.now();

  constructor(maxAttempts = 8, windowMs = 5 * 60_000, maxKeys = 10_000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.maxKeys = Math.max(64, maxKeys);
  }

  isRateLimited(key: string): boolean {
    const safeKey = key.slice(0, 256);
    const now = Date.now();
    this.maybeCleanup(now);
    const hits = this.buckets.get(safeKey);
    if (!hits) return false;
    const valid = hits.filter((hit) => now - hit.at < this.windowMs);
    if (valid.length === 0) {
      this.buckets.delete(safeKey);
      return false;
    }
    this.buckets.set(safeKey, valid);
    return valid.length >= this.maxAttempts;
  }

  /** Reserve an attempt synchronously, before any asynchronous password check.
   *  Only the reservation belonging to a successful attempt is released. */
  reserve(key: string): (() => void) | null {
    if (this.isRateLimited(key)) return null;
    const safeKey = key.slice(0, 256);
    // Do not evict a live protected bucket to admit an attacker-selected key.
    if (!this.buckets.has(safeKey) && this.buckets.size >= this.maxKeys) return null;
    const hit = this.addHit(safeKey);
    return () => {
      const hits = this.buckets.get(safeKey);
      if (!hits) return;
      const remaining = hits.filter((entry) => entry !== hit);
      if (remaining.length) this.buckets.set(safeKey, remaining);
      else this.buckets.delete(safeKey);
    };
  }

  recordFailure(key: string): void {
    this.addHit(key.slice(0, 256));
  }

  private addHit(safeKey: string): { at: number } {
    const now = Date.now();
    this.maybeCleanup(now);
    const hits = (this.buckets.get(safeKey) ?? []).filter(
      (hit) => now - hit.at < this.windowMs,
    );
    const hit = { at: now };
    hits.push(hit);
    this.buckets.delete(safeKey);
    this.buckets.set(safeKey, hits);
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return hit;
  }

  reset(key: string): void {
    this.buckets.delete(key.slice(0, 256));
  }

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanup < 60_000 && this.buckets.size < this.maxKeys) {
      return;
    }
    this.lastCleanup = now;
    for (const [k, hits] of this.buckets.entries()) {
      const valid = hits.filter((hit) => now - hit.at < this.windowMs);
      if (valid.length === 0) this.buckets.delete(k);
      else this.buckets.set(k, valid);
    }
  }
}

export const SECURITY_RESPONSE_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "frame-ancestors 'none'",
};
