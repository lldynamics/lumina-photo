import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Clock, MapPin } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { useResource } from '../hooks/useResource';
import { api } from '../lib/api';
import { formatFullDateTime, toDatetimeLocalValue } from '../lib/format';
import { historicalDateDraft, historicalDatePatch } from '../lib/historicalDates';
import type { MediaItem } from '../lib/types';
import { HistoricalDateFields } from './HistoricalDateFields';
import { ModalShell } from './shared/ModalShell';
import { BTN_PRIMARY, BTN_SECONDARY, Field, INPUT_CLS, Notice } from './shared/ui';

const OFFSET_PRESETS = [
  { label: '+8 小时 (UTC→北京)', minutes: 8 * 60 },
  { label: '-8 小时', minutes: -8 * 60 },
  { label: '+1 小时', minutes: 60 },
  { label: '-1 小时', minutes: -60 },
  { label: '+12 小时', minutes: 12 * 60 },
  { label: '-12 小时', minutes: -12 * 60 },
  { label: '+1 天', minutes: 24 * 60 },
  { label: '-1 天', minutes: -24 * 60 },
];

export const BatchDateModal: React.FC<{
  open: boolean;
  mediaIds: number[];
  sampleItem?: MediaItem | null;
  existingCities?: string[];
  onClose: () => void;
  onSaved: (affected: number) => void;
}> = ({ open, mediaIds, sampleItem: initialSample, existingCities = [], onClose, onSaved }) => {
  const selectionKey = useMemo(() => open && mediaIds.length ? JSON.stringify(mediaIds) : null, [open, mediaIds]);
  const preview = useResource(selectionKey, signal => api.previewBatchDate(mediaIds, signal));
  const sampleItem = preview.data?.sampleItem ?? initialSample;
  const initialized = useRef<string | null>(null);
  const [mode, setMode] = useState<'offset' | 'set' | 'keep' | 'estimate'>('offset');
  const [historicalDraft, setHistoricalDraft] = useState(historicalDateDraft());
  const [days, setDays] = useState('0');
  const [hours, setHours] = useState('8');
  const [minutes, setMinutes] = useState('0');
  const [explicitDate, setExplicitDate] = useState('');
  const [incrementSec, setIncrementSec] = useState(true);
  const [applyLocation, setApplyLocation] = useState(false);
  const [locationDraft, setLocationDraft] = useState('');
  const act = useAsyncAction('保存失败');
  const { clearError } = act;

  useEffect(() => {
    if (!selectionKey) { initialized.current = null; return; }
    // A conflict refreshes the example and versions, not the user's draft.
    if (!preview.data || initialized.current === selectionKey) return;
    initialized.current = selectionKey;
    setMode('offset'); setHistoricalDraft(historicalDateDraft());
    setDays('0'); setHours('8'); setMinutes('0');
    setExplicitDate(toDatetimeLocalValue(sampleItem?.takenAt ?? new Date().toISOString()));
    setIncrementSec(true); setApplyLocation(false);
    setLocationDraft(sampleItem?.locationName ?? '');
    clearError();
  }, [clearError, selectionKey, preview.data, sampleItem]);

  const validOffset = [days, hours, minutes].every(value => /^[-+]?\d+$/.test(value) && Number.isSafeInteger(Number(value)));
  const totalOffsetMinutes = validOffset ? Number(days) * 1440 + Number(hours) * 60 + Number(minutes) : NaN;

  const previewDate = useMemo(() => {
    if (!sampleItem) return null;
    if (mode === 'offset') {
      if (!Number.isFinite(totalOffsetMinutes)) return null;
      const d = new Date(sampleItem.takenAtTs + totalOffsetMinutes * 60_000);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    if (mode === 'set' && explicitDate) {
      const d = new Date(explicitDate);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    return sampleItem.takenAt;
  }, [sampleItem, mode, totalOffsetMinutes, explicitDate]);

  if (!open || mediaIds.length === 0) return null;

  const handleApplyPreset = (totalMins: number) => {
    const sign = totalMins < 0 ? -1 : 1;
    const abs = Math.abs(totalMins);
    setDays(String(Math.floor(abs / 1440) * sign));
    setHours(String(Math.floor((abs % 1440) / 60) * sign));
    setMinutes(String((abs % 60) * sign));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const expectedEditPages = preview.data?.expectedEditPages;
    if (preview.loading || !expectedEditPages?.length) return;
    if (mode === 'keep' && !applyLocation) return act.setError('请选择修改时间或勾选修改地点');
    if (mode === 'offset' && !validOffset) return act.setError('请为天、小时和分钟填写整数，不偏移的项目填 0');
    if (mode === 'offset' && (!Number.isFinite(totalOffsetMinutes) || (sampleItem && Number.isNaN(new Date(sampleItem.takenAtTs + totalOffsetMinutes * 60_000).getTime())))) {
      return act.setError('偏移后的拍摄时间超出有效范围');
    }
    if (mode === 'set' && (!explicitDate || Number.isNaN(new Date(explicitDate).getTime()))) return act.setError('请选择有效的拍摄日期与时间');

    const res = await act.run(() => api.batchDate({
      mediaIds,
      expectedEditPages,
      mode: mode === 'estimate' ? 'keep' : mode,
      ...(mode === 'estimate' ? historicalDatePatch(historicalDraft) : {}),
      offsetMinutes: mode === 'offset' ? totalOffsetMinutes : undefined,
      takenAt: mode === 'set' ? new Date(explicitDate).toISOString() : undefined,
      incrementSeconds: mode === 'set' && incrementSec ? 1 : 0,
      locationName: applyLocation ? locationDraft.trim() || null : undefined,
    }));
    if (res) { onSaved(res.affected); onClose(); }
  };

  const numInputs = [
    { label: '天 (可填负数)', val: days, set: setDays },
    { label: '小时 (可填负数)', val: hours, set: setHours },
    { label: '分钟', val: minutes, set: setMinutes },
  ];

  return (
    <ModalShell
      open={open && mediaIds.length > 0} onClose={onClose} disableClose={act.busy} onEscape={onClose}
      ariaLabel="批量修正拍摄时间与地点" title={`批量修正拍摄时间与地点（已选 ${mediaIds.length} 项）`}
      subtitle="可调整记录时间、标注老照片年代或批量补充地点"
      icon={<CalendarClock className="w-5 h-5 text-blue-500" />} maxWidthClass="max-w-lg" maxHeightClass="max-h-[min(92dvh,100%)]"
    >
      {preview.loading || !preview.data?.expectedEditPages?.length ? (
        <div className="p-5 space-y-3 text-xs" role="status">
          {preview.loading ? '正在核对所选照片的时间和地点…' : (
            <>
              <Notice tone="error">{preview.error || '无法核对所选项目，请刷新后重试'}</Notice>
              <button type="button" onClick={preview.reload} className={BTN_SECONDARY}>重新核对</button>
            </>
          )}
        </div>
      ) : <form onSubmit={handleSubmit} className="min-h-0 overflow-y-auto p-5 space-y-4 text-xs">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 bg-zinc-100 dark:bg-zinc-800 p-1 rounded-xl">
          {([
            { id: 'offset', label: '偏移时区/时间' }, { id: 'set', label: '统一重设时间' },
            { id: 'estimate', label: '标注老照片年代' }, { id: 'keep', label: '保持时间不变' },
          ] as const).map((t) => (
            <button
              key={t.id} type="button" onClick={() => setMode(t.id)}
              className={`py-1.5 rounded-lg font-medium transition-colors ${mode === t.id ? 'bg-white dark:bg-zinc-700 shadow-xs text-zinc-900 dark:text-white' : 'text-zinc-500'}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {mode === 'estimate' && (
          <>
            <p className="text-zinc-500">将同一年代标注应用到所选 {mediaIds.length} 项，保留各自原记录时间。</p>
            <HistoricalDateFields draft={historicalDraft} onChange={setHistoricalDraft} batch />
          </>
        )}

        {mode === 'offset' && (
          <div className="space-y-3">
            <div className="text-zinc-500">常用时区与差值快捷选择：</div>
            <div className="flex flex-wrap gap-1.5">
              {OFFSET_PRESETS.map((p) => (
                <button
                  key={p.label} type="button" onClick={() => handleApplyPreset(p.minutes)}
                  className={`px-2.5 py-1 rounded-lg border transition-colors ${
                    totalOffsetMinutes === p.minutes
                      ? 'bg-blue-50 border-blue-400 text-blue-700 dark:bg-blue-500/20 dark:border-blue-500/40 dark:text-blue-300 font-medium'
                      : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-2">
              {numInputs.map((f) => (
                <Field key={f.label} label={f.label}>
                  <input type="text" value={f.val} onChange={(e) => f.set(e.target.value)} className={INPUT_CLS} />
                </Field>
              ))}
            </div>
          </div>
        )}

        {mode === 'set' && (
          <div className="space-y-3">
            <Field label="设定起始拍摄时间：">
              <input type="datetime-local" value={explicitDate} onChange={(e) => setExplicitDate(e.target.value)} className={INPUT_CLS} />
            </Field>
            <p className="text-zinc-500">已标注年代的照片将改用此精确时间。</p>
            <label className="flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
              <input type="checkbox" checked={incrementSec} onChange={(e) => setIncrementSec(e.target.checked)} />
              <span>多张照片按原顺序每张递增 1 秒（保持原有前后顺序）</span>
            </label>
          </div>
        )}

        {sampleItem && previewDate && (mode === 'offset' || mode === 'set') && (
          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/70 p-3 flex items-center gap-2.5">
            <Clock className="w-4 h-4 text-blue-500 shrink-0" />
            <div className="space-y-0.5 min-w-0">
              <div className="text-zinc-500 truncate">示例 ({sampleItem.filename}) 调整前：{formatFullDateTime(sampleItem.takenAt)}</div>
              <div className="font-semibold text-blue-700 dark:text-blue-300">调整后：{formatFullDateTime(previewDate)}</div>
            </div>
          </div>
        )}

        <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
          <label className="flex items-center gap-2 cursor-pointer font-medium">
            <input type="checkbox" checked={applyLocation} onChange={(e) => setApplyLocation(e.target.checked)} />
            <MapPin className="w-3.5 h-3.5 text-emerald-500" /><span>同时批量修改地点名称</span>
          </label>
          {applyLocation && (
            <>
              <input list="lumina-city-suggestions" value={locationDraft} onChange={(e) => setLocationDraft(e.target.value)} placeholder="例如：中国 · 浙江 · 杭州（留空可清除地点）" className={`${INPUT_CLS} focus:border-emerald-500`} />
              <datalist id="lumina-city-suggestions">
                {existingCities.map((c) => <option key={c} value={c} />)}
              </datalist>
            </>
          )}
        </div>

        <Notice tone="error">{act.error}</Notice>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" disabled={act.busy} onClick={onClose} className={BTN_SECONDARY}>取消</button>
          {act.error && <button type="button" disabled={act.busy}
            onClick={() => { clearError(); preview.reload(); }} className={BTN_SECONDARY}>重新核对</button>}
          <button type="submit" disabled={act.busy} className={BTN_PRIMARY}>{act.busy ? '保存中...' : '应用修正'}</button>
        </div>
      </form>}
    </ModalShell>
  );
};
