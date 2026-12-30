import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';
import { galleryReadUrl } from '../lib/gallerySession';
import { serverEnvExample } from '../lib/serverEnv';
import type { SystemDiagnostics } from '../lib/types';
import { ConfigSnippet } from './shared/ConfigSnippet';

export const DiagnosticsPanel: React.FC<{
  userId?: number | null;
  onNotify: (msg: string) => void;
}> = ({ userId, onNotify }) => {
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const diagnosticsRequest = useRef<AbortController | null>(null);

  const loadDiagnostics = useCallback(async (refresh = false) => {
    diagnosticsRequest.current?.abort();
    const request = new AbortController();
    diagnosticsRequest.current = request;
    setDiagLoading(true);
    setDiagError(null);
    try {
      const result = await api.getSystemDiagnostics(refresh, request.signal);
      if (!request.signal.aborted) setDiagnostics(result);
    } catch (err) {
      if (!request.signal.aborted) setDiagError((err as Error).message || '读取诊断信息失败');
    } finally {
      if (!request.signal.aborted) setDiagLoading(false);
    }
  }, []);

  useEffect(() => {
    setDiagnostics(null);
    void loadDiagnostics(false);
    return () => { diagnosticsRequest.current?.abort(); };
  }, [userId, loadDiagnostics]);

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">服务端运行状态与媒体解码环境</div>
          <p className="text-[11px] text-zinc-500 mt-0.5">用于排查 NAS 容器部署、硬件视频转码与 HEIC/RAW 外部解码工具</p>
        </div>
        <button
          type="button"
          disabled={diagLoading || clearingCache}
          onClick={() => void loadDiagnostics(true)}
          className="px-3 py-1.5 rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] hover:bg-[var(--lumina-surface-muted)] font-medium inline-flex items-center gap-1.5 disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${diagLoading ? 'motion-safe:animate-spin' : ''}`} />重新检测
        </button>
      </div>

      {diagError && (
        <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 px-3.5 py-2.5 text-rose-600 dark:text-rose-300">
          {diagError}
        </div>
      )}

      {diagnostics ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
            {[
              { label: '程序版本', value: `v${diagnostics.version}${diagnostics.commit ? ` (${diagnostics.commit.slice(0, 7)})` : ''}` },
              { label: '运行环境', value: `${diagnostics.platform}/${diagnostics.arch}${diagnostics.inContainer ? ' · 容器' : ''}` },
              { label: 'Node.js', value: diagnostics.nodeVersion },
              { label: '常驻内存 (RSS)', value: `${diagnostics.memoryRssMb} MiB` },
              { label: '扫描并发 / 周期补扫', value: `${diagnostics.scanConcurrency} 线程 · ${diagnostics.scanIntervalMin > 0 ? `每 ${diagnostics.scanIntervalMin} 分钟` : '仅实时监听'}` },
              { label: 'AI 限速 / 静默时段', value: `${diagnostics.aiThrottleMs > 0 ? `${diagnostics.aiThrottleMs} ms/张` : '全速'} · ${diagnostics.aiQuietHours ?? '全天可自动索引'}` },
              { label: '定时元数据备份', value: diagnostics.autoBackupIntervalHours > 0 ? `每 ${diagnostics.autoBackupIntervalHours} 小时（留 ${diagnostics.autoBackupKeep} 份）` : '未开启自动备份' },
              { label: '回收站模式', value: diagnostics.trashMode === 'custom-dir' ? '自定义回收目录' : '系统废纸篓' },
            ].map((item) => (
              <div key={item.label} className="rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)]/70 p-3">
                <div className="text-[10px] text-zinc-500 dark:text-zinc-400">{item.label}</div>
                <div className="font-mono font-medium text-zinc-900 dark:text-zinc-100 mt-1 break-all">{item.value}</div>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-2.5">
            <div className="font-semibold text-zinc-900 dark:text-zinc-100">媒体解码与硬件加速工具自检</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {[
                { label: 'FFmpeg（视频转码与封面）', ok: diagnostics.mediaTools.ffmpeg, detail: diagnostics.mediaTools.ffmpeg ? '可用' : '缺失' },
                { label: 'FFprobe（视频元数据探测）', ok: diagnostics.mediaTools.ffprobe, detail: diagnostics.mediaTools.ffprobe ? '可用' : '已使用 ExifTool，部分视频信息可能缺失' },
                {
                  label: '硬件视频编码加速',
                  ok: Boolean(diagnostics.mediaTools.hwEncoder),
                  detail: diagnostics.mediaTools.hwEncoder
                    ? `已启用 (${diagnostics.mediaTools.hwEncoder})`
                    : diagnostics.platform === 'linux' && !diagnostics.mediaTools.vaapiDeviceAvailable
                      ? 'CPU 软编（未检测到渲染设备）'
                      : 'CPU 软编 (libx264)',
                },
                ...(diagnostics.platform === 'darwin'
                  ? [{ label: 'macOS sips（HEIC / RAW 原生解码）', ok: diagnostics.mediaTools.sips, detail: diagnostics.mediaTools.sips ? '可用' : '不可用' }]
                  : [
                      { label: 'heif-convert（HEIC 全尺寸解码）', ok: diagnostics.mediaTools.heifConvert, detail: diagnostics.mediaTools.heifConvert ? '可用' : '缺失（退回 Sharp/FFmpeg）' },
                      { label: 'dcraw_emu（LibRaw RAW 解码）', ok: diagnostics.mediaTools.dcrawEmu, detail: diagnostics.mediaTools.dcrawEmu ? '可用' : '缺失（仅支持内嵌预览）' },
                    ]),
              ].map((row) => (
                <div key={row.label} className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[var(--lumina-surface-muted)]/70 border border-[var(--lumina-border)]">
                  <span className="text-zinc-700 dark:text-zinc-200">{row.label}</span>
                  <span className={`inline-flex items-center gap-1 font-medium shrink-0 ${row.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                    {row.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
                    {row.detail}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-zinc-900 dark:text-zinc-100">可重建预览缓存管理</div>
                <div className="text-[11px] text-zinc-500 mt-0.5">
                  清理高清大图预览与视频悬停预览不会影响任何原片、相册数据或时间线小缩略图，浏览时会自动按需重建
                </div>
              </div>
              <button
                type="button"
                disabled={diagLoading || clearingCache || (diagnostics.cacheBytes.thumbsLg + diagnostics.cacheBytes.videoPreviews === 0)}
                onClick={async () => {
                  setClearingCache(true);
                  setDiagError(null);
                  const previous = diagnosticsRequest.current;
                  try {
                    const res = await api.clearSystemCache(['thumbsLg', 'videoPreviews']);
                    if (!previous || previous.signal.aborted) return;
                    onNotify(res.removedFiles > 0 ? `已清理 ${res.removedFiles} 个缓存文件，释放 ${formatBytes(res.freedBytes)}` : '当前没有可清理的预览缓存');
                    await loadDiagnostics(false);
                  } catch (err) {
                    if (previous && !previous.signal.aborted) setDiagError((err as Error).message || '清理缓存失败');
                  } finally {
                    setClearingCache(false);
                  }
                }}
                className="px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-500/40 bg-rose-50/70 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-500/20 font-medium inline-flex items-center gap-1.5 disabled:opacity-45 shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />{clearingCache ? '正在清理...' : '清理高清预览与视频缓存'}
              </button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {[
                { label: '时间线小图（保留）', val: formatBytes(diagnostics.cacheBytes.thumbsSm) },
                { label: '高清预览缓存', val: formatBytes(diagnostics.cacheBytes.thumbsLg) },
                { label: '视频悬停预览', val: formatBytes(diagnostics.cacheBytes.videoPreviews) },
              ].map((c) => (
                <div key={c.label} className="rounded-lg bg-[var(--lumina-surface-muted)]/70 border border-[var(--lumina-border)] px-3 py-2">
                  <div className="text-[10px] text-zinc-500 dark:text-zinc-400">{c.label}</div>
                  <div className="font-mono font-medium text-zinc-900 dark:text-zinc-100 mt-0.5 tabular-nums">{c.val}</div>
                </div>
              ))}
            </div>
          </div>

          {(() => {
            const hints: string[] = [];
            if (diagnostics.inContainer && diagnostics.trashMode === 'os-trash') {
              hints.push('建议把回收站设在与图库同卷的独立目录，避免删除时跨盘复制或占用容器空间。');
            }
            if (diagnostics.platform === 'linux' && !diagnostics.mediaTools.hwEncoder && !diagnostics.mediaTools.vaapiDeviceAvailable) {
              hints.push('当前由 CPU 转码。如果主机有支持硬件加速的显卡，请检查相册能否访问它。');
            }
            if (diagnostics.inContainer && diagnostics.scanIntervalMin === 0) {
              hints.push('使用网络盘时，建议每小时补扫一次，避免遗漏新增的照片。');
            }
            if (diagnostics.inContainer && diagnostics.autoBackupIntervalHours === 0) {
              hints.push('建议每天自动备份一次整理元数据。照片和视频原件需要另外备份。');
            }
            if (hints.length === 0) return null;
            return (
              <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/25 p-3.5 space-y-1.5 text-amber-900 dark:text-amber-200">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />NAS / 服务端部署优化建议
                </div>
                <ul className="list-disc pl-4 space-y-1 text-[11px] leading-relaxed">
                  {hints.map((h) => <li key={h}>{h}</li>)}
                </ul>
              </div>
            );
          })()}

          <details className="rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-3.5 space-y-2.5 leading-relaxed break-words">
            <summary className="cursor-pointer font-medium">高级配置 · 主相册服务</summary>
            <p>示例沿用已开启的周期，未开启时建议每小时补扫、每天备份元数据。按需合并到主相册的 .env 文件，复制不会更改运行中的服务。</p>
            <ConfigSnippet value={serverEnvExample(diagnostics)} label="复制主相册 .env 片段" onNotify={onNotify} />
            <p>回收站示例默认注释。请先确认同卷的独立目录可写，再替换路径并去掉行首的 #。</p>
            {diagnostics.trashDir && <p className="break-all">当前回收站目录 <code>{diagnostics.trashDir}</code></p>}
            <p>请让启动程序加载文件并重启服务。使用 Docker Compose 时，检查 <code>env_file</code> 或 <code>environment</code> 是否传入配置，显式设置的值会覆盖文件配置。</p>
            {diagnostics.platform === 'linux' && !diagnostics.mediaTools.vaapiDeviceAvailable && (
              <p>使用 Intel 或 AMD 核显时，请检查 <code>/dev/dri</code> 是否可访问。容器部署还需在 <code>docker-compose.yml</code> 中映射设备。</p>
            )}
            <div className="pt-1">
              <a
                href={galleryReadUrl('/api/system/openapi.json')}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-[var(--lumina-accent-text)] hover:underline font-medium"
              >
                导出 OpenAPI 3.1 契约 (JSON)
              </a>
            </div>
          </details>
        </>
      ) : (
        <div className="py-10 text-center text-zinc-400">正在检测服务端运行环境...</div>
      )}
    </div>
  );
};
