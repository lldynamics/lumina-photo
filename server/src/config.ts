import { galleryOrigin } from './services/listenerAddress.mjs';
import { debugFallback } from './services/logger.js';
import { parseAllowedRoots } from './services/allowedRoots.mjs';
import { assertPrivateWindowsDataDirectory } from './services/windowsDataDirectory.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackAddress } from './services/cryptoAuth.js';

// Build output mirrors the shared package and server source tree under dist.
const sourceDir = path.dirname(fileURLToPath(import.meta.url));
export const runtimeDir = import.meta.url.endsWith('.ts') ? sourceDir : path.resolve(sourceDir, '../..');
const __dirname = runtimeDir;
const versionFile = [path.join(__dirname, 'build-info.json'), path.resolve(__dirname, '../../package.json'),
  path.resolve(__dirname, '../package.json')].find(file => fs.existsSync(file));
const appVersion: string = versionFile ? JSON.parse(fs.readFileSync(versionFile, 'utf8')).version : 'unknown';

export interface AiQuietHoursWindow {
  startMin: number;
  endMin: number;
  raw: string;
}

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  thumbsSmDir: string;
  thumbsLgDir: string;
  facesCacheDir: string;
  videoPreviewsDir: string;
  aiModelsDir: string;
  backupsDir: string;
  tmpDir: string;
  scanConcurrency: number;
  scanIntervalMin: number;
  aiThrottleMs: number;
  aiQuietHours: AiQuietHoursWindow | null;
  autoBackupIntervalHours: number;
  autoBackupKeep: number;
  lgCacheMaxBytes: number;
  webDistDir: string;
  allowedRoots: string[];
  corsOrigins: string[];
  trustProxy: boolean;
  trustedProxyIps?: string[];
  proxyIpHeader?: 'x-forwarded-for' | 'x-real-ip' | 'cf-connecting-ip';
  tlsCertPath: string | null;
  tlsKeyPath: string | null;
  publicOrigin: string | null;
  trustedGalleryOrigins?: string[];
  allowInsecureLan: boolean;
  adminPasscodeEnv: string | null;
  storeAdminPasscode: boolean;
  version: string;
}

function parseOriginList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseClampedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function parseAiQuietHours(raw: string | undefined | null): AiQuietHoursWindow | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return null;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { startMin, endMin, raw: `${pad(sh)}:${pad(sm)}-${pad(eh)}:${pad(em)}` };
}

export function isWithinQuietHours(window: AiQuietHoursWindow | null, now = new Date()): boolean {
  if (!window) return true;
  const curMin = now.getHours() * 60 + now.getMinutes();
  if (window.startMin < window.endMin) {
    return curMin >= window.startMin && curMin < window.endMin;
  }
  return curMin >= window.startMin || curMin < window.endMin;
}

export function msUntilQuietHoursStart(window: AiQuietHoursWindow, now = new Date()): number {
  const curSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const targetSec = window.startMin * 60;
  let deltaSec = targetSec - curSec;
  if (deltaSec <= 0) deltaSec += 24 * 3600;
  return Math.max(1000, deltaSec * 1000 - now.getMilliseconds());
}

