import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CopyPlus,
  FlipHorizontal2,
  FlipVertical2,
  RefreshCcw,
  RotateCcw,
  RotateCw,
  X,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import type { PhotoCropRect, PhotoTransformRequest } from '../lib/types';
import { observeViewportChanges } from '../lib/viewport';

const IN_PLACE_REPLACE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'tif', 'tiff']);
const MIN_CROP_SPAN = 0.04;

type AspectPresetKey = 'free' | 'original' | '1:1' | '4:3' | '3:2' | '16:9' | '9:16';
type DragHandle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const ASPECT_PRESETS: Array<{ key: AspectPresetKey; label: string; ratio: number | null }> = [
  { key: 'free', label: '自由', ratio: null },
  { key: 'original', label: '原图比例', ratio: -1 },
  { key: '1:1', label: '1:1', ratio: 1 },
  { key: '4:3', label: '4:3', ratio: 4 / 3 },
  { key: '3:2', label: '3:2', ratio: 3 / 2 },
  { key: '16:9', label: '16:9', ratio: 16 / 9 },
  { key: '9:16', label: '9:16', ratio: 9 / 16 },
];

const RESIZE_HANDLES: Array<{ handle: DragHandle; hitCls: string; visCls: string }> = [
  { handle: 'nw', hitCls: '-left-5 -top-5 w-11 h-11 cursor-nwse-resize', visCls: 'w-4 h-4' },
  { handle: 'ne', hitCls: '-right-5 -top-5 w-11 h-11 cursor-nesw-resize', visCls: 'w-4 h-4' },
  { handle: 'se', hitCls: '-right-5 -bottom-5 w-11 h-11 cursor-nwse-resize', visCls: 'w-4 h-4' },
  { handle: 'sw', hitCls: '-left-5 -bottom-5 w-11 h-11 cursor-nesw-resize', visCls: 'w-4 h-4' },
  { handle: 'n', hitCls: 'left-1/2 -translate-x-1/2 -top-5 w-12 h-10 cursor-ns-resize', visCls: 'w-6 h-2.5' },
  { handle: 's', hitCls: 'left-1/2 -translate-x-1/2 -bottom-5 w-12 h-10 cursor-ns-resize', visCls: 'w-6 h-2.5' },
  { handle: 'w', hitCls: 'top-1/2 -translate-y-1/2 -left-5 w-10 h-12 cursor-ew-resize', visCls: 'w-2.5 h-6' },
  { handle: 'e', hitCls: 'top-1/2 -translate-y-1/2 -right-5 w-10 h-12 cursor-ew-resize', visCls: 'w-2.5 h-6' },
];

const FULL_CROP: PhotoCropRect = { x: 0, y: 0, width: 1, height: 1 };

export interface LightboxCropOverlayProps {
  adjustments?: React.ReactNode;
  adjustmentBusy?: boolean;
  imgSrc: string;
  filename: string;
  naturalWidth: number;
  naturalHeight: number;
  ext: string;
  hasLivePhoto: boolean;
  onCancel: () => void;
  onApply: (req: PhotoTransformRequest) => Promise<void>;
}

function fitCenteredAspectCrop(normRatio: number): PhotoCropRect {
  if (normRatio >= 1) {
    const height = 1 / normRatio;
    return { x: 0, y: (1 - height) / 2, width: 1, height };
  }
  const width = normRatio;
  return { x: (1 - width) / 2, y: 0, width, height: 1 };
}

// The editor accepts spans of at least 1% on both axes. For panoramic
// images the desired touch target can be larger than the available span.
function boundedCrop({ x, y, width, height }: PhotoCropRect): PhotoCropRect {
  width = Math.min(1, Math.max(0.01, width));
  height = Math.min(1, Math.max(0.01, height));
  return {
    x: Math.max(0, Math.min(1 - width, x)),
    y: Math.max(0, Math.min(1 - height, y)),
    width, height,
  };
}

function isFullFrameCrop(c: PhotoCropRect): boolean {
  return c.x <= 0.0008 && c.y <= 0.0008 && c.width >= 0.9984 && c.height >= 0.9984;
}

