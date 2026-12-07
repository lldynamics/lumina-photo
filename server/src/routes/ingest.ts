import type { FastifyInstance } from 'fastify';
import type { AutoIngestManager } from '../media/autoIngest.js';
import type { IngestWatcherCreateRequest, IngestWatcherUpdateRequest } from '../types.js';
import { requireGlobalAdmin } from './auth.js';
import { requirePositiveId } from './routeUtils.js';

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
}
