import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Database, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatFullDateTime } from '../lib/format';
import { getSessionProofVersion, sessionProof, subscribeSessionProofVersion } from '../lib/gallerySession';
import type { DatabaseSnapshotResponse, DbSnapshotItem } from '../lib/types';
import { BackupHealthPanel } from './BackupHealthPanel';
import { BTN_DANGER, BTN_SECONDARY, EmptyState, Notice } from './shared/ui';

const status = { verified: '已校验', unchecked: '待核验', missing: '文件缺失', invalid: '校验异常' };
type Review = { item: DbSnapshotItem; session: string | null; version: number };
const smallButton = BTN_SECONDARY + ' min-h-9 px-2.5 py-1.5';

function SnapshotReview({ item, last, cancel, confirm }: {
  item: DbSnapshotItem; last: boolean; cancel: () => void; confirm: () => void;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 3000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <Notice tone="warn" role="alert">
      <p className="break-all">将永久删除「{item.name}」 · {item.createdAt ? formatFullDateTime(item.createdAt) : '创建时间未知'} · {formatBytes(item.sizeBytes)}</p>
      <p className="break-all font-mono">SHA-256 {item.sha256}</p>
      {last && <strong>这是最后一份已校验的完整快照。请先确认另有可用副本。</strong>}
      {item.name.includes('-pre-upgrade-') && <p>这是升级前的回退副本。</p>}
      <p>删除后无法撤销。</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={smallButton} onClick={cancel}>取消删除</button>
        <button type="button" className={BTN_DANGER} disabled={!ready} onClick={confirm}>
          {ready ? '确认永久删除' : '请核对快照，3 秒后可确认'}
        </button>
      </div>
    </Notice>
  );
}

