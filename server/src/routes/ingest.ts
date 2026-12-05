import type { FastifyInstance } from 'fastify';
import { FolderOperationError } from '../media/folderAlbums.js';
import { FolderPrivacyUnavailableError } from '../media/folderPrivacy.js';
import type { AutoIngestManager } from '../media/autoIngest.js';
import type {
  IngestWatcherCreateRequest,
  IngestWatcherUpdateRequest,
} from '../types.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';

function parseWatcherId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function registerIngestRoutes(
  app: FastifyInstance,
  autoIngest: AutoIngestManager,
): void {
  const ensureGlobalAdmin = (
    req: Parameters<typeof getRequestAuth>[0],
  ): boolean => {
    const auth = getRequestAuth(req);
    return (
      Boolean(auth?.authenticated) &&
      auth?.currentUser?.role === 'admin' &&
      getAllowedLibraryIds(req) === null
    );
  };

  app.get('/api/ingest/watchers', async (req, reply) => {
    if (!ensureGlobalAdmin(req)) {
      return reply.code(403).send({ error: '需要管理员权限才能管理自动收件箱' });
    }
    return { watchers: autoIngest.listWatchers() };
  });

  app.post<{ Body: IngestWatcherCreateRequest }>(
    '/api/ingest/watchers',
    async (req, reply) => {
      if (!ensureGlobalAdmin(req)) {
        return reply
          .code(403)
          .send({ error: '需要管理员权限才能创建自动收件箱' });
      }
      try {
        const watcher = autoIngest.createWatcher(req.body ?? ({} as IngestWatcherCreateRequest));
        return reply.code(201).send({
          watcher,
          watchers: autoIngest.listWatchers(),
        });
      } catch (err) {
        if (
          err instanceof FolderOperationError ||
          err instanceof FolderPrivacyUnavailableError
        ) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        return reply.code(500).send({ error: (err as Error).message });
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: IngestWatcherUpdateRequest }>(
    '/api/ingest/watchers/:id',
    async (req, reply) => {
      if (!ensureGlobalAdmin(req)) {
        return reply
          .code(403)
          .send({ error: '需要管理员权限才能修改自动收件箱' });
      }
      const id = parseWatcherId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的收件箱 ID' });
      try {
        const watcher = autoIngest.updateWatcher(id, req.body ?? {});
        return {
          watcher,
          watchers: autoIngest.listWatchers(),
        };
      } catch (err) {
        if (
          err instanceof FolderOperationError ||
          err instanceof FolderPrivacyUnavailableError
        ) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        return reply.code(500).send({ error: (err as Error).message });
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/ingest/watchers/:id',
    async (req, reply) => {
      if (!ensureGlobalAdmin(req)) {
        return reply
          .code(403)
          .send({ error: '需要管理员权限才能删除自动收件箱' });
      }
      const id = parseWatcherId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的收件箱 ID' });
      const deleted = await autoIngest.deleteWatcher(id);
      if (!deleted) {
        return reply.code(404).send({ error: '自动收件箱规则不存在' });
      }
      return {
        ok: true,
        watchers: autoIngest.listWatchers(),
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/ingest/watchers/:id/run',
    async (req, reply) => {
      if (!ensureGlobalAdmin(req)) {
        return reply
          .code(403)
          .send({ error: '需要管理员权限才能执行自动收件箱入库' });
      }
      const id = parseWatcherId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的收件箱 ID' });
      try {
        return await autoIngest.runWatcherNow(id, { ignoreMinAge: true });
      } catch (err) {
        if (
          err instanceof FolderOperationError ||
          err instanceof FolderPrivacyUnavailableError
        ) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        return reply.code(500).send({ error: (err as Error).message });
      }
    },
  );
}
