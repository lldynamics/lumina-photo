import { useState } from 'react';
import { describePeriod, seasonNames } from '../../../shared/dateEstimate';
import { formatFullDateTime } from '../lib/format';
import { historicalDateDraft, historicalDatePatch, type HistoricalDateDraft } from '../lib/historicalDates';
import type { CapturePeriod, HistoricalDatePatch, MediaDetail } from '../lib/types';

const inputStyle = 'block mt-1 w-full rounded-lg border border-current/30 bg-transparent px-2 py-1.5';

export function HistoricalDateFields({ draft, onChange, batch = false }: {
  draft: HistoricalDateDraft;
  onChange: (next: HistoricalDateDraft) => void;
  batch?: boolean;
}) {
  const set = (change: Partial<HistoricalDateDraft>) => onChange({ ...draft, ...change });
  return <fieldset className="min-w-0 space-y-3">
    <label className="block">拍摄年代
      <select className={inputStyle} value={draft.mode}
        onChange={e => set({ mode: e.target.value as HistoricalDateDraft['mode'] })}>
        <option value="year">大约某年</option><option value="range">年份范围</option>
        <option value="season">只记得季节</option><option value="clear">移除年代标注</option><option value="scan">只改扫描日期</option>
      </select>
    </label>
    {draft.mode !== 'clear' && draft.mode !== 'scan' && <>
      {draft.mode !== 'season' && <div className="flex gap-2">
        <label className="min-w-0 flex-1">{draft.mode === 'range' ? '起始年份' : '估计年份'}
          <input className={inputStyle} type="number" inputMode="numeric" min="1" max="9999" required
            placeholder="1986" value={draft.first} onChange={e => set({first:e.target.value})} />
        </label>
        {draft.mode === 'range' && <label className="min-w-0 flex-1">结束年份
          <input className={inputStyle} type="number" inputMode="numeric" min={Number(draft.first) || 1} max="9999" required
            placeholder="1988" value={draft.last} onChange={e => set({last:e.target.value})} />
        </label>}
      </div>}
      <label className="block">季节
        <select className={inputStyle} value={draft.season ?? ''} required={draft.mode === 'season'}
          onChange={e => set({season:(e.target.value || null) as CapturePeriod['season']})}>
          <option value="">{draft.mode === 'season' ? '请选择季节' : '不详'}</option>
          {Object.entries(seasonNames).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
      </label>
      <label className="block">判断依据（选填）
        <textarea className={inputStyle} rows={2} maxLength={1000} value={draft.basis}
          placeholder="例如：外婆说是在搬家以前" onChange={e => set({basis:e.target.value})} />
      </label>
    </>}
    {draft.mode !== 'scan' && <label className="flex items-center gap-2"><input type="checkbox"  checked={draft.editScanDate}
      onChange={e => set({editScanDate:e.target.checked})} />{batch ? '同时设置所选照片的扫描日期' : '设置扫描日期'}</label>}
    {(draft.editScanDate || draft.mode === 'scan') && <label className="block">扫描日期（留空可清除）
      <input className={inputStyle} type="date" value={draft.scanDate} onChange={e => set({scanDate:e.target.value})} />
    </label>}
  </fieldset>;
}

const dateSources: Record<string, string> = { exif: '文件元数据', mtime: '文件修改时间', filename: '文件名', manual: '手动修正' };

export function HistoricalDateSection({ item, readOnly, saving, onSave }: {
  item: MediaDetail; readOnly: boolean; saving: boolean;
  onSave: (patch: HistoricalDatePatch) => Promise<void>;
}) {
  const [draft, setDraft] = useState<HistoricalDateDraft | null>(null);
  const [error, setError] = useState('');
  return <section className="space-y-2 text-xs [color-scheme:dark]">
    <div className="flex items-center justify-between">
      <h3 className="text-zinc-400 font-medium">老照片年代</h3>
      {!readOnly && !draft && <button type="button" className="text-teal-300 hover:text-teal-200"
        onClick={() => { setError(''); setDraft(historicalDateDraft(item)); }}>{item.estimatedDate ? '编辑年代' : '标注年代'}</button>}
    </div>
    {item.estimatedDate && <p className="font-medium">{describePeriod(item.estimatedDate)}</p>}
    {item.estimateBasis && <p className="whitespace-pre-wrap break-words">判断依据　{item.estimateBasis}</p>}
    {item.scanDate && <p>扫描日期　{item.scanDate}</p>}
    {(item.estimatedDate || item.scanDate || draft) && <div className="space-y-1 text-zinc-400">
      <p>原记录时间（{dateSources[item.timeSource] ?? item.timeSource}）　{formatFullDateTime(item.takenAt)}</p>
      <p>加入图库　{formatFullDateTime(item.createdAt)}</p>
    </div>}
    {draft && !readOnly && <form className="space-y-3" onSubmit={async e => {
      e.preventDefault();
      setError('');
      try {
        await onSave(historicalDatePatch(draft));
        setDraft(null);
      } catch (err) { setError((err as Error).message); }
    }}>
      <HistoricalDateFields draft={draft} onChange={setDraft} />
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      <button className="rounded-lg bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] px-3 py-1.5 text-white transition-colors" disabled={saving}>保存年代</button>
      <button type="button" className="ml-3" disabled={saving} onClick={() => setDraft(null)}>取消</button>
    </form>}
  </section>;
}