export function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(
    overrides.dataDir ??
      process.env.LUMINA_DATA_DIR ??
      path.join(os.homedir(), '.lumina-photo'),
  );

  const trustedProxyIps = overrides.trustedProxyIps ?? (process.env.LUMINA_TRUSTED_PROXY_IPS ?? '')
    .split(',').map(ip => ip.trim()).filter(Boolean);
  if (trustedProxyIps.some(ip => !isIP(ip))) throw new Error('LUMINA_TRUSTED_PROXY_IPS 必须是逗号分隔的 IP 地址');
  const proxyIpHeader = overrides.proxyIpHeader ?? (process.env.LUMINA_PROXY_IP_HEADER?.trim().toLowerCase() || undefined);
  if (proxyIpHeader !== undefined && proxyIpHeader !== 'x-forwarded-for' && proxyIpHeader !== 'x-real-ip' && proxyIpHeader !== 'cf-connecting-ip') {
    throw new Error('LUMINA_PROXY_IP_HEADER 应为 X-Forwarded-For、X-Real-IP 或 CF-Connecting-IP');
  }
  const lgCacheMb = Number(process.env.LUMINA_LG_CACHE_MB || 4096);
  const cert = overrides.tlsCertPath !== undefined ? overrides.tlsCertPath : process.env.LUMINA_TLS_CERT?.trim() || null;
  const key = overrides.tlsKeyPath !== undefined ? overrides.tlsKeyPath : process.env.LUMINA_TLS_KEY?.trim() || null;
  if (Boolean(cert) !== Boolean(key)) throw new Error('HTTPS 必须同时配置 LUMINA_TLS_CERT 和 LUMINA_TLS_KEY');
  if (cert && key) {
    for (const [variable, file] of [['LUMINA_TLS_CERT', cert], ['LUMINA_TLS_KEY', key]] as const) {
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size === 0) throw new Error('需要非空 PEM 文件');
        fs.accessSync(file, fs.constants.R_OK);
      } catch (cause) {
        throw new Error(`无法读取 ${variable} 指定的文件 ${file}，请检查证书挂载路径和运行账号的读取权限`, { cause });
      }
    }
  }
  const rawOrigin = overrides.publicOrigin !== undefined ? overrides.publicOrigin : process.env.LUMINA_PUBLIC_ORIGIN?.trim() || null;
  const host = overrides.host ?? (process.env.HOST || '127.0.0.1');
  const allowInsecureLan = overrides.allowInsecureLan ??
    (process.env.LUMINA_ALLOW_INSECURE_LAN === '1');
  if (!cert && !isLoopbackAddress(host) && !allowInsecureLan) {
    throw new Error('非本机 HTTP 默认禁止：请配置 HTTPS，或明确设置 LUMINA_ALLOW_INSECURE_LAN=1');
  }
  const publicOrigin = rawOrigin ? galleryOrigin(rawOrigin, 'LUMINA_PUBLIC_ORIGIN') : null;
  const aliases = overrides.trustedGalleryOrigins ?? parseOriginList(process.env.LUMINA_TRUSTED_GALLERY_ORIGINS);
  const trustedGalleryOrigins = [...new Set(aliases.map(value => galleryOrigin(value, 'LUMINA_TRUSTED_GALLERY_ORIGINS')))];

  return {
    port: overrides.port ?? Number(process.env.PORT || 3840),
    host,
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, 'lumina.db'),
    thumbsSmDir: overrides.thumbsSmDir ?? path.join(dataDir, 'thumbs', 'sm'),
    thumbsLgDir: overrides.thumbsLgDir ?? path.join(dataDir, 'thumbs', 'lg'),
    facesCacheDir:
      overrides.facesCacheDir ?? path.join(dataDir, 'thumbs', 'faces'),
    videoPreviewsDir:
      overrides.videoPreviewsDir ??
      path.join(dataDir, 'thumbs', 'video-previews'),
    aiModelsDir: overrides.aiModelsDir ?? path.join(dataDir, 'ai-models'),
    backupsDir: overrides.backupsDir ?? path.join(dataDir, 'backups'),
    tmpDir: overrides.tmpDir ?? path.join(dataDir, 'tmp'),
    scanConcurrency:
      overrides.scanConcurrency ??
      parseClampedInt(process.env.LUMINA_SCAN_CONCURRENCY, Math.min(6, Math.max(2, os.cpus().length - 1)), 1, 12),
    scanIntervalMin:
      overrides.scanIntervalMin ??
      (() => {
        const raw = process.env.LUMINA_SCAN_INTERVAL_MIN?.trim();
        if (!raw) return 0;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) return 0;
        return Math.min(1440, Math.max(5, Math.trunc(parsed)));
      })(),
    aiThrottleMs:
      overrides.aiThrottleMs ?? parseClampedInt(process.env.LUMINA_AI_THROTTLE_MS, 0, 0, 5000),
    aiQuietHours:
      overrides.aiQuietHours !== undefined
        ? overrides.aiQuietHours
        : parseAiQuietHours(process.env.LUMINA_AI_QUIET_HOURS),
    autoBackupIntervalHours:
      overrides.autoBackupIntervalHours ??
      (() => {
        const raw = process.env.LUMINA_AUTO_BACKUP_INTERVAL_HOURS?.trim();
        if (!raw) return 0;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) return 0;
        return Math.min(720, Math.max(1, Math.trunc(parsed)));
      })(),
    autoBackupKeep:
      overrides.autoBackupKeep ?? parseClampedInt(process.env.LUMINA_AUTO_BACKUP_KEEP, 7, 1, 50),
    lgCacheMaxBytes:
      overrides.lgCacheMaxBytes ??
      (Number.isFinite(lgCacheMb) && lgCacheMb > 0 ? lgCacheMb : 4096) * 1024 * 1024,
    webDistDir:
      overrides.webDistDir ?? path.resolve(__dirname, '../../web/dist'),
    allowedRoots:
      overrides.allowedRoots ?? parseAllowedRoots(process.env.LUMINA_ALLOWED_ROOTS),
    corsOrigins:
      overrides.corsOrigins ?? parseOriginList(process.env.LUMINA_CORS_ORIGINS),
    proxyIpHeader: proxyIpHeader || undefined,
    trustedProxyIps,
    trustProxy:
      overrides.trustProxy ??
      (process.env.LUMINA_TRUST_PROXY === '1' ||
        process.env.LUMINA_TRUST_PROXY === 'true'),
    tlsCertPath: cert ? path.resolve(cert) : null,
    tlsKeyPath: key ? path.resolve(key) : null,
    publicOrigin,
    trustedGalleryOrigins,
    allowInsecureLan,
    adminPasscodeEnv:
      overrides.adminPasscodeEnv !== undefined
        ? overrides.adminPasscodeEnv
        : process.env.LUMINA_ADMIN_PASSCODE?.trim() || null,
    storeAdminPasscode: overrides.storeAdminPasscode ?? process.env.LUMINA_STORE_ADMIN_PASSCODE === '1',
    version: overrides.version ?? appVersion,
  };
}

