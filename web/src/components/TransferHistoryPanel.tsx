import { useEffect, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { apiGet } from '../lib/api';
import { formatBytes } from '../lib/format';

const sources = { web: '网页上传', iphone: 'iPhone', inbox: '收件箱', local: '本地导入' };
const statuses = { success: '完成', partial: '部分失败', failed: '失败' };
interface Device {
  deviceId: string;
  deviceName: string;
  errors: number;
  lastSeen: number;
  lastSuccess: number | null;
  lastBackup: number | null;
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
}
interface Response { entries: Row[]; next: number | null; devices: Device[] }
const date = (value: number | null) => value ? new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : '暂无记录';
const inputStyle = 'min-w-0 w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent p-2 text-xs';

export default function TransferHistoryPanel({ isAdmin }: { isAdmin: boolean }) {
  const [source, setSource] = useState('');
  const [device, setDevice] = useState('');
  const [user, setUser] = useState('');
  const [day, setDay] = useState('');
  const [before, setBefore] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<Response | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reset = () => { setBefore(null); setResult(null); setVersion(v => v + 1); };

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ source, device, user: isAdmin ? user.trim() : '' });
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
  }, [day, source, device, user, before, isAdmin, version]);

  return (
    <section className="rounded-2xl border border-zinc-200 p-4 space-y-3 dark:border-zinc-700 text-xs">
      <header className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-sm">{isAdmin ? '上传历史与设备' : '我的上传历史'}</h3>
        <button type="button" onClick={reset} className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
          <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} />刷新
        </button>
      </header>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <select aria-label="来源" value={source} onChange={e => { setSource(e.target.value); reset(); }} className={inputStyle}>
          <option value="">所有来源</option>
          {Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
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
          {result.devices.map(d => (
            <button type="button" key={d.deviceId} onClick={() => { setDevice(device === d.deviceId ? '' : d.deviceId); reset(); }}
              className="shrink-0 max-w-64 rounded-xl bg-zinc-50 dark:bg-zinc-800 px-3 py-2 text-left">
              <div className="font-semibold truncate">{d.deviceName} · {d.deviceId.slice(-4)}</div>
              <div>最近成功 {date(d.lastSuccess)}</div>
              <div>独立副本已核验 {date(d.lastBackup)}</div>
              <div className={d.errors ? 'text-amber-600' : 'text-zinc-500'}>最近活动 {date(d.lastSeen)} · {d.errors} 项异常</div>
            </button>
          ))}
        </div>
      )}
      <p className="text-zinc-500">近 90 天的服务端入库记录，按批次或回执统计。手机副本状态以接收端回报为准。</p>
      {error && <p role="alert" className="text-rose-600">{error}</p>}
      {!busy && !error && !result?.entries.length && <p>暂无匹配记录</p>}
      <ul className="max-h-72 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-700">
        {result?.entries.map(r => (
          <li key={r.id} className="flex flex-wrap justify-between gap-2 py-2">
            <div><strong>{sources[r.source]} · {r.deviceName}</strong> {r.userName}
              <div className="text-zinc-500">{date(r.recordedAt)}</div>
            </div>
            <div className="text-right">
              <span className={r.errors ? 'text-amber-600' : 'text-emerald-600'}>{statuses[r.status]}</span> · {formatBytes(r.bytes)}
              <div>新增 {r.imported} · 重复 {r.duplicates} · 异常 {r.errors}</div>
            </div>
          </li>
        ))}
      </ul>
      {result?.next && <button type="button" disabled={busy} className="inline-flex items-center gap-1" onClick={() => {
        setBefore(result.next); setVersion(v => v + 1);
      }}><ChevronDown className="size-3" />加载更多</button>}
    </section>
  );
}
