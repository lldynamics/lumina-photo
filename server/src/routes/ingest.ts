import { validateTransferEndpoint } from '../services/listenerAddress.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { receiverTarget } from '../media/receiverSetup.js';
import type { AutoIngestManager } from '../media/autoIngest.js';
import type {
  IngestWatcherCreateRequest,
  IngestWatcherUpdateRequest,
  SourceCleanupRequest,
  TransferPairingRequest,
  TransferPairingResponse,
} from '../types.js';
import { requireGlobalAdmin } from './auth.js';
import { requirePositiveId } from './routeUtils.js';

const TOKEN_ASCII_RE = /^[!-~]{32,256}$/;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// A shell assignment and a Node environment file have different quoting rules.
// Leave storage paths empty so the receiver requires an explicit choice of disks.
function receiverEnvFile(values: Record<string, string>): string | undefined {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (/[\0\r\n]/.test(value)) return undefined;
    const quote = ["'", '"', '`'].find(q => !value.includes(q));
    if (!quote) return undefined;
    lines.push(`${name}=${quote}${value}${quote}`);
  }
  const file = lines.join('\n') + '\n';
  const parsed = parseEnv(file);
  return Object.entries(values).every(([k, v]) => parsed[k] === v) ? file : undefined;
}

function galleryUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || (url.origin !== raw && url.origin + '/' !== raw)) return null;
    url.searchParams.set('section', 'inbox');
    return url;
  } catch {
    return null;
  }
}

