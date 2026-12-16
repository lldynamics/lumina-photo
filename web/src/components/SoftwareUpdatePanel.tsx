import React, { useEffect, useRef, useState } from 'react';
import { ArrowDownCircle, DatabaseBackup, ExternalLink, RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import type { SoftwareUpdateStatus } from '../lib/types';

const releasesUrl = 'https://github.com/lldynamics/lumina-photo/releases';
const guides = {
  macos: {
    name: 'macOS 下载版', download: '下载 Mac 安装包',
    steps: '核对系统要求和下载文件校验值。从菜单栏退出相册，打开磁盘镜像或解压安装包，将新版 App 复制到原位置，再重新打开。',
  },
  container: {
    name: 'Docker / NAS', download: '下载 NAS 更新包',
    steps: '保留照片、数据卷和容器配置。使用新版源码重新构建镜像并重建容器。如果使用 NAS 更新包，请确认运行依赖匹配，校验 SHA256SUMS.txt 后同时切换前后端目录并重启。',
  },
  source: {
    name: '源码版', download: '下载稳定版源码',
    steps: '先保存本地修改，确认目标版本包含所需改动。在新目录解压源码，运行 npm run install:all。停止旧服务后，沿用原数据目录和启动配置运行 npm start。',
  },
};
const summaries = {
  available: '发现新版本',
  current: '版本号与最新稳定版一致',
  ahead: '当前版本号高于最新稳定版',
  unknown: '无法比较当前版本号',
  laterCommit: '当前代码提交晚于此稳定版',
};

export function UpdateResult({ status, onBackup }: { status: SoftwareUpdateStatus; onBackup: () => void }) {
  const { release, installation } = status;
  if (!release) return null;
  const guide = guides[installation];
  const available = release.comparison === 'available';
  return (
    <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
      <div>
        <h3 role="status" className="text-sm font-semibold">{summaries[release.comparison]}</h3>
        <div className="mt-1 text-zinc-500 dark:text-zinc-400">
          最新稳定版 v{release.version} · 发布于 {new Date(release.publishedAt).toLocaleDateString('zh-CN')}
        </div>
      </div>
      {release.comparison === 'laterCommit' && (
        <p className="text-amber-700 dark:text-amber-300">此版本号较高，但发布更早，可能缺少本地功能。请保留当前版本，先核对代码差异。</p>
      )}
      {available && installation !== 'macos' && (
        <p>这里只比较发布版本号。源码和自建镜像可能含有尚未发布的改动，请先核对差异。</p>
      )}
      {release.notes && (
        <details open={available && release.notes.length < 500}>
          <summary className="font-medium cursor-pointer">更新说明</summary>
          <div className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere] text-zinc-600 dark:text-zinc-300">{release.notes}</div>
        </details>
      )}
      {available && (
        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/60 p-3 space-y-2">
          <h4 className="font-semibold">{guide.name}升级步骤</h4>
          <p>请在运行相册的主机上操作。等上传、扫描和编辑完成，先备份原片和相册数据。</p>
          <button type="button" onClick={onBackup} className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline">
            <DatabaseBackup className="w-4 h-4" />前往备份与合并
          </button>
          <p>{guide.steps}</p>
          {release.download ? (
            <>
              <a href={release.download.url} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-medium text-blue-600 dark:text-blue-400 hover:underline">
                <ArrowDownCircle className="w-4 h-4" />{guide.download}
              </a>
              <div className="break-all font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                {release.download.name}
                {release.download.sha256 && <div>SHA-256 {release.download.sha256}</div>}
              </div>
            </>
          ) : <p>本次发布没有匹配的安装包，请在发布页查看可用文件。</p>}
        </div>
      )}
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">上次检查于 {new Date(release.checkedAt).toLocaleString('zh-CN')}</p>
    </section>
  );
}

export const SoftwareUpdatePanel: React.FC<{ onBackup: () => void }> = ({ onBackup }) => {
  const [status, setStatus] = useState<SoftwareUpdateStatus | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  async function load(check: boolean) {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const data = await (check ? api.checkSoftwareUpdates : api.getSoftwareUpdates)(controller.signal);
      if (!controller.signal.aborted) setStatus(data);
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message || '读取版本信息失败，请重试。');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    void load(false);
    return () => request.current?.abort();
  }, []);

  const release = !busy && !error && status?.release;
  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs leading-relaxed text-zinc-800 dark:text-zinc-100">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">当前运行版本</div>
          <div className="text-xl font-semibold tabular-nums">
            {status ? (status.version === 'unknown' ? '版本未知' : `v${status.version}`) : busy ? '正在读取…' : '读取失败'}
          </div>
          {status && (
            <div className="text-zinc-500 dark:text-zinc-400">
              {guides[status.installation].name} · {status.platform}/{status.arch}
              {status.commit && ` · ${status.commit.slice(0, 7)}`}
              {status.committedAt && ` · ${new Date(status.committedAt).toLocaleDateString('zh-CN')} 提交`}
            </div>
          )}
        </div>
        <button type="button" disabled={busy} onClick={() => void load(Boolean(status))}
          className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 font-medium disabled:opacity-60">
          <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
          {busy ? (status ? '正在检查…' : '正在读取…') : error ? '重试' : '检查更新'}
        </button>
      </div>
      <p className="text-zinc-500 dark:text-zinc-400">
        检查时，相册服务会访问 GitHub 获取稳定版信息，不发送照片或图库资料。不会自动安装或重启服务。
      </p>
      {error && <p role="alert" className="rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 p-3">{error}</p>}
      {status && release && <UpdateResult status={status} onBackup={onBackup} />}
      <a href={release ? release.url : releasesUrl} target="_blank" rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline">
        在 GitHub 查看{release ? ` v${release.version} ` : ''}发布页<ExternalLink className="w-3.5 h-3.5" />
      </a>
    </div>
  );
};