export const LightboxCropOverlay: React.FC<LightboxCropOverlayProps> = ({
  adjustments,
  adjustmentBusy,
  imgSrc,
  filename,
  naturalWidth,
  naturalHeight,
  ext,
  hasLivePhoto,
  onCancel,
  onApply,
}) => {
  const modalRef = useModalFocus(true);
  const [color, setColor] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [loadedDim, setLoadedDim] = useState<{ w: number; h: number } | null>(null);
  const [rotate, setRotate] = useState<0 | 90 | 180 | 270>(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const [aspectPreset, setAspectPreset] = useState<AspectPresetKey>('free');
  const [crop, setCrop] = useState<PhotoCropRect>(FULL_CROP);
  const [savingMode, setSavingMode] = useState<'replace' | 'copy' | null>(null);

  const dragStateRef = useRef<{
    handle: DragHandle;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startCrop: PhotoCropRect;
  } | null>(null);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const stopObserving = observeViewportChanges(() => { dragStateRef.current = null; });
    const update = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      dragStateRef.current = null;
      setViewportSize({ width: el.clientWidth, height: el.clientHeight });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      stopObserving();
      ro.disconnect();
    };
  }, []);

  const baseW = naturalWidth > 0 ? naturalWidth : (loadedDim?.w ?? 1600);
  const baseH = naturalHeight > 0 ? naturalHeight : (loadedDim?.h ?? 1200);
  const swapped = rotate === 90 || rotate === 270;
  const postW = swapped ? baseH : baseW;
  const postH = swapped ? baseW : baseH;

  // Normalized ratio in [0..1]x[0..1] post-rotated space so (w * postW) / (h * postH) = visualRatio
  const lockedNormRatio = useMemo<number | null>(() => {
    if (aspectPreset === 'free') return null;
    if (aspectPreset === 'original') return 1;
    const ratio = ASPECT_PRESETS.find((p) => p.key === aspectPreset)?.ratio;
    return ratio && ratio > 0 ? ratio * (postH / Math.max(1, postW)) : null;
  }, [aspectPreset, postW, postH]);

  const stageGeometry = useMemo(() => {
    const maxW = Math.max(1, viewportSize.width - 56);
    const maxH = Math.max(1, viewportSize.height - 48);
    const aspect = postW / Math.max(1, postH);
    let width = maxW;
    let height = width / aspect;
    if (height > maxH) {
      height = maxH;
      width = height * aspect;
    }
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  }, [viewportSize.width, viewportSize.height, postW, postH]);

  const applyPreset = useCallback(
    (preset: AspectPresetKey) => {
      setAspectPreset(preset);
      if (preset === 'free') return;
      if (preset === 'original') return setCrop(FULL_CROP);
      const ratio = ASPECT_PRESETS.find((p) => p.key === preset)?.ratio;
      if (ratio && ratio > 0) setCrop(fitCenteredAspectCrop(ratio * (postH / Math.max(1, postW))));
    },
    [postW, postH],
  );

  const rotateBy = useCallback(
    (delta: 90 | 270) => {
      if (savingMode) return;
      setRotate(((rotate + delta) % 360) as 0 | 90 | 180 | 270);
      // Screen-space identity: Rotate(delta) * Scale(sx, sy) * Rotate(r) === Scale(sy, sx) * Rotate((r + delta) % 360)
      if (flipH !== flipV) {
        setFlipH(flipV);
        setFlipV(flipH);
      }
      setCrop((prev) => {
        if (isFullFrameCrop(prev)) return FULL_CROP;
        return delta === 90
          ? { x: Math.max(0, 1 - (prev.y + prev.height)), y: prev.x, width: prev.height, height: prev.width }
          : { x: prev.y, y: Math.max(0, 1 - (prev.x + prev.width)), width: prev.height, height: prev.width };
      });
      if (aspectPreset === '16:9') setAspectPreset('9:16');
      else if (aspectPreset === '9:16') setAspectPreset('16:9');
      else if (aspectPreset !== 'free' && aspectPreset !== 'original' && aspectPreset !== '1:1') setAspectPreset('free');
    },
    [rotate, flipH, flipV, aspectPreset, savingMode],
  );

  const toggleFlip = useCallback(
    (axis: 'h' | 'v') => {
      if (savingMode) return;
      (axis === 'h' ? setFlipH : setFlipV)((v) => !v);
      setCrop((prev) =>
        isFullFrameCrop(prev)
          ? prev
          : axis === 'h'
            ? { ...prev, x: Math.max(0, 1 - (prev.x + prev.width)) }
            : { ...prev, y: Math.max(0, 1 - (prev.y + prev.height)) },
      );
    },
    [savingMode],
  );

  const resetAll = useCallback(() => {
    if (savingMode) return;
    setRotate(0);
    setFlipH(false);
    setFlipV(false);
    setAspectPreset('free');
    setCrop(FULL_CROP);
  }, [savingMode]);

  const startDrag = (handle: DragHandle, e: React.PointerEvent<HTMLElement>) => {
    if (savingMode || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    stageRef.current?.setPointerCapture?.(e.pointerId);
    dragStateRef.current = { handle, pointerId: e.pointerId, startClientX: e.clientX, startClientY: e.clientY, startCrop: { ...crop } };
  };

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || e.pointerId !== st.pointerId || stageGeometry.width <= 0 || stageGeometry.height <= 0) return;
    const dx = (e.clientX - st.startClientX) / stageGeometry.width;
    const dy = (e.clientY - st.startClientY) / stageGeometry.height;
    const s = st.startCrop;

    if (st.handle === 'move') {
      setCrop({
        x: Math.max(0, Math.min(1 - s.width, s.x + dx)),
        y: Math.max(0, Math.min(1 - s.height, s.y + dy)),
        width: s.width,
        height: s.height,
      });
      return;
    }

    const anchorRight = s.x + s.width;
    const anchorBottom = s.y + s.height;

    if (!lockedNormRatio) {
      const left = st.handle.includes('w') ? Math.max(0, Math.min(anchorRight - MIN_CROP_SPAN, s.x + dx)) : s.x;
      const right = st.handle.includes('e') ? Math.min(1, Math.max(left + MIN_CROP_SPAN, anchorRight + dx)) : anchorRight;
      const top = st.handle.includes('n') ? Math.max(0, Math.min(anchorBottom - MIN_CROP_SPAN, s.y + dy)) : s.y;
      const bottom = st.handle.includes('s') ? Math.min(1, Math.max(top + MIN_CROP_SPAN, anchorBottom + dy)) : anchorBottom;
      setCrop(boundedCrop({ x: left, y: top, width: right - left, height: bottom - top }));
      return;
    }

    const ratio = lockedNormRatio;
    const centerX = s.x + s.width / 2;
    const centerY = s.y + s.height / 2;

    if (st.handle === 'e' || st.handle === 'w') {
      const maxW = Math.min(st.handle === 'e' ? 1 - s.x : anchorRight, 2 * Math.min(centerY, 1 - centerY) * ratio);
      const minW = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN * ratio);
      const newW = Math.min(maxW, Math.max(minW, st.handle === 'e' ? s.width + dx : s.width - dx));
      const newH = newW / ratio;
      setCrop(boundedCrop({
        x: st.handle === 'e' ? s.x : anchorRight - newW,
        y: centerY - newH / 2,
        width: newW,
        height: newH,
      }));
      return;
    }

    if (st.handle === 'n' || st.handle === 's') {
      const maxH = Math.min(st.handle === 's' ? 1 - s.y : anchorBottom, (2 * Math.min(centerX, 1 - centerX)) / ratio);
      const minH = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN / ratio);
      const newH = Math.min(maxH, Math.max(minH, st.handle === 's' ? s.height + dy : s.height - dy));
      const newW = newH * ratio;
      setCrop(boundedCrop({
        x: centerX - newW / 2,
        y: st.handle === 's' ? s.y : anchorBottom - newH,
        width: newW,
        height: newH,
      }));
      return;
    }

    const fromWest = st.handle.includes('w');
    const fromNorth = st.handle.includes('n');
    const capW = Math.min(fromWest ? anchorRight : 1 - s.x, (fromNorth ? anchorBottom : 1 - s.y) * ratio);
    const minW = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN * ratio);
    const rawW = fromWest ? s.width - dx : s.width + dx;
    const rawH = fromNorth ? s.height - dy : s.height + dy;
    const desiredScale = (rawW / Math.max(1e-4, s.width) + rawH / Math.max(1e-4, s.height)) / 2;
    const newW = Math.min(capW, Math.max(minW, s.width * desiredScale));
    const newH = newW / ratio;
    const nx = fromWest ? anchorRight - newW : s.x;
    const ny = fromNorth ? anchorBottom - newH : s.y;
    setCrop(boundedCrop({ x: nx, y: ny, width: newW, height: newH }));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current) {
      stageRef.current?.releasePointerCapture?.(dragStateRef.current.pointerId);
      dragStateRef.current = null;
    }
    e.stopPropagation();
  };

  const normalizedExt = (ext || filename.split('.').pop() || '').toLowerCase();
  const canReplaceInPlace = !hasLivePhoto && IN_PLACE_REPLACE_EXTS.has(normalizedExt);
  const fullCrop = isFullFrameCrop(crop);
  const hasChanges = rotate !== 0 || flipH || flipV || !fullCrop;
  const outPxW = Math.max(1, Math.round(crop.width * postW));
  const outPxH = Math.max(1, Math.round(crop.height * postH));
  const busy = Boolean(savingMode || adjustmentBusy);

  const submitTransform = async (saveMode: 'replace' | 'copy') => {
    if (!hasChanges || busy) return;
    setSavingMode(saveMode);
    try {
      await onApply({ rotate, flipH, flipV, crop: fullCrop ? null : crop, saveMode });
    } finally {
      setSavingMode(null);
    }
  };

  const imgUnrotatedW = swapped ? stageGeometry.height : stageGeometry.width;
  const imgUnrotatedH = swapped ? stageGeometry.width : stageGeometry.height;
  const xPct = crop.x * 100;
  const yPct = crop.y * 100;
  const wPct = crop.width * 100;
  const hPct = crop.height * 100;

  const outsideMasks: React.CSSProperties[] = [
    { left: 0, right: 0, top: 0, height: `${yPct}%` },
    { left: 0, right: 0, bottom: 0, height: `${Math.max(0, 100 - yPct - hPct)}%` },
    { left: 0, top: `${yPct}%`, height: `${hPct}%`, width: `${xPct}%` },
    { right: 0, top: `${yPct}%`, height: `${hPct}%`, width: `${Math.max(0, 100 - xPct - wPct)}%` },
  ];

  const transformActions = [
    { label: '左旋 90°', title: '逆时针旋转 90°', icon: <RotateCcw className="w-3.5 h-3.5" />, active: false, onClick: () => rotateBy(270) },
    { label: '右旋 90°', title: '顺时针旋转 90°', icon: <RotateCw className="w-3.5 h-3.5" />, active: false, onClick: () => rotateBy(90) },
    { label: '水平翻转', title: '水平镜像翻转', icon: <FlipHorizontal2 className="w-3.5 h-3.5" />, active: flipH, onClick: () => toggleFlip('h') },
    { label: '垂直翻转', title: '垂直翻转', icon: <FlipVertical2 className="w-3.5 h-3.5" />, active: flipV, onClick: () => toggleFlip('v') },
  ];

  return (
    <div ref={modalRef} role="dialog" aria-modal="true" aria-label={color ? "调色与增强" : "裁剪与翻转"} tabIndex={-1}
      className="absolute inset-0 z-50 safe-inline bg-zinc-950 flex flex-col select-none overflow-y-auto">
      {adjustments && <div className="shrink-0 flex justify-center gap-2 p-2 text-sm bg-zinc-900 text-white">
        {['裁剪与翻转', '调色与增强'].map((label, i) =>
          <button key={label} type="button" disabled={busy} aria-pressed={color === Boolean(i)}
            className="min-h-10 rounded-lg px-4 aria-pressed:bg-sky-700" onClick={() => setColor(Boolean(i))}>{label}</button>)}
      </div>}
      {adjustments && <div className={color ? 'flex flex-col flex-1 min-h-0' : 'hidden'}>{adjustments}</div>}
      <div className={color ? 'hidden' : 'flex flex-col flex-1 min-h-0'}>
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2.5 border-b border-white/10 bg-zinc-900/90">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="shrink-0 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 flex items-center gap-1 disabled:opacity-40"
          >
            <X className="w-3.5 h-3.5" />
            取消<span className="hidden lg:inline">(Esc)</span>
          </button>
          <div className="text-xs text-zinc-300 truncate">
            <span className="hidden min-[18rem]:inline font-semibold text-white">裁剪与翻转<span className="mx-2 text-zinc-600">·</span></span>
            <span className="font-mono text-sky-300">{outPxW} × {outPxH} px</span>
            {!canReplaceInPlace && (
              <span className="hidden lg:inline ml-2.5 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-[11px] text-amber-200">
                {hasLivePhoto
                  ? '实况照片将另存为新照片，无损保留原实况动静配对'
                  : `${normalizedExt.toUpperCase()} 原片将另存为高画质副本，保留底片原件`}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-1.5 max-lg:[&_button]:px-2 max-[18rem]:[&_svg]:hidden">
          <button
            type="button"
            disabled={!hasChanges || busy}
            onClick={resetAll}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 flex items-center gap-1 disabled:opacity-35"
            title="重置所有旋转、翻转与裁切框"
          >
            <RefreshCcw className="w-3.5 h-3.5" />
            重置
          </button>

          {canReplaceInPlace && (
            <button
              type="button"
              disabled={!hasChanges || busy}
              onClick={() => void submitTransform('copy')}
              className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-100 font-medium flex items-center gap-1.5 disabled:opacity-35"
              title="不改动当前照片，在同相册文件夹生成编辑后的新照片"
            >
              <CopyPlus className="w-3.5 h-3.5" />
              {savingMode === 'copy' ? '另存中...' : '另存为新照片'}
            </button>
          )}
          <button
            type="button"
            disabled={!hasChanges || busy}
            onClick={() => void submitTransform(canReplaceInPlace ? 'replace' : 'copy')}
            className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs text-white font-semibold flex items-center gap-1.5 shadow-sm disabled:opacity-40"
            title={canReplaceInPlace ? '保存修改到当前照片，自动备份最初原图支持随时一键还原' : undefined}
          >
            {canReplaceInPlace ? <Check className="w-3.5 h-3.5" /> : <CopyPlus className="w-3.5 h-3.5" />}
            {canReplaceInPlace
              ? savingMode === 'replace' ? '保存中...' : <>保存修改<span className="hidden lg:inline">（留底原图）</span></>
              : savingMode === 'copy' ? '正在生成新照片...' : '另存为新照片（保留原件）'}
          </button>
        </div>
      </div>

      <div ref={viewportRef} className="flex-1 min-h-36 relative flex items-center justify-center overflow-hidden p-4 touch-none">
        <div
          ref={stageRef}
          onPointerMove={onStagePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="relative shadow-2xl bg-zinc-900 overflow-visible"
          style={{ width: `${stageGeometry.width}px`, height: `${stageGeometry.height}px` }}
        >
          <div className="absolute inset-0 overflow-hidden pointer-events-none">
            <img
              src={imgSrc}
              alt={filename}
              draggable={false}
              onLoad={(e) => {
                const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                if (w > 0 && h > 0) setLoadedDim({ w, h });
              }}
              style={{
                position: 'absolute',
                width: `${imgUnrotatedW}px`,
                height: `${imgUnrotatedH}px`,
                left: `${(stageGeometry.width - imgUnrotatedW) / 2}px`,
                top: `${(stageGeometry.height - imgUnrotatedH) / 2}px`,
                maxWidth: 'none',
                maxHeight: 'none',
                transformOrigin: 'center center',
                transform: `scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1}) rotate(${rotate}deg)`,
              }}
            />
          </div>

          {outsideMasks.map((style, i) => (
            <div key={i} className="absolute bg-black/65 pointer-events-none" style={style} />
          ))}

          <div
            onPointerDown={(e) => startDrag('move', e)}
            className="absolute border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.5)] cursor-move"
            style={{ left: `${xPct}%`, top: `${yPct}%`, width: `${wPct}%`, height: `${hPct}%` }}
          >
            <div className="absolute inset-0 pointer-events-none">
              <div className="absolute top-0 bottom-0 left-1/3 w-px bg-white/40" />
              <div className="absolute top-0 bottom-0 left-2/3 w-px bg-white/40" />
              <div className="absolute left-0 right-0 top-1/3 h-px bg-white/40" />
              <div className="absolute left-0 right-0 top-2/3 h-px bg-white/40" />
            </div>
            {RESIZE_HANDLES.map((h) => (
              <div
                key={h.handle}
                onPointerDown={(e) => startDrag(h.handle, e)}
                className={`absolute flex items-center justify-center touch-none ${h.hitCls}`}
              >
                <span className={`block bg-white rounded-xs shadow border border-zinc-900 pointer-events-none ${h.visCls}`} />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="shrink-0 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] border-t border-white/10 bg-zinc-900/95 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center justify-center gap-1.5 max-lg:[&_button]:px-2">
          <span className="hidden lg:inline text-[11px] text-zinc-400 mr-1">比例:</span>
          {ASPECT_PRESETS.map((preset) => (
            <button
              key={preset.key}
              type="button"
              disabled={busy || (preset.ratio !== null && preset.ratio > 0 &&
                (preset.ratio * postH / postW < 0.01 || preset.ratio * postH / postW > 100))}
              onClick={() => applyPreset(preset.key)}
              aria-pressed={aspectPreset === preset.key}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
                aspectPreset === preset.key ? 'bg-sky-500 text-white' : 'bg-white/10 hover:bg-white/20 text-zinc-300'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-1.5 sm:max-lg:shrink-0">
          {transformActions.map((act) => (
            <button
              key={act.label}
              type="button"
              disabled={busy}
              onClick={act.onClick}
              title={act.title}
              aria-label={act.label}
              className={`px-2.5 py-1.5 min-h-10 min-w-10 rounded-lg flex items-center justify-center gap-1 transition-colors ${
                act.active ? 'bg-indigo-600 text-white' : 'bg-white/10 hover:bg-white/20 text-zinc-200'
              }`}
            >
              {act.icon}
              <span className="hidden min-[26rem]:max-sm:inline lg:inline">{act.label}</span>
            </button>
          ))}
        </div>
      </div>
      </div>
    </div>
  );
};