// The private file lets NAS installations rotate the pairing key without
// embedding secrets in a container definition or a release directory.
function configuredReceiver() {
  const { LUMINA_DATA_DIR, LUMINA_TRANSFER_ENDPOINT, LUMINA_TRANSFER_PAIRING_KEY } = process.env;
  if (LUMINA_TRANSFER_PAIRING_KEY !== undefined) {
    const endpoint = validateTransferEndpoint(LUMINA_TRANSFER_ENDPOINT);
    const key = LUMINA_TRANSFER_PAIRING_KEY ?? '';
    return endpoint && TOKEN_ASCII_RE.test(key) ? { endpoint, key } : null;
  }
  if (!LUMINA_DATA_DIR || !path.isAbsolute(LUMINA_DATA_DIR) || !process.getuid) return null;
  try {
    const fd = fs.openSync(path.join(LUMINA_DATA_DIR, '.phone-pairing.json'),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || info.size > 4096) return null;
      const config = JSON.parse(fs.readFileSync(fd, 'utf8'));
      const endpoint = validateTransferEndpoint(config.endpoint);
      // Autostart can persist a public endpoint but never the pairing secret.
      // Keep the private file authoritative and reject a different destination.
      if (LUMINA_TRANSFER_ENDPOINT !== undefined && endpoint !== validateTransferEndpoint(LUMINA_TRANSFER_ENDPOINT)) return null;
      const key: unknown = config.key;
      return endpoint && typeof key === 'string' && TOKEN_ASCII_RE.test(key) ? { endpoint, key } : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function registerIngestRoutes(
  app: FastifyInstance,
  autoIngest: AutoIngestManager,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
): void {
  const assertAllowed = (req: FastifyRequest) => {
    if (sessionStillCurrent && !sessionStillCurrent(req)) {
      throw Object.assign(new Error('访问权限已变化'), { statusCode: 403 });
    }
  };
  // One independently rotatable key per receiver. Never expose its master bearer.
  app.get('/api/ingest/backup-service', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能发现备份服务')) return;
    reply.header('Cache-Control', 'private, no-store');
    return { endpoint: configuredReceiver()?.endpoint ?? null };
  });
  app.post<{ Body: { endpoint?: string; model?: string } }>('/api/ingest/backup-device', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能配对备份设备')) return;
    reply.header('Cache-Control', 'private, no-store');
    const service = configuredReceiver();
    if (!service || req.body?.endpoint !== service.endpoint) {
      return reply.code(409).send({ error: '备份服务未配置或目标已变化，请重新确认' });
    }
    const model = req.body.model;
    if (model !== 'iPhone' && model !== 'iPad') return reply.code(400).send({ error: '未知设备类型' });
    const identity = ['lb2', crypto.randomBytes(16).toString('hex'), model, Date.now()].join('.');
    const signature = crypto.createHmac('sha256', service.key).update(identity).digest('hex');
    return { endpoint: service.endpoint, token: identity + '.' + signature };
  });

  app.get<{ Params: { id: string } }>('/api/ingest/watchers/:id/receiver-setup', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能核对接收端配置')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    reply.header('Cache-Control', 'private, no-store');
    const result = await autoIngest.receiverSetup(id);
    assertAllowed(req);
    return result;
  });

  app.get('/api/ingest/watchers', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能管理自动收件箱')) return;
    return { watchers: autoIngest.listWatchers() };
  });

  app.post<{ Body: IngestWatcherCreateRequest }>('/api/ingest/watchers', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能创建自动收件箱')) return;
    const watcher = autoIngest.createWatcher(req.body ?? ({} as IngestWatcherCreateRequest));
    return reply.code(201).send({ watcher, watchers: autoIngest.listWatchers() });
  });

  app.patch<{ Params: { id: string }; Body: IngestWatcherUpdateRequest }>('/api/ingest/watchers/:id', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能修改自动收件箱')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    return { watcher: autoIngest.updateWatcher(id, req.body ?? {}), watchers: autoIngest.listWatchers() };
  });

  app.delete<{ Params: { id: string } }>('/api/ingest/watchers/:id', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能删除自动收件箱')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    if (!(await autoIngest.deleteWatcher(id))) return reply.code(404).send({ error: '自动收件箱规则不存在' });
    return { ok: true, watchers: autoIngest.listWatchers() };
  });

  app.post<{ Params: { id: string } }>('/api/ingest/watchers/:id/run', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能执行自动收件箱入库')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    return await autoIngest.runWatcherNow(id, { ignoreMinAge: true });
  });

  app.post<{ Params: { id: string } }>('/api/ingest/watchers/:id/cancel', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能停止自动收件箱入库')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    return autoIngest.cancelWatcherRun(id);
  });

  app.post<{ Params: { id: string } }>('/api/ingest/watchers/:id/cleanup/preview', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能核验收件箱清理')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    reply.header('Cache-Control', 'private, no-store');
    assertAllowed(req);
    const preview = await autoIngest.previewWatcherCleanup(id, () => assertAllowed(req));
    assertAllowed(req);
    return preview;
  });

  app.post<{ Params: { id: string }; Body: SourceCleanupRequest }>('/api/ingest/watchers/:id/cleanup', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能执行收件箱安全清理')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    if (req.body?.confirm !== true) {
      return reply.code(400).send({ error: '安全清理需要传入 confirm: true 二次确认' });
    }
    reply.header('Cache-Control', 'private, no-store');
    assertAllowed(req);
    const result = await autoIngest.cleanupWatcherSource(
      id,
      {
        planId: req.body?.planId,
        cleanDuplicates: req.body?.cleanDuplicates !== false,
        cleanRetained: req.body?.cleanRetained !== false,
        pruneEmptyDirs: req.body?.pruneEmptyDirs !== false,
      },
      () => assertAllowed(req),
    );
    assertAllowed(req);
    return result;
  });

  app.post<{ Body: TransferPairingRequest }>('/api/ingest/transfer-pairing', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能生成上传助手配对码')) return;
    const endpoint = validateTransferEndpoint(req.body?.endpoint);
    if (!endpoint) {
      return reply.code(400).send({ error: '请填写有效的 HTTPS 接收地址（不允许携带账号、查询参数或片段）' });
    }
    const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const generate = req.body?.generateToken === true || rawToken.length === 0;
    const token = generate ? crypto.randomBytes(24).toString('hex') : rawToken;
    if (!TOKEN_ASCII_RE.test(token)) {
      return reply.code(400).send({ error: '访问令牌须为 32–256 位不含空白的 ASCII 字符' });
    }

    const gallery = galleryUrl(req.body?.galleryOrigin);
    if (req.body?.galleryOrigin !== undefined && !gallery) {
      return reply.code(400).send({ error: '网页相册地址须为纯 HTTPS 来源地址' });
    }
    let exportDir: string | null = null;
    let targetId: string | null = null;
    if (req.body?.watcherId !== undefined && req.body?.watcherId !== null) {
      const id = Number(req.body.watcherId);
      const watcher = Number.isInteger(id) && id > 0
        ? autoIngest.listWatchers().find((w) => w.id === id)
        : undefined;
      if (!watcher) {
        return reply.code(404).send({ error: '所选自动收件箱规则不存在' });
      }
      exportDir = watcher.sourcePath;
      targetId = receiverTarget(watcher);
      if (gallery) {
        gallery.searchParams.set('section', 'folderAlbum');
        gallery.searchParams.set('libraryId', String(watcher.targetLibraryId));
        gallery.searchParams.set('folderPath', watcher.targetFolderPath);
      }
    }

    const pairingUri = `lumina://transfer?endpoint=${encodeURIComponent(endpoint)}&token=${encodeURIComponent(token)}` +
      (gallery ? `&gallery=${encodeURIComponent(gallery.href)}` : '');
    if (pairingUri.length > 2300) {
      return reply.code(400).send({ error: '配对链接过长，请缩短接收地址或目标文件夹路径' });
    }
    const qrSvg = await QRCode.toString(pairingUri, { type: 'svg', margin: 1, width: 220 });

    const values = {
      LUMINA_TRANSFER_TOKEN: token,
      LUMINA_TRANSFER_INBOX: '',
      LUMINA_TRANSFER_BACKUP: '',
      ...(exportDir ? { LUMINA_TRANSFER_EXPORT_DIR: exportDir } : {}),
      ...(targetId ? { LUMINA_TRANSFER_TARGET_ID: targetId } : {}),
    };
    const envLines = Object.entries({
      ...values, LUMINA_TRANSFER_INBOX: '/path/to/transfer-inbox',
      LUMINA_TRANSFER_BACKUP: '/path/to/independent-backup',
    }).map(([name, value]) => `${name}=${shellQuote(value)}`);
    envLines.push('node nas/server.mjs');

    const payload: TransferPairingResponse = {
      endpoint,
      token,
      pairingUri,
      qrSvg,
      exportDir,
      targetLabel: targetId,
      envFile: receiverEnvFile(values),
      envSnippet: envLines.join(' \\\n  '),
    };
    return reply.header('Cache-Control', 'private, no-store').send(payload);
  });
}
