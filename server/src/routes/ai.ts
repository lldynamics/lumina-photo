import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AiPermissionError, type AiManager } from '../ai/aiManager.js';
import { FolderPrivacyUnavailableError, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { isSpaceError } from '../services/diskSpace.js';
import type { AiTaskKey, SemanticSearchFolder } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth, isGlobalAdmin, requireGlobalAdmin } from './auth.js';
import { isTruthyQueryFlag, openSseStream, parsePositiveIdArray, requirePositiveId } from './routeUtils.js';

type VectorQuery = { limit?: string; libraryId?: string; folderPath?: string; includeSubfolders?: string };

function parseSearchFolder({ libraryId, folderPath, includeSubfolders }: VectorQuery): SemanticSearchFolder | undefined | null {
  if (libraryId === undefined && folderPath === undefined && includeSubfolders === undefined) return undefined;
  if (typeof libraryId !== 'string' || !Number.isSafeInteger(Number(libraryId)) || Number(libraryId) <= 0 ||
      typeof folderPath !== 'string' || (includeSubfolders !== '0' && includeSubfolders !== '1')) return null;
  return { libraryId: Number(libraryId), folderPath, includeSubfolders: includeSubfolders === '1' };
}

const isValidTaskTarget = (raw: unknown): raw is AiTaskKey | 'all' =>
  raw === 'clip' || raw === 'face' || raw === 'ocr' || raw === 'all';

