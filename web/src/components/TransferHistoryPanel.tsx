import { useEffect, useState } from 'react';
import { ChevronDown, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { apiGet } from '../lib/api';
import { describeBackupVerification } from '../lib/backupCleanup';
import { formatBytes } from '../lib/format';

const sources = { web: '网页上传', iphone: 'iPhone', inbox: '收件箱', local: '本地导入' };
const statuses = { success: '完成', partial: '部分失败', failed: '失败', cancelled: '已取消' };
type HistoryFilterMode = '' | 'errors' | 'cancelled' | 'verified' | 'unverified';

interface Device {
  deviceId: string;
  deviceName: string;
  errors: number;
  lastSeen: number;
  lastSuccess: number | null;
  lastBackup: number | null;
  imported?: number;
  duplicates?: number;
  bytes?: number;
  verifiedCount?: number;
  unverifiedCount?: number;
}
interface Row {
  id: number;
  recordedAt: number;
  source: keyof typeof sources;
  status: keyof typeof statuses;
  deviceId: string;
  deviceName: string;
  userName: string;
  imported: number;
  duplicates: number;
  errors: number;
  bytes: number;
  backupVerified?: number | boolean | null;
}
interface Response { entries: Row[]; next: number | null; devices: Device[] }
const date = (value: number | null) => value ? new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : '暂无记录';
const inputStyle = 'min-w-0 w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent p-2 text-xs';

export default function TransferHistoryPanel({
  isAdmin,
  refreshKey = 0,
}: {
  isAdmin: boolean;
  refreshKey?: number;
}) {
  const [source, setSource] = useState('');
  const [device, setDevice] = useState('');
  const [user, setUser] = useState('');
  const [day, setDay] = useState('');
  const [filterMode, setFilterMode] = useState<HistoryFilterMode>('');
  const [before, setBefore] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<Response | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reset = () => { setBefore(null); setResult(null); setVersion(v => v + 1); };

  useEffect(() => {
    setBefore(null);
  }, [refreshKey]);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ source, device, user: isAdmin ? user.trim() : '' });
    if (filterMode === 'errors') query.set('status', 'failed');
    else if (filterMode === 'cancelled') query.set('status', 'cancelled');
    else if (filterMode === 'verified') query.set('backup', 'verified');
    else if (filterMode === 'unverified') query.set('backup', 'unverified');
    if (day) {
      const start = new Date(day + 'T00:00:00');
      query.set('from', String(start.getTime()));
      query.set('until', String(start.setDate(start.getDate() + 1)));
    }
    if (before) query.set('before', String(before));
    setBusy(true);
    setError('');
    const timer = window.setTimeout(() => {
      void apiGet<Response>('/api/import/history?' + query, controller.signal).then(data => {
        if (!controller.signal.aborted) setResult(prev => before && prev
          ? { ...prev, next: data.next, entries: [...prev.entries, ...data.entries] } : data);
      }).catch((err: Error) => {
        if (!controller.signal.aborted) setError(err.message || '加载失败');
      }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [day, source, device, user, filterMode, before, isAdmin, version, refreshKey]);

  return (
    <section className="rounded-2xl border border-zinc-200 p-4 space-y-3 dark:border-zinc-700 text-xs">
      <header className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-sm">{isAdmin ? '上传历史与备份核验' : '我的上传历史'}</h3>
        <button type="button" onClick={reset} className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
          <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} />刷新
        </button>
      </header>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        <select aria-label="来源" value={source} onChange={e => { setSource(e.target.value); reset(); }} className={inputStyle}>
          <option value="">所有来源</option>
          {Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select
          aria-label="核验与状态"
          value={filterMode}
          onChange={e => { setFilterMode(e.target.value as HistoryFilterMode); reset(); }}
          className={inputStyle}
        >
          <option value="">所有状态</option>
          <option value="errors">仅看失败记录</option>
          <option value="cancelled">仅看已取消记录</option>
          {isAdmin && <option value="verified">独立备份已核验</option>}
          {isAdmin && <option value="unverified">仅入库 · 待核验独立备份</option>}
        </select>
        <input aria-label="上传日期" type="date" value={day} onChange={e => { setDay(e.target.value); reset(); }} className={inputStyle} />
        {isAdmin && <>
          <input aria-label="用户名" placeholder="用户名" value={user} onChange={e => { setUser(e.target.value); reset(); }} className={inputStyle} />
          <select aria-label="设备" value={device} onChange={e => { setDevice(e.target.value); reset(); }} className={inputStyle}>
            <option value="">所有设备</option>
            {device && !result?.devices.some(d => d.deviceId === device) && <option value={device}>已选设备</option>}
            {result?.devices.map(d => <option key={d.deviceId} value={d.deviceId}>{d.deviceName} · {d.deviceId.slice(-4)}</option>)}
          </select>
        </>}
      </div>
      {isAdmin && !!result?.devices.length && (
        <div className="flex gap-2 overflow-auto pb-1">
          {result.devices.map(d => {
            const selected = device === d.deviceId;
            const unverified = d.unverifiedCount ?? 0;
            const verified = d.verifiedCount ?? 0;
            return (
              <button
                type="button"
                key={d.deviceId}
                onClick={() => { setDevice(selected ? '' : d.deviceId); reset(); }}
                className={`shrink-0 max-w-68 rounded-xl px-3 py-2 text-left space-y-0.5 transition-colors border ${
                  selected
                    ? 'border-blue-500 ring-2 ring-blue-500/30 bg-blue-50/70 dark:bg-blue-950/30'
                    : 'border-zinc-200/80 dark:border-zinc-700/80 bg-zinc-50 dark:bg-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-600'
                }`}
              >
                <div className="font-semibold truncate">{d.deviceName} · {d.deviceId.slice(-4)}</div>
                <div className="text-[11px] text-zinc-600 dark:text-zinc-300 tabular-nums">
                  新增 {(d.imported ?? 0).toLocaleString()} · 重复 {(d.duplicates ?? 0).toLocaleString()}
                  {(d.bytes ?? 0) > 0 ? ` · ${formatBytes(d.bytes ?? 0)}` : ''}
                </div>
                <div className="text-[11px]">最近成功 {date(d.lastSuccess)}</div>
                <div className="text-[11px] flex flex-wrap items-center gap-1.5">
                  {d.lastBackup ? (
                    <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400 font-medium">
                      <ShieldCheck className="w-3 h-3 shrink-0" />独立副本 {date(d.lastBackup)}
                      {verified > 0 ? ` (${verified})` : ''}
                    </span>
                  ) : (
                    <span className="text-zinc-500">独立副本暂无核验</span>
                  )}
                  {unverified > 0 && (
                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px]">
                      <ShieldAlert className="w-2.5 h-2.5" />待核验 {unverified}
                    </span>
                  )}
                </div>
                <div className={`text-[11px] ${d.errors ? 'text-amber-600 dark:text-amber-400 font-medium' : 'text-zinc-500'}`}>
                  最近活动 {date(d.lastSeen)} · {d.errors} 项异常
                </div>
              </button>
            );
          })}
        </div>
      )}
      <p className="text-zinc-500">
        近 90 天的服务端入库记录，按批次或回执统计。「独立备份已核验」表示接收端回报已写入独立备份副本；清理手机原片前请核对该状态。
      </p>
      {error && <p role="alert" className="text-rose-600">{error}</p>}
      {!busy && !error && !result?.entries.length && <p>暂无匹配记录</p>}
      <ul className="max-h-72 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-700">
        {result?.entries.map(r => {
          const verification = describeBackupVerification(r);
          return (
            <li key={r.id} className="flex flex-wrap justify-between gap-2 py-2">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <strong>{sources[r.source]} · {r.deviceName}</strong>
                  {r.userName && <span>{r.userName}</span>}
                  {verification === 'verified' && (
                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 text-[10px] font-medium">
                      <ShieldCheck className="w-2.5 h-2.5" />独立备份已核验
                    </span>
                  )}
                  {verification === 'unverified' && (
                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] font-medium">
                      <ShieldAlert className="w-2.5 h-2.5" />已入库 · 待核验独立备份
                    </span>
                  )}
                </div>
                <div className="text-zinc-500">{date(r.recordedAt)}</div>
              </div>
              <div className="text-right">
                <span className={r.status === 'success' ? 'text-emerald-600' : 'text-amber-600'}>{statuses[r.status]}</span> · {formatBytes(r.bytes)}
                <div>新增 {r.imported} · 重复 {r.duplicates} · 异常 {r.errors}</div>
              </div>
            </li>
          );
        })}
      </ul>
      {result?.next && <button type="button" disabled={busy} className="inline-flex items-center gap-1" onClick={() => {
        setBefore(result.next); setVersion(v => v + 1);
      }}><ChevronDown className="size-3" />加载更多</button>}
    </section>
  );
}