export function ensurePrivateDataRoot(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync.native(dataDir);
  if (process.platform === 'win32') {
    assertPrivateWindowsDataDirectory(realDir);
    return realDir;
  }
  const defaultPath = path.join(os.homedir(), '.lumina-photo');
  let defaultRealDir = path.resolve(defaultPath);
  try {
    defaultRealDir = fs.realpathSync.native(defaultPath);
  } catch {
    debugFallback('config.resolveDataDirectory');
  }
  const fd = fs.openSync(realDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (st.uid === process.getuid?.() && (st.mode & 0o077) !== 0 &&
        realDir === defaultRealDir) {
      fs.fchmodSync(fd, st.mode & 0o700);
    } else if (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
      throw new Error('数据目录必须归当前用户所有，且仅允许该用户访问。请检查 LUMINA_DATA_DIR 的所有者和权限（0700）。');
    }
  } finally {
    fs.closeSync(fd);
  }
  return realDir;
}

export function ensureDataDirs(cfg: AppConfig): void {
  ensurePrivateDataRoot(cfg.dataDir);
  fs.mkdirSync(cfg.thumbsSmDir, { recursive: true });
  fs.mkdirSync(cfg.thumbsLgDir, { recursive: true });
  fs.mkdirSync(cfg.facesCacheDir, { recursive: true });
  fs.mkdirSync(cfg.videoPreviewsDir, { recursive: true });
  fs.mkdirSync(cfg.aiModelsDir, { recursive: true });
  fs.mkdirSync(cfg.backupsDir, { recursive: true });
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  cleanStaleTempFiles(cfg.tmpDir, cfg.backupsDir);
}

export function cleanStaleTempFiles(tmpDir: string, backupsDir?: string): void {
  try {
    const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
    const now = Date.now();
    const cutoffMs = now - 30 * 60_000;
    const chunkCutoffMs = now - 24 * 3600_000;

    for (const entry of entries) {
      const fullPath = path.join(tmpDir, entry.name);
      if (entry.isDirectory() && entry.name === 'chunks') {
        try {
          const sessions = fs.readdirSync(fullPath, { withFileTypes: true });
          for (const sess of sessions) {
            const sessDir = path.join(fullPath, sess.name);
            try {
              let latestMtime = fs.statSync(sessDir).mtimeMs;
              if (sess.isDirectory()) {
                for (const part of fs.readdirSync(sessDir)) {
                  const pst = fs.statSync(path.join(sessDir, part));
                  if (pst.mtimeMs > latestMtime) latestMtime = pst.mtimeMs;
                }
              }
              if (latestMtime < chunkCutoffMs) {
                fs.rmSync(sessDir, { recursive: true, force: true });
              }
            } catch {
              // ignore transient file races
              debugFallback('config.cleanUpSession');
            }
          }
        } catch {
          debugFallback('config.inspectSessions');
        }
        continue;
      }

      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoffMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // ignore transient file races
        debugFallback('config.cleanUpStage');
      }
    }
    if (backupsDir) {
      try {
        for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.startsWith('.lumina-') || !entry.name.endsWith('.tmp')) continue;
          const fullPath = path.join(backupsDir, entry.name);
          try {
            if (fs.statSync(fullPath).mtimeMs < cutoffMs) {
              fs.rmSync(fullPath, { force: true });
            }
          } catch {
            // ignore transient file races
            debugFallback('config.cleanUpBackup');
          }
        }
      } catch {
        // ignore backupsDir scan errors
        debugFallback('config.inspectBackups');
      }
    }
  } catch {
    // ignore cleanup errors
    debugFallback('config.inspectStaging');
  }
}
