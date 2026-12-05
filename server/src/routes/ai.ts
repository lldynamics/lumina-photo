import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AiPermissionError, type AiManager } from '../ai/aiManager.js';
import { FolderPrivacyUnavailableError, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import type { AiTaskKey } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';

function isValidTaskTarget(raw: unknown): raw is AiTaskKey | 'all' {
  return raw === 'clip' || raw === 'face' || raw === 'ocr' || raw === 'all';
}

export function registerAiRoutes(app: FastifyInstance, ai: AiManager,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  mediaAccessStillCurrent: (req: FastifyRequest, id: number) => boolean,
  filterStillAccessibleMediaIds?: (req: FastifyRequest, ids: number[]) => Set<number>,
): void {
  const aiEventStreams = new Map<ServerResponse, number | null>();
  const activeSearches = new Set<number | null>();
  app.addHook('preClose', async () => {
    for (const stream of aiEventStreams.keys()) stream.end();
  });

  app.get('/api/ai/status', async (req) => {
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const allowed = getAllowedLibraryIds(req);
    const status = ai.getStatus(allowed);
    if (role !== 'admin' || allowed !== null) {
      return {
        ...status,
        clipModel: { ...status.clipModel, cacheDir: '' },
      };
    }
    return status;
  });

  app.patch<{
    Body: { hfMirror?: 'official' | 'mirror'; ocrScope?: 'screenshots' | 'all' };
  }>('/api/ai/settings', async (req) => {
    return ai.updateSettings(req.body ?? {});
  });

  app.post('/api/ai/models/clip/download', async (req, reply) => {
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const allowed = getAllowedLibraryIds(req);
    if (role !== 'admin' || allowed !== null) {
      return reply
        .code(403)
        .send({ error: '仅管理员可下载或管理本地 AI 模型' });
    }
    return await ai.downloadClipModel(allowed);
  });

  app.delete('/api/ai/models/clip/cache', async (req, reply) => {
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const allowed = getAllowedLibraryIds(req);
    if (role !== 'admin' || allowed !== null) {
      return reply
        .code(403)
        .send({ error: '仅管理员可清理本地 AI 模型缓存' });
    }
    try {
      return await ai.clearClipModelCache(allowed);
    } catch (err) {
      if (err instanceof AiPermissionError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post<{ Body: { task?: string; reindex?: boolean } }>(
    '/api/ai/start',
    async (req, reply) => {
      const task = req.body?.task ?? 'all';
      if (!isValidTaskTarget(task)) {
        return reply.code(400).send({ error: '无效的 AI 任务类型' });
      }
      const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
      const allowed = getAllowedLibraryIds(req);
      if (role !== 'admin' || allowed !== null) {
        return reply
          .code(403)
          .send({ error: '仅全局管理员可启动或重置全库 AI 索引任务' });
      }
      return await ai.startTask(task, {
        reindex: req.body?.reindex === true,
        allowedLibraryIds: allowed,
      });
    },
  );

  app.post<{ Body: { task?: string } }>(
    '/api/ai/stop',
    async (req, reply) => {
      const task = req.body?.task ?? 'all';
      if (!isValidTaskTarget(task)) {
        return reply.code(400).send({ error: '无效的 AI 任务类型' });
      }
      const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
      const allowed = getAllowedLibraryIds(req);
      if (role !== 'admin' || allowed !== null) {
        return reply
          .code(403)
          .send({ error: '仅全局管理员可停止全库 AI 索引任务' });
      }
      return await ai.stopTask(task, allowed);
    },
  );

  app.get('/api/ai/events', async (req, reply) => {
    const owner = getRequestAuth(req)?.currentUser?.id ?? null;
    if (aiEventStreams.size >= 32 || [...aiEventStreams.values()].filter(id => id === owner).length >= 4) {
      return reply.code(429).send({ error: 'AI 状态连接数已达上限' });
    }
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const allowed = getAllowedLibraryIds(req);
    const hideCacheDir = role !== 'admin' || allowed !== null;
    const initial = ai.getStatus(allowed);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      ...(req.raw.httpVersionMajor < 2 ? { Connection: 'keep-alive' } : {}),
      'X-Accel-Buffering': 'no',
    });
    aiEventStreams.set(res, owner);

    const sanitizeStatus = (s: ReturnType<typeof ai.getStatus>) =>
      hideCacheDir
        ? { ...s, clipModel: { ...s.clipModel, cacheDir: '' } }
        : s;

    const writeEvent = (event: string, data: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      try {
        if (!sessionStillCurrent(req)) {
          res.end('event: access-changed\ndata: {}\n\n');
        } else if (!res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
          res.destroy();
        }
      } catch {
        res.destroy();
      }
    };

    writeEvent('status', sanitizeStatus(initial));

    const unsubscribe = ai.onStatusChange((status) => {
      writeEvent('status', sanitizeStatus(allowed ? ai.getStatus(allowed) : status));
    });

    const heartbeat = setInterval(() => {
      if (!sessionStillCurrent(req)) return res.end('event: access-changed\ndata: {}\n\n');
      if (!res.destroyed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);
    heartbeat.unref();

    res.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      aiEventStreams.delete(res);
    });
  });

  app.get<{ Querystring: { q?: string; limit?: string } }>(
    '/api/ai/search',
    async (req, reply) => {
      const q = String(req.query.q ?? '').trim();
      if (q.length > 1024) return reply.code(400).send({ error: '搜索关键词太长' });
      const limit = Number(req.query.limit || 60);
      const globalAdmin = getRequestAuth(req)?.currentUser?.role === 'admin' && getAllowedLibraryIds(req) === null;
      if (q && !globalAdmin && !ai.isClipLoaded('text')) {
        return reply.code(403).send({ error: '请管理员先加载语义搜索模型' });
      }
      const owner = getRequestAuth(req)?.currentUser?.id ?? null;
      if (activeSearches.size >= 3 || activeSearches.has(owner)) {
        return reply.code(429).send({ error: 'AI 搜索正在处理，请稍后重试' });
      }
      activeSearches.add(owner);
      try {
        const result = await ai.semanticSearch(
          q,
          Number.isFinite(limit) ? limit : 60,
          getAllowedLibraryIds(req),
          globalAdmin,
        );
        if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
        const allowedSet = filterStillAccessibleMediaIds
          ? filterStillAccessibleMediaIds(req, result.items.map((item) => item.media.id))
          : null;
        return {
          ...result,
          items: allowedSet
            ? result.items.filter((item) => allowedSet.has(item.media.id))
            : result.items.filter((item) => mediaAccessStillCurrent(req, item.media.id)),
        };
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError) throw err;
        return reply.code(503).send({
          error: `本地语义搜索模型不可用: ${(err as Error).message}`,
        });
      } finally {
        activeSearches.delete(owner);
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/ai/similar-visual/:id',
    async (req, reply) => {
      const mediaId = Number(req.params.id);
      if (!Number.isInteger(mediaId) || mediaId <= 0) {
        return reply.code(400).send({ error: '无效的媒体 ID' });
      }
      const limit = Number(req.query.limit || 30);
      const owner = getRequestAuth(req)?.currentUser?.id ?? null;
      if (activeSearches.size >= 3 || activeSearches.has(owner)) {
        return reply.code(429).send({ error: 'AI 搜索正在处理，请稍后重试' });
      }
      activeSearches.add(owner);
      try {
        const res = await ai.findSimilarByMediaId(
          mediaId,
          Number.isFinite(limit) ? limit : 30,
          getAllowedLibraryIds(req),
          getUnlockedFolderKeys(req),
          getRequestAuth(req)?.currentUser?.role === 'admin' && getAllowedLibraryIds(req) === null,
        );
        if (!res || !mediaAccessStillCurrent(req, mediaId)) {
          return reply.code(404).send({ error: '照片不存在或无权访问' });
        }
        const allowedSet = filterStillAccessibleMediaIds
          ? filterStillAccessibleMediaIds(req, res.items.map((item) => item.media.id))
          : null;
        return {
          ...res,
          items: allowedSet
            ? res.items.filter((item) => allowedSet.has(item.media.id))
            : res.items.filter((item) => mediaAccessStillCurrent(req, item.media.id)),
        };
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError) throw err;
        return reply.code(503).send({
          error: `视觉相似搜索失败: ${(err as Error).message}`,
        });
      } finally {
        activeSearches.delete(owner);
      }
    },
  );

  app.get<{ Querystring: { includeHidden?: string } }>(
    '/api/people',
    async (req) => {
      const includeHidden =
        req.query.includeHidden === '1' || req.query.includeHidden === 'true';
      return {
        people: ai.getPeople(includeHidden, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
      };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string | null; coverFaceId?: number; isHidden?: boolean };
  }>('/api/people/:id', async (req, reply) => {
    const personId = Number(req.params.id);
    if (!Number.isInteger(personId) || personId <= 0) {
      return reply.code(400).send({ error: '无效的人物 ID' });
    }
    try {
      const updated = ai.updatePerson(
        personId,
        req.body ?? {},
        getAllowedLibraryIds(req),
        getUnlockedFolderKeys(req),
      );
      if (!updated) {
        return reply.code(404).send({ error: '人物不存在' });
      }
      return { person: updated };
    } catch (err) {
      if (err instanceof AiPermissionError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post<{ Body: { sourcePersonIds?: number[]; targetPersonId?: number } }>(
    '/api/people/merge',
    async (req, reply) => {
      const targetPersonId = Number(req.body?.targetPersonId);
      const sourcePersonIds = Array.isArray(req.body?.sourcePersonIds)
        ? req.body!.sourcePersonIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
        : [];
      if (!Number.isInteger(targetPersonId) || targetPersonId <= 0 || sourcePersonIds.length === 0) {
        return reply.code(400).send({ error: '请提供有效的源人物与目标人物 ID' });
      }
      const allowed = getAllowedLibraryIds(req);
      try {
        const ok = ai.mergePeople(sourcePersonIds, targetPersonId, allowed, getUnlockedFolderKeys(req));
        if (!ok) {
          return reply.code(404).send({ error: '目标人物不存在' });
        }
        return { ok: true, people: ai.getPeople(true, allowed, getUnlockedFolderKeys(req)) };
      } catch (err) {
        if (err instanceof AiPermissionError) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Body: { threshold?: number } }>(
    '/api/people/recluster',
    async (req, reply) => {
      const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
      const allowed = getAllowedLibraryIds(req);
      if (role !== 'admin' || allowed !== null) {
        return reply.code(403).send({ error: '仅管理员可执行全库人物重新聚类' });
      }
      const threshold =
        typeof req.body?.threshold === 'number' ? req.body.threshold : undefined;
      const result = ai.reclusterUnnamedFaces(threshold);
      return { ...result, people: ai.getPeople(false, allowed, getUnlockedFolderKeys(req)) };
    },
  );

  app.get<{ Params: { faceId: string } }>(
    '/api/faces/:faceId/thumb',
    async (req, reply) => {
      const faceId = Number(req.params.faceId);
      if (!Number.isInteger(faceId) || faceId <= 0) {
        return reply.code(400).send({ error: '无效的人脸 ID' });
      }
      try {
        const mediaId = ai.getFaceMediaId(faceId);
        const thumbPath = await ai.ensureFaceThumb(
          faceId,
          getAllowedLibraryIds(req),
          getUnlockedFolderKeys(req),
        );
        if (!thumbPath || !fs.existsSync(thumbPath)) {
          return reply.code(404).send({ error: '未找到人脸缩略图' });
        }
        const buf = await fs.promises.readFile(thumbPath);
        if (mediaId === null || ai.getFaceMediaId(faceId) !== mediaId || !mediaAccessStillCurrent(req, mediaId)) {
          return reply.code(404).send({ error: '未找到人脸缩略图' });
        }
        return reply
          .code(200)
          .header('Content-Type', 'image/webp')
          .header('Cache-Control', 'private, no-cache')
          .send(buf);
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError) throw err;
        req.log.error({ err, faceId }, 'Face thumbnail generation failed');
        return reply.code(500).send({ error: '无法生成人脸缩略图' });
      }
    },
  );

  app.post<{
    Params: { faceId: string };
    Body: { personId?: number | null; newPersonName?: string };
  }>('/api/faces/:faceId/reassign', async (req, reply) => {
    const faceId = Number(req.params.faceId);
    if (!Number.isInteger(faceId) || faceId <= 0) {
      return reply.code(400).send({ error: '无效的人脸 ID' });
    }
    const allowed = getAllowedLibraryIds(req);
    try {
      const res = ai.reassignFace(
        faceId,
        req.body?.personId ?? null,
        req.body?.newPersonName,
        allowed,
        getUnlockedFolderKeys(req),
      );
      if (!res) {
        return reply.code(404).send({ error: '未找到人脸记录' });
      }
      return { ok: true, ...res, people: ai.getPeople(false, allowed, getUnlockedFolderKeys(req)) };
    } catch (err) {
      if (err instanceof AiPermissionError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      if (err instanceof FolderPrivacyUnavailableError) throw err;
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
}