export function registerAiRoutes(
  app: FastifyInstance,
  ai: AiManager,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  mediaAccessStillCurrent: (req: FastifyRequest, id: number) => boolean,
  filterStillAccessibleMediaIds?: (req: FastifyRequest, ids: number[]) => Set<number>,
  readCurrentUnlocks = getUnlockedFolderKeys,
): void {
  const aiEventStreams = new Map<ServerResponse, number | null>();
  const activeSearches = new Set<number | null>();
  app.addHook('preClose', async () => {
    for (const stream of aiEventStreams.keys()) stream.end();
  });

  const redactStatus = (req: FastifyRequest, status: ReturnType<typeof ai.getStatus>) =>
    isGlobalAdmin(req)
      ? status
      : {
          ...status,
          clipModel: {
            ...status.clipModel,
            cacheDir: '', receivedBytes: undefined, bytesPerSecond: undefined,
            lastError: status.clipModel.lastError ? '模型加载失败，请查看服务器日志' : null,
          },
        };

  async function runVectorSearch<T extends { items: Array<{ media: { id: number } }> }>(
    req: FastifyRequest,
    reply: FastifyReply,
    errPrefix: string,
    fn: () => Promise<T | null>,
  ) {
    const owner = getRequestAuth(req)?.currentUser?.id ?? null;
    if (activeSearches.size >= 3 || activeSearches.has(owner)) {
      return reply.code(429).send({ error: 'AI 搜索正在处理，请稍后重试' });
    }
    activeSearches.add(owner);
    try {
      const res = await fn();
      if (!res) return;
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
      if (err instanceof FolderPrivacyUnavailableError || isSpaceError(err)) throw err;
      const msg = isGlobalAdmin(req) ? `${errPrefix}: ${(err as Error).message}` : `${errPrefix}，请查看服务器日志`;
      return reply.code(503).send({ error: msg });
    } finally {
      activeSearches.delete(owner);
    }
  }

  app.get('/api/ai/status', { config: { minRole: 'viewer' } }, async (req) => redactStatus(req, ai.getStatus(getAllowedLibraryIds(req))));

  app.patch<{ Body: { hfMirror?: 'official' | 'mirror'; ocrScope?: 'screenshots' | 'all' } }>(
    '/api/ai/settings',
    { config: { minRole: 'admin' } }, async (req, reply) => {
      if (!requireGlobalAdmin(req, reply, '仅管理员可修改 AI 设置')) return;
      return ai.updateSettings(req.body ?? {});
    },
  );

  app.post('/api/ai/models/clip/download', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可下载或管理本地 AI 模型')) return;
    return await ai.downloadClipModel(null);
  });

  app.post('/api/ai/models/clip/download/cancel', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可取消模型下载')) return;
    return ai.cancelClipDownload();
  });

  app.delete('/api/ai/models/clip/cache', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可清理本地 AI 模型缓存')) return;
    return await ai.clearClipModelCache(null);
  });

  app.post<{ Body: { task?: string; reindex?: boolean } }>('/api/ai/start', { config: { minRole: 'admin' } }, async (req, reply) => {
    const task = req.body?.task ?? 'all';
    if (!isValidTaskTarget(task)) return reply.code(400).send({ error: '无效的 AI 任务类型' });
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可启动或重置全库 AI 索引任务')) return;
    return await ai.startTask(task, { reindex: req.body?.reindex === true, allowedLibraryIds: null });
  });

  app.post<{ Body: { task?: string } }>('/api/ai/stop', { config: { minRole: 'admin' } }, async (req, reply) => {
    const task = req.body?.task ?? 'all';
    if (!isValidTaskTarget(task)) return reply.code(400).send({ error: '无效的 AI 任务类型' });
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可停止全库 AI 索引任务')) return;
    return await ai.stopTask(task, null);
  });

  app.get('/api/ai/events', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const allowed = getAllowedLibraryIds(req);
    const initial = ai.getStatus(allowed);
    let unsubscribe = () => {};
    const sse = openSseStream(req, reply, {
      streams: aiEventStreams,
      owner: getRequestAuth(req)?.currentUser?.id ?? null,
      limitError: 'AI 状态连接数已达上限',
      sessionStillCurrent,
      heartbeatMs: 15_000,
      heartbeatPayload: ': keepalive\n\n',
      extraHeaders: { 'X-Accel-Buffering': 'no' },
      onClose: () => unsubscribe(),
    });
    if (!sse) return;

    sse.sendEvent('status', redactStatus(req, initial));
    unsubscribe = ai.onStatusChange((status) => {
      const anyRunning = status.tasks.clip.running || status.tasks.face.running || status.tasks.ocr.running;
      sse.sendEvent('status', redactStatus(req, allowed ? ai.getStatus(allowed, { allowStaleMs: anyRunning ? 4000 : 0 }) : status));
    });
  });

  app.get<{ Querystring: VectorQuery & { q?: string } }>('/api/ai/search', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    const folder = parseSearchFolder(req.query);
    if (folder === null) return reply.code(400).send({ error: '请提供有效的相册目录范围' });
    if (q.length > 1024) return reply.code(400).send({ error: '搜索关键词太长' });
    const limit = Number(req.query.limit || 60);
    const globalAdmin = isGlobalAdmin(req);
    if (q && !globalAdmin && !ai.canLoadClipLocally('text')) {
      return reply.code(403).send({ error: '请管理员先加载语义搜索模型' });
    }
    return await runVectorSearch(req, reply, '本地语义搜索模型不可用', async () => {
      const result = await ai.semanticSearch(q, Number.isFinite(limit) ? limit : 60, getAllowedLibraryIds(req), globalAdmin, folder);
      if (!sessionStillCurrent(req)) {
        reply.code(403).send({ error: '访问权限已变化' });
        return null;
      }
      return result;
    });
  });

  app.get<{ Params: { id: string }; Querystring: VectorQuery }>('/api/ai/similar-visual/:id', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const mediaId = requirePositiveId(req.params.id, reply, '无效的媒体 ID');
    if (!mediaId) return;
    const folder = parseSearchFolder(req.query);
    if (folder === null) return reply.code(400).send({ error: '请提供有效的相册目录范围' });
    const limit = Number(req.query.limit || 30);
    return await runVectorSearch(req, reply, '视觉相似搜索失败', async () => {
      const res = await ai.findSimilarByMediaId(
        mediaId, Number.isFinite(limit) ? limit : 30, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), isGlobalAdmin(req), folder,
      );
      if (!res || !mediaAccessStillCurrent(req, mediaId)) {
        reply.code(404).send({ error: '照片不存在或无权访问' });
        return null;
      }
      return res;
    });
  });

  app.get<{ Querystring: { includeHidden?: string } }>('/api/people', { config: { minRole: 'viewer' } }, async (req) => ({
    people: ai.getPeople(isTruthyQueryFlag(req.query.includeHidden), getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.patch<{ Params: { id: string }; Body: { name?: string | null; coverFaceId?: number; isHidden?: boolean } }>(
    '/api/people/:id',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const personId = requirePositiveId(req.params.id, reply, '无效的人物 ID');
      if (!personId) return;
      const updated = ai.updatePerson(personId, req.body ?? {}, getAllowedLibraryIds(req), getUnlockedFolderKeys(req));
      return updated ? { person: updated } : reply.code(404).send({ error: '人物不存在' });
    },
  );

  app.get<{Params:{id:string};Querystring:{after?:string}}>('/api/people/:id/faces', { config: { minRole: 'viewer' } }, async (req,reply) => {
    const person = requirePositiveId(req.params.id,reply,'无效的人物 ID');
    if (!person) return;
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return reply.code(400).send({error:'无效的起始位置'});
    return ai.listPersonFaces(person,after,getAllowedLibraryIds(req),getUnlockedFolderKeys(req));
  });

  app.post<{Params:{id:string};Body:{faceIds?:number[];targetPersonId?:number;newPersonName?:string}}>(
    '/api/people/:id/move', { config: { minRole: 'member' } }, async (req,reply) => {
      const person = requirePositiveId(req.params.id,reply,'无效的人物 ID');
      if (!person) return;
      const {faceIds,targetPersonId,newPersonName} = req.body ?? {};
      const name = typeof newPersonName === 'string' ? newPersonName.trim() : '';
      if (!Array.isArray(faceIds) || !faceIds.length || faceIds.length>500 ||
          faceIds.some(id=>!Number.isSafeInteger(id) || id<1) || new Set(faceIds).size!==faceIds.length ||
          (targetPersonId === undefined ? !name || name.length>80 :
            !Number.isSafeInteger(targetPersonId) || targetPersonId<1 || targetPersonId===person || !!name))
        return reply.code(400).send({error:'请选择 1 至 500 张人脸和对应的人物'});
      return ai.movePersonFaces(person,faceIds,targetPersonId ?? null,name,getAllowedLibraryIds(req),getUnlockedFolderKeys(req));
    },
  );

  app.post<{ Body: { sourcePersonIds?: number[]; targetPersonId?: number } }>('/api/people/merge', { config: { minRole: 'member' } }, async (req, reply) => {
    const targetPersonId = requirePositiveId(req.body?.targetPersonId, reply, '请提供有效的源人物与目标人物 ID');
    if (!targetPersonId) return;
    const sourcePersonIds = parsePositiveIdArray(req.body?.sourcePersonIds);
    if (sourcePersonIds.length === 0) return reply.code(400).send({ error: '请提供有效的源人物与目标人物 ID' });
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    if (!ai.mergePeople(sourcePersonIds, targetPersonId, allowed, unlocked)) return reply.code(404).send({ error: '目标人物不存在' });
    return { ok: true, people: ai.getPeople(true, allowed, unlocked) };
  });

  app.post<{ Body: { threshold?: number } }>('/api/people/recluster', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可执行全库人物重新聚类')) return;
    const threshold = typeof req.body?.threshold === 'number' ? req.body.threshold : undefined;
    const result = await ai.reclusterUnnamedFaces(threshold);
    if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
    return { ...result, people: ai.getPeople(false, null, readCurrentUnlocks(req)) };
  });

  app.get<{ Params: { faceId: string } }>('/api/faces/:faceId/thumb', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const faceId = requirePositiveId(req.params.faceId, reply, '无效的人脸 ID');
    if (!faceId) return;
    try {
      const mediaId = ai.getFaceMediaId(faceId);
      const thumbPath = await ai.ensureFaceThumb(faceId, getAllowedLibraryIds(req), getUnlockedFolderKeys(req));
      if (!thumbPath || !fs.existsSync(thumbPath)) return reply.code(404).send({ error: '未找到人脸缩略图' });
      const buf = await fs.promises.readFile(thumbPath);
      if (mediaId === null || ai.getFaceMediaId(faceId) !== mediaId || !mediaAccessStillCurrent(req, mediaId)) {
        return reply.code(404).send({ error: '未找到人脸缩略图' });
      }
      return reply.code(200).header('Content-Type', 'image/webp').header('Cache-Control', 'private, no-store').send(buf);
    } catch (err) {
      if (err instanceof AiPermissionError || err instanceof FolderPrivacyUnavailableError || isSpaceError(err)) throw err;
      req.log.error({ err, faceId }, 'Face thumbnail generation failed');
      return reply.code(500).send({ error: '无法生成人脸缩略图' });
    }
  });

  app.post<{ Params: { faceId: string }; Body: { personId?: number | null; newPersonName?: string } }>(
    '/api/faces/:faceId/reassign',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const faceId = requirePositiveId(req.params.faceId, reply, '无效的人脸 ID');
      if (!faceId) return;
      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      try {
        const res = ai.reassignFace(faceId, req.body?.personId ?? null, req.body?.newPersonName, allowed, unlocked);
        if (!res) return reply.code(404).send({ error: '未找到人脸记录' });
        return { ok: true, ...res, people: ai.getPeople(false, allowed, unlocked) };
      } catch (err) {
        if (err instanceof AiPermissionError || err instanceof FolderPrivacyUnavailableError) throw err;
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
}