export const DatabaseSnapshotsSection: React.FC<{
  disabled?: boolean; onBusyChange?: (busy: boolean) => void;
}> = ({ disabled, onBusyChange }) => {
  const [data, setData] = useState<DatabaseSnapshotResponse | null>(null);
  const [operation, setOperation] = useState<string | null>('刷新');
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const active = useRef(false);
  const version = useSyncExternalStore(subscribeSessionProofVersion, getSessionProofVersion, getSessionProofVersion);
  const items = data?.items ?? [];
  const checking = data?.health?.running;
  const busy = Boolean(disabled || operation || checking);
  const changingSnapshot = Boolean(operation && operation !== '刷新');
  React.useLayoutEffect(() => {
    if (!changingSnapshot) return;
    onBusyChange?.(true);
    return () => onBusyChange?.(false);
  }, [changingSnapshot, onBusyChange]);

  const run = useCallback(async (label: string, action?: () => Promise<string>, signal?: AbortSignal) => {
    if (active.current) return;
    active.current = true;
    const current = () => !signal?.aborted && getSessionProofVersion() === version;
    setReview(null);
    setOperation(label);
    setError(null);
    setNotice(null);
    try {
      if (action) {
        try {
          const message = await action();
          if (current()) setNotice(message);
        } catch (err) {
          if (current()) setError((err as Error).message || '快照操作失败');
        }
      }
      if (!current()) return;
      const result = await api.getDatabaseSnapshots(signal);
      if (current()) setData(result);
    } catch (err) {
      if (current()) {
        setData(null);
        setError((err as Error).message || '加载数据库快照失败');
      }
    } finally {
      if (current()) {
        active.current = false;
        setOperation(null);
      }
    }
  }, [version]);

  useEffect(() => {
    const controller = new AbortController();
    active.current = false;
    setData(null);
    void run('刷新', undefined, controller.signal);
    return () => controller.abort();
  }, [run]);
  useEffect(() => {
    if (disabled) setReview(null);
  }, [disabled]);
  useEffect(() => {
    if (!checking || operation) return;
    const timer = setTimeout(() => void run('刷新'), 5000);
    return () => clearTimeout(timer);
  }, [checking, operation, run]);

  const remove = (request: Review) => {
    const { item } = request;
    const revision = item.revision;
    if (busy || !revision || request !== review || !items.includes(item) ||
        request.version !== getSessionProofVersion() || request.session !== sessionProof()) {
      setReview(null);
      return;
    }
    void run('删除', async () => {
      await api.deleteDatabaseSnapshot(item.name, revision);
      return '已删除快照 ' + item.name;
    });
  };

  return (
    <div className="space-y-3 text-xs break-words">
      <h2 className="flex items-center gap-1.5 text-sm font-semibold">
        <Database className="size-4 text-indigo-500" />备份健康
      </h2>
      {data?.health && <BackupHealthPanel {...data} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">完整数据库快照 ({items.length})</h3>
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className={smallButton} disabled={!!operation || disabled} onClick={() => void run('刷新')}>
            <RefreshCw className={'size-3.5 ' + (operation === '刷新' ? 'animate-spin' : '')} />刷新
          </button>
          <button type="button" className={smallButton} disabled={busy || !items.length} onClick={() => void run('核验', async () => {
            const checked = await api.verifyDatabaseSnapshots();
            return '已核验，可用快照 ' + checked.items.filter(i => i.verified).length + ' / ' + checked.items.length;
          })}>核验全部</button>
          <button type="button" className="tool-primary" disabled={busy} onClick={() => void run('创建', async () => {
            const created = await api.createDatabaseSnapshot('manual');
            return '已创建并校验完整快照 ' + created.name;
          })}>创建完整快照</button>
        </div>
      </div>
      <p className="text-zinc-600 dark:text-zinc-300">包含账号、会话、分享与家庭协作，保存在备份目录 <code>db-snapshots/</code>。请妥善保管。核验会检查完整性、外键、记录数与 SHA-256。</p>
      <Notice tone="error">{error}</Notice>
      <Notice tone="success" role="status">{notice}</Notice>
      {(operation || checking) && <p role="status">{operation ? '正在' + operation + '…' : '正在后台处理快照…'}</p>}
      {data && !items.length && <EmptyState compact title="暂无完整数据库快照" />}
      {items.map(item => (
        <div key={item.name} className="rounded-xl border border-zinc-200 dark:border-zinc-800 px-3 py-2 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 basis-52 space-y-1">
              <p className="font-mono break-all">{item.name}</p>
              <p className="flex flex-wrap gap-x-2 text-zinc-600 dark:text-zinc-300">
                <strong className={item.verified ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>
                  {status[item.status] ?? '待核验'}
                </strong>
                {item.createdAt && <span>{item.automatic ? '自动' : '手动'} · {formatFullDateTime(item.createdAt)}</span>}
                {item.legacyCLI && <span>旧版命令行快照 · 创建时间未知</span>}
                {!!item.sizeBytes && <span>{formatBytes(item.sizeBytes)}{(!item.legacyCLI || item.verified) && ' · v' + item.schemaVersion}</span>}
                {item.sha256 && <span>SHA-256 {item.sha256.slice(0, 12)}…</span>}
                {item.createdAt && <span>媒体 {item.counts.media ?? 0} · 成员 {item.counts.users ?? 0}</span>}
              </p>
              {!item.revision && <p>请在主机核对目录与清单。此项不会自动清理。</p>}
            </div>
            <div className="flex items-center gap-1">
              <button type="button" className={smallButton} disabled={busy || !item.revision}
                onClick={() => void run('演练', async () => {
                  await api.rehearseDatabaseSnapshot(item.name, item.revision!);
                  return '隔离恢复演练通过，临时副本已移除。';
                })}>恢复演练</button>
              <button type="button" aria-label={'删除快照 ' + item.name} disabled={busy || !item.revision}
                onClick={() => setReview({ item, session: sessionProof(), version })}
                className="p-2.5 rounded-lg text-zinc-500 hover:text-rose-600 disabled:opacity-50">
                <Trash2 className="size-4" />
              </button>
            </div>
          </div>
          {!busy && review?.item === item && <SnapshotReview item={item}
            last={item.verified && !items.some(i => i !== item && i.verified)} cancel={() => setReview(null)} confirm={() => remove(review)} />}
        </div>
      ))}
    </div>
  );
};
