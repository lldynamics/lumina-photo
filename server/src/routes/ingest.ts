import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import type { AutoIngestManager } from '../media/autoIngest.js';
import type {
  IngestWatcherCreateRequest,
  IngestWatcherUpdateRequest,
  TransferPairingRequest,
  TransferPairingResponse,
} from '../types.js';
import { requireGlobalAdmin } from './auth.js';
import { requirePositiveId } from './routeUtils.js';

const TOKEN_ASCII_RE = /^[!-~]{32,256}$/;

function validateTransferEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function registerIngestRoutes(app: FastifyInstance, autoIngest: AutoIngestManager): void {
  app.get('/api/ingest/watchers', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能管理自动收件箱')) return;
    return { watchers: autoIngest.listWatchers() };
  });

  app.post<{ Body: IngestWatcherCreateRequest }>('/api/ingest/watchers', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能创建自动收件箱')) return;
    const watcher = autoIngest.createWatcher(req.body ?? ({} as IngestWatcherCreateRequest));
    return reply.code(201).send({ watcher, watchers: autoIngest.listWatchers() });
  });

  app.patch<{ Params: { id: string }; Body: IngestWatcherUpdateRequest }>('/api/ingest/watchers/:id', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能修改自动收件箱')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    return { watcher: autoIngest.updateWatcher(id, req.body ?? {}), watchers: autoIngest.listWatchers() };
  });

  app.delete<{ Params: { id: string } }>('/api/ingest/watchers/:id', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能删除自动收件箱')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    if (!(await autoIngest.deleteWatcher(id))) return reply.code(404).send({ error: '自动收件箱规则不存在' });
    return { ok: true, watchers: autoIngest.listWatchers() };
  });

  app.post<{ Params: { id: string } }>('/api/ingest/watchers/:id/run', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能执行自动收件箱入库')) return;
    const id = requirePositiveId(req.params.id, reply, '无效的收件箱 ID');
    if (!id) return;
    return await autoIngest.runWatcherNow(id, { ignoreMinAge: true });
  });

  app.post<{ Body: TransferPairingRequest }>('/api/ingest/transfer-pairing', async (req, reply) => {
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

    let exportDir: string | null = null;
    if (req.body?.watcherId !== undefined && req.body?.watcherId !== null) {
      const id = Number(req.body.watcherId);
      const watcher = Number.isInteger(id) && id > 0
        ? autoIngest.listWatchers().find((w) => w.id === id)
        : undefined;
      if (!watcher) {
        return reply.code(404).send({ error: '所选自动收件箱规则不存在' });
      }
      exportDir = watcher.sourcePath;
    }

    const pairingUri = `lumina://transfer?endpoint=${encodeURIComponent(endpoint)}&token=${encodeURIComponent(token)}`;
    const qrSvg = await QRCode.toString(pairingUri, { type: 'svg', margin: 1, width: 220 });

    const envLines = [
      `LUMINA_TRANSFER_TOKEN=${shellQuote(token)}`,
      `LUMINA_TRANSFER_INBOX='/path/to/transfer-inbox'`,
      `LUMINA_TRANSFER_BACKUP='/path/to/independent-backup'`,
      ...(exportDir ? [`LUMINA_TRANSFER_EXPORT_DIR=${shellQuote(exportDir)}`] : []),
      'node nas/server.mjs',
    ];

    const payload: TransferPairingResponse = {
      endpoint,
      token,
      pairingUri,
      qrSvg,
      exportDir,
      envSnippet: envLines.join(' \\\n  '),
    };
    return reply.header('Cache-Control', 'private, no-store').send(payload);
  });
}
