import { useMemo, useState } from 'react';
import { Camera, ChartColumn, ChevronRight, HardDrive, MapPin } from 'lucide-react';
import { useOverlay } from '../../context/OverlayContext';
import { formatBytes, formatMonthLabel } from '../../lib/format';
import { overviewTotals, periodFilter, type Capacity, type Overview } from '../../lib/insights';
import { LoadNotice } from '../shared/CollectionTools';

function Disk({ total, free }: Capacity) {
  if (!total || free === null) return <p className="tool-muted">当前无法读取磁盘容量</p>;
  const used = Math.max(0, Math.min(100, (1 - free / total) * 100));
  return (
    <>
      <p className="text-sm font-medium">可用 {formatBytes(free)} <span className="tool-muted">/ {formatBytes(total)}</span></p>
      <div className="h-2 rounded-full overflow-hidden bg-zinc-200 dark:bg-zinc-700 my-2" role="meter" aria-label="磁盘使用率"
        aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100}>
        <div className={used > 90 ? 'h-full bg-amber-500' : 'h-full bg-teal-500'} style={{ width: used + '%' }} />
      </div>
      <p className="tool-muted">数据目录所在磁盘已用 {used.toFixed(1)}%，包括其他文件。</p>
    </>
  );
}

export function LibraryOverview({ all, data, year, onYear, capacity }: {
  all: Overview; data: Overview; year: string; onYear: (value: string) => void;
  capacity: { data?: Capacity; error?: string; reload: () => void };
}) {
  const { setToolDialog } = useOverlay();
  const [limit, setLimit] = useState(12);
  const [visits, setVisits] = useState(8);
  const [cameras, setCameras] = useState(5);
  const [byBytes, setByBytes] = useState(false);
  const totals = useMemo(() => overviewTotals(data.months), [data]);
  const years = useMemo(() => year ? overviewTotals(all.months).years : totals.years, [year, all, totals]);
  const maximum = totals.months.reduce((n, m) => Math.max(n, byBytes ? m.bytes : m.count), 1);
  const cities = useMemo(() => new Set(data.visits.map(v => v.city)).size, [data]);
  const open = (period: string, location?: string) => {
    const filter = periodFilter(period);
    if (filter) setToolDialog({ kind: 'visit', label: [location, formatMonthLabel(period)].filter(Boolean).join(' · '), filter: { ...filter, overviewBucket: period, location } });
  };
  return (
    <div className="space-y-3 @min-[46rem]:space-y-4 tabular-nums">
      <div className="grid gap-3 @min-[44rem]:grid-cols-[1.4fr_1fr]">
        <div className="tool-card p-4 sm:p-5 bg-gradient-to-br from-blue-50 to-white dark:from-blue-950/70 dark:to-zinc-900">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">可见图库</h2>
            <select aria-label="统计年份" className="tool-field bg-white dark:bg-zinc-800" value={year} onChange={e => onYear(e.target.value)}>
              <option value="">全部年份</option>
              {years.map(y => <option key={y} value={y}>{y} 年</option>)}
            </select>
          </div>
          <div className="flex flex-wrap items-baseline gap-x-2 mt-2 mb-1">
            <strong className="text-3xl tracking-tight">{totals.count.toLocaleString()}</strong>
            <span className="text-sm">项 · {formatBytes(totals.bytes)}</span>
          </div>
          <p className="tool-muted flex flex-wrap items-center gap-x-3">
            <span>照片 {totals.photo.toLocaleString()}</span><span>视频 {totals.video.toLocaleString()}</span>
            <span>{cities} 个地点</span>
          </p>
        </div>
        <div className="tool-card p-4 sm:p-5 flex flex-col justify-center">
          <h2 className="font-semibold flex gap-2 items-center mb-3"><HardDrive className="text-teal-500 size-5" />服务器空间</h2>
          {capacity.data ? <Disk {...capacity.data} /> : <LoadNotice error={capacity.error} retry={capacity.reload} />}
        </div>
      </div>

      <div className="grid items-start gap-3 @min-[48rem]:grid-cols-[1.3fr_1fr]">
        <div className="tool-card p-4 sm:p-5">
          <div className="flex items-center flex-wrap justify-between gap-2 mb-2">
            <h2 className="font-semibold flex gap-2 items-center"><ChartColumn className="text-blue-500 size-5" />拍摄月份与估算年代</h2>
            <div className="tool-tabs w-32">
              <button type="button" aria-pressed={!byBytes} onClick={() => setByBytes(false)}>数量</button>
              <button type="button" aria-pressed={byBytes} onClick={() => setByBytes(true)}>大小</button>
            </div>
          </div>
          {!totals.count && <p className="tool-muted py-4">当前范围暂无照片或视频</p>}
          {totals.months.slice(0, limit).map(m => (
            <button type="button" key={m.month} disabled={!periodFilter(m.month)} onClick={() => open(m.month)}
              className="text-left w-full min-h-14 py-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 group">
              <span className="text-sm font-medium group-hover:text-blue-600">{formatMonthLabel(m.month)}</span>
              <span className="text-sm">{byBytes ? formatBytes(m.bytes) : m.count.toLocaleString() + ' 项'}</span>
              <span className="col-span-2 rounded-full h-2 overflow-hidden bg-zinc-100 dark:bg-zinc-800">
                <span className="block h-full rounded-full bg-blue-500" style={{ width: (byBytes ? m.bytes : m.count) / maximum * 100 + '%' }} />
              </span>
              <span className="tool-muted col-span-2">照片 {m.photo.toLocaleString()} · 视频 {m.video.toLocaleString()} · {byBytes ? m.count.toLocaleString() + ' 项' : formatBytes(m.bytes)}</span>
            </button>
          ))}
          {totals.months.length > limit && <button type="button" className="tool-btn mt-3 w-full" onClick={() => setLimit(n => n + 12)}>更多月份</button>}
        </div>

        <div className="space-y-3 min-w-0">
          <div className="tool-card p-4 sm:p-5">
            <h2 className="font-semibold flex gap-2 items-center mb-3"><Camera className="size-5 text-violet-500" />拍摄设备</h2>
            {!data.devices.length && <p className="tool-muted">照片中暂无设备信息</p>}
            {data.devices.slice(0, cameras).map(device => (
              <div className="flex justify-between gap-3 text-sm py-1.5" key={device.name}>
                <span className="min-w-0 break-all">{device.name}</span><span className="shrink-0">{device.count.toLocaleString()} 项</span>
              </div>
            ))}
            {data.devices.length > cameras && <button type="button" className="tool-btn w-full" onClick={() => setCameras(30)}>更多设备</button>}
          </div>
          <div className="tool-card p-4 sm:p-5">
            <h2 className="font-semibold flex gap-2 items-center mb-2"><MapPin className="text-rose-500 size-5" />拍摄足迹</h2>
            {!cities && <p className="tool-muted">当前范围暂无地名记录</p>}
            {data.visits.slice(-visits).reverse().map(v => (
              <button type="button" key={v.day + '/' + v.city} className="flex items-center w-full gap-2 py-2 text-left group"
                disabled={!periodFilter(v.day)} onClick={() => open(v.day, v.city)}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium group-hover:text-blue-600">{v.city}</span>
                  <span className="block tool-muted">{formatMonthLabel(v.day)}</span>
                </span>
                <span className="tool-muted">{v.count.toLocaleString()} 项</span><ChevronRight className="size-4 text-zinc-400" />
              </button>
            ))}
            {data.visits.length > visits && <button type="button" className="tool-btn w-full" onClick={() => setVisits(n => n + 16)}>更早的足迹</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
