import { useEffect, useRef, useState } from 'react';
import { RotateCcw, RotateCw } from 'lucide-react';
import { drawPreview } from '../../lib/adjustPreview';
import { mediaThumbLgUrl } from '../../lib/format';
import { filters, initialAdjustments, ratios, type Adjustments } from '../../lib/mobileSync';
import type { MediaItem } from '../../lib/types';

const controls = [
  ['exposure', '曝光', -2, 2], ['brightness', '亮度', -1, 1], ['contrast', '对比度', 0, 2],
  ['saturation', '饱和度', 0, 2], ['warmth', '色温', -1, 1],
  ['angle', '拉直', -45, 45], ['highlights', '高光', -1, 1], ['shadows', '阴影', -1, 1],
  ['sharpness', '锐化', 0, 1], ['vignette', '暗角', 0, 1], ['cropHeight', '裁剪高度', 0.25, 1],
  ['crop', '裁剪范围', 0.25, 1], ['x', '水平位置', 0, 1], ['y', '垂直位置', 0, 1],
  ['vertical', '垂直校正', -1, 1], ['horizontal', '水平校正', -1, 1],
] as const;

export function AdjustPreview({ item, value }: { item: MediaItem; value: Adjustments }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [photo, setPhoto] = useState<HTMLImageElement>();
  const [original, setOriginal] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setPhoto(undefined);
    const image = new Image();
    image.onload = () => setPhoto(image);
    image.onerror = () => setFailed(true);
    image.src = mediaThumbLgUrl(item.id, undefined, item.mtimeMs);
    return () => { image.onload = image.onerror = null; };
  }, [item.id, item.mtimeMs]);
  useEffect(() => {
    if (!photo) return;
    const frame = requestAnimationFrame(() => {
      if (canvas.current) {
        try { drawPreview(canvas.current, photo, original ? initialAdjustments : value); }
        catch { setFailed(true); }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [photo, value, original]);
  return failed ? <span className="text-white text-xs">暂时无法显示预览</span> :
    <canvas ref={canvas} aria-label="调整效果预览" className="max-h-full max-w-full object-contain touch-none"
      onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); setOriginal(true); }}
      onPointerUp={() => setOriginal(false)} onPointerCancel={() => setOriginal(false)}
      onLostPointerCapture={() => setOriginal(false)} />;
}

export function AdjustEditor({ value, onChange }: { value: Adjustments; onChange: (next: Adjustments) => void }) {
  return (
    <div className="text-sm space-y-3">
      <p className="tool-muted">网页使用缩略图预览，滤镜和透视效果以手机为准。</p>
      <div className="flex items-end flex-wrap gap-2">
        <label className="flex-1">比例
          <select aria-label="比例" className="tool-field block w-full mt-1 px-1.5" value={value.ratio} onChange={e => onChange({ ...value, ratio: e.target.value })}>
            {ratios.map(r => <option key={r}>{r}</option>)}
          </select>
        </label>
        <label className="flex-1">滤镜
          <select aria-label="滤镜" className="tool-field block w-full mt-1 px-1.5" value={value.filter} onChange={e => onChange({ ...value, filter: e.target.value })}>
            {filters.map(f => <option key={f}>{f}</option>)}
          </select>
        </label>
        <button type="button" className="tool-btn px-2" aria-label="顺时针旋转" onClick={() => onChange({ ...value, turn: (value.turn + 1) % 4 })}>
          <RotateCw />{value.turn * 90}°
        </button>
      </div>
      <div>
        {controls.map(([key, label, min, max]) => key === 'cropHeight' && value.ratio !== '自由' ? null : (
          <label key={key} className="flex gap-2 items-center min-h-11">
            <span className="w-16 shrink-0">{label}</span>
            <input className="min-w-0 flex-1 h-11 accent-blue-600" type="range" min={min} max={max} step={key === 'angle' ? 0.1 : 0.01} aria-label={label}
              value={value[key] ?? (key === 'cropHeight' ? value.crop : 0)} onChange={e => onChange({ ...value, [key]: Number(e.target.value) })} />
            <span className="tabular-nums w-12 text-right text-xs">{(value[key] ?? (key === 'cropHeight' ? value.crop : 0)).toFixed(key === 'angle' ? 1 : 2)}</span>
          </label>
        ))}
      </div>
      <button type="button" className="tool-btn w-full" onClick={() => onChange(initialAdjustments)}><RotateCcw />还原调整参数</button>
    </div>
  );
}
