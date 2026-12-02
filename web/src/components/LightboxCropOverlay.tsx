import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
import type { PhotoCropRect, PhotoTransformRequest } from '../lib/types';

const IN_PLACE_REPLACE_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'avif',
  'tif',
  'tiff',
]);

type AspectPresetKey =
  | 'free'
  | 'original'
  | '1:1'
  | '4:3'
  | '3:2'
  | '16:9'
  | '9:16';

const ASPECT_PRESETS: Array<{
  key: AspectPresetKey;
  label: string;
  ratio: number | null;
}> = [
  { key: 'free', label: '自由', ratio: null },
  { key: 'original', label: '原图比例', ratio: -1 },
  { key: '1:1', label: '1:1', ratio: 1 },
  { key: '4:3', label: '4:3', ratio: 4 / 3 },
  { key: '3:2', label: '3:2', ratio: 3 / 2 },
  { key: '16:9', label: '16:9', ratio: 16 / 9 },
  { key: '9:16', label: '9:16', ratio: 9 / 16 },
];

type DragHandle =
  | 'move'
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w';

const MIN_CROP_SPAN = 0.04;

export interface LightboxCropOverlayProps {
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
  const safeRatio = Math.max(0.05, Math.min(20, normRatio));
  if (safeRatio >= 1) {
    const width = 1;
    const height = Math.max(MIN_CROP_SPAN, Math.min(1, 1 / safeRatio));
    return { x: 0, y: (1 - height) / 2, width, height };
  }
  const height = 1;
  const width = Math.max(MIN_CROP_SPAN, Math.min(1, safeRatio));
  return { x: (1 - width) / 2, y: 0, width, height };
}

function isFullFrameCrop(c: PhotoCropRect): boolean {
  return (
    c.x <= 0.0008 &&
    c.y <= 0.0008 &&
    c.width >= 0.9984 &&
    c.height >= 0.9984
  );
}

export const LightboxCropOverlay: React.FC<LightboxCropOverlayProps> = ({
  imgSrc,
  filename,
  naturalWidth,
  naturalHeight,
  ext,
  hasLivePhoto,
  onCancel,
  onApply,
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [loadedDim, setLoadedDim] = useState<{ w: number; h: number } | null>(
    null,
  );

  const [rotate, setRotate] = useState<0 | 90 | 180 | 270>(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const [aspectPreset, setAspectPreset] = useState<AspectPresetKey>('free');
  const [crop, setCrop] = useState<PhotoCropRect>({
    x: 0,
    y: 0,
    width: 1,
    height: 1,
  });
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
    const update = () => {
      setViewportSize({
        width: el.clientWidth,
        height: el.clientHeight,
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const baseW = naturalWidth > 0 ? naturalWidth : (loadedDim?.w ?? 1600);
  const baseH = naturalHeight > 0 ? naturalHeight : (loadedDim?.h ?? 1200);
  const postW = rotate === 90 || rotate === 270 ? baseH : baseW;
  const postH = rotate === 90 || rotate === 270 ? baseW : baseH;

  // Normalized ratio in [0..1]x[0..1] post-rotated space such that (w * postW) / (h * postH) = visualRatio
  const lockedNormRatio = useMemo<number | null>(() => {
    if (aspectPreset === 'free') return null;
    if (aspectPreset === 'original') return 1;
    const found = ASPECT_PRESETS.find((p) => p.key === aspectPreset);
    if (!found || !found.ratio || found.ratio <= 0) return null;
    return found.ratio * (postH / Math.max(1, postW));
  }, [aspectPreset, postW, postH]);

  const stageGeometry = useMemo(() => {
    const maxW = Math.max(120, viewportSize.width - 56);
    const maxH = Math.max(120, viewportSize.height - 48);
    const aspect = Math.max(0.05, postW / Math.max(1, postH));
    let width = maxW;
    let height = width / aspect;
    if (height > maxH) {
      height = maxH;
      width = height * aspect;
    }
    return {
      width: Math.round(width),
      height: Math.round(height),
    };
  }, [viewportSize.width, viewportSize.height, postW, postH]);

  const applyPreset = useCallback(
    (preset: AspectPresetKey) => {
      setAspectPreset(preset);
      if (preset === 'free') return;
      if (preset === 'original') {
        setCrop({ x: 0, y: 0, width: 1, height: 1 });
        return;
      }
      const found = ASPECT_PRESETS.find((p) => p.key === preset);
      if (!found || !found.ratio || found.ratio <= 0) return;
      const normRatio = found.ratio * (postH / Math.max(1, postW));
      setCrop(fitCenteredAspectCrop(normRatio));
    },
    [postW, postH],
  );

  const rotateBy = useCallback(
    (delta: 90 | 270) => {
      if (savingMode) return;
      const nextRot = (((rotate + delta) % 360) as 0 | 90 | 180 | 270);
      // Note: CSS preview applies Scale(flipH, flipV) * Rotate(rotate).
      // To make "Rotate CW / CCW" act in the current visual screen space even if already flipped:
      // Rotating screen space by 90/270 after a single-axis flip swaps flipH <-> flipV or adjusts angle!
      // Specifically: Rotate(delta) * Scale(sx, sy) * Rotate(r):
      // Since Rotate(90) * Scale(sx, sy) = Scale(sy, sx) * Rotate(90) when sx != sy? Wait:
      // Let's verify on (x, y) -> (-y, x) [90 CW]:
      // First Scale(sx, sy): (sx*x, sy*y), then 90 CW: (-sy*y, sx*x).
      // Compare with first 90 CW: (-y, x), then Scale(sy, sx): (-sy*y, sx*x)! YES!
      // When delta is 90 or 270, if flipH !== flipV:
      // Rotate(90) * Scale(-1, 1) = Scale(1, -1) * Rotate(270)! Let's check:
      // LHS on (x,y): Scale(-1,1)->(-x,y) -> 90CW -> (-y, -x).
      // RHS on (x,y): 270CW->(y,-x) -> Scale(1,-1)? Wait: 270CW on (x,y) is (y, -x); Scale(-1,1) on (y,-x) is (-y, -x)!
      // Let's check all 4 cases of (flipH, flipV) under screen-space 90° CW `(u, v) -> (-v, u)`:
      // Current transform T(p) = Scale(sx, sy) * Rotate(r) * p.
      // Let q = Rotate(r) * p = (qx, qy). Current screen point is (sx*qx, sy*qy).
      // Applying 90° CW on screen gives (-sy*qy, sx*qx).
      // Meanwhile Rotate(90) * q = (-qy, qx).
      // To get (-sy*qy, sx*qx) from (-qy, qx), we multiply X by `sy` and Y by `sx`!
      // That means: `Rotate(90) * Scale(sx, sy) * Rotate(r) = Scale(sy, sx) * Rotate(r + 90)`!
      // And for 270° CCW `(u, v) -> (v, -u)`:
      // Applying 270° CCW on (sx*qx, sy*qy) gives (sy*qy, -sx*qx).
      // Meanwhile Rotate(270) * q = (qy, -qx).
      // Multiplying X by `sy` and Y by `sx` gives `(sy*qy, -sx*qx)`!
      // WOW: for BOTH 90° and 270°, `Rotate(delta) * Scale(sx, sy) * Rotate(r) === Scale(sy, sx) * Rotate((r + delta) % 360)`!
      setRotate(nextRot);
      if (flipH !== flipV) {
        setFlipH(flipV);
        setFlipV(flipH);
      }
      setCrop((prev) => {
        if (isFullFrameCrop(prev)) return { x: 0, y: 0, width: 1, height: 1 };
        if (delta === 90) {
          return {
            x: Math.max(0, 1 - (prev.y + prev.height)),
            y: prev.x,
            width: prev.height,
            height: prev.width,
          };
        }
        return {
          x: prev.y,
          y: Math.max(0, 1 - (prev.x + prev.width)),
          width: prev.height,
          height: prev.width,
        };
      });
      if (aspectPreset === '16:9') setAspectPreset('9:16');
      else if (aspectPreset === '9:16') setAspectPreset('16:9');
      else if (aspectPreset !== 'free' && aspectPreset !== 'original' && aspectPreset !== '1:1') {
        setAspectPreset('free');
      }
    },
    [rotate, flipH, flipV, aspectPreset, savingMode],
  );

  const toggleFlipH = useCallback(() => {
    if (savingMode) return;
    setFlipH((v) => !v);
    setCrop((prev) =>
      isFullFrameCrop(prev)
        ? prev
        : {
            ...prev,
            x: Math.max(0, 1 - (prev.x + prev.width)),
          },
    );
  }, [savingMode]);

  const toggleFlipV = useCallback(() => {
    if (savingMode) return;
    setFlipV((v) => !v);
    setCrop((prev) =>
      isFullFrameCrop(prev)
        ? prev
        : {
            ...prev,
            y: Math.max(0, 1 - (prev.y + prev.height)),
          },
    );
  }, [savingMode]);

  const resetAll = useCallback(() => {
    if (savingMode) return;
    setRotate(0);
    setFlipH(false);
    setFlipV(false);
    setAspectPreset('free');
    setCrop({ x: 0, y: 0, width: 1, height: 1 });
  }, [savingMode]);

  const startDrag = (
    handle: DragHandle,
    e: React.PointerEvent<HTMLElement>,
  ) => {
    if (savingMode || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    stageRef.current?.setPointerCapture?.(e.pointerId);
    dragStateRef.current = {
      handle,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCrop: { ...crop },
    };
  };

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || stageGeometry.width <= 0 || stageGeometry.height <= 0) return;
    const dx = (e.clientX - st.startClientX) / stageGeometry.width;
    const dy = (e.clientY - st.startClientY) / stageGeometry.height;
    const s = st.startCrop;

    if (st.handle === 'move') {
      const nx = Math.max(0, Math.min(1 - s.width, s.x + dx));
      const ny = Math.max(0, Math.min(1 - s.height, s.y + dy));
      setCrop({ x: nx, y: ny, width: s.width, height: s.height });
      return;
    }

    if (!lockedNormRatio) {
      let left = s.x;
      let top = s.y;
      let right = s.x + s.width;
      let bottom = s.y + s.height;

      if (st.handle.includes('w')) {
        left = Math.max(0, Math.min(right - MIN_CROP_SPAN, left + dx));
      }
      if (st.handle.includes('e')) {
        right = Math.min(1, Math.max(left + MIN_CROP_SPAN, right + dx));
      }
      if (st.handle.includes('n')) {
        top = Math.max(0, Math.min(bottom - MIN_CROP_SPAN, top + dy));
      }
      if (st.handle.includes('s')) {
        bottom = Math.min(1, Math.max(top + MIN_CROP_SPAN, bottom + dy));
      }

      setCrop({
        x: left,
        y: top,
        width: Math.max(MIN_CROP_SPAN, right - left),
        height: Math.max(MIN_CROP_SPAN, bottom - top),
      });
      return;
    }

    // Aspect-locked resize
    const ratio = lockedNormRatio;
    const anchorRight = s.x + s.width;
    const anchorBottom = s.y + s.height;
    const centerX = s.x + s.width / 2;
    const centerY = s.y + s.height / 2;

    let newW = s.width;
    let newH = s.height;

    if (st.handle === 'e' || st.handle === 'w') {
      const rawW = st.handle === 'e' ? s.width + dx : s.width - dx;
      const maxWByX = st.handle === 'e' ? 1 - s.x : anchorRight;
      const maxHByCenter = 2 * Math.min(centerY, 1 - centerY);
      const maxW = Math.min(maxWByX, maxHByCenter * ratio);
      const minW = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN * ratio);
      newW = Math.max(minW, Math.min(maxW, rawW));
      newH = newW / ratio;
      const nx = st.handle === 'e' ? s.x : anchorRight - newW;
      const ny = Math.max(0, Math.min(1 - newH, centerY - newH / 2));
      setCrop({ x: nx, y: ny, width: newW, height: newH });
      return;
    }

    if (st.handle === 'n' || st.handle === 's') {
      const rawH = st.handle === 's' ? s.height + dy : s.height - dy;
      const maxHByY = st.handle === 's' ? 1 - s.y : anchorBottom;
      const maxWByCenter = 2 * Math.min(centerX, 1 - centerX);
      const maxH = Math.min(maxHByY, maxWByCenter / ratio);
      const minH = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN / ratio);
      newH = Math.max(minH, Math.min(maxH, rawH));
      newW = newH * ratio;
      const ny = st.handle === 's' ? s.y : anchorBottom - newH;
      const nx = Math.max(0, Math.min(1 - newW, centerX - newW / 2));
      setCrop({ x: nx, y: ny, width: newW, height: newH });
      return;
    }

    // Corner handles: nw, ne, se, sw
    const fromWest = st.handle.includes('w');
    const fromNorth = st.handle.includes('n');
    const maxW = fromWest ? anchorRight : 1 - s.x;
    const maxH = fromNorth ? anchorBottom : 1 - s.y;
    const rawW = fromWest ? s.width - dx : s.width + dx;
    const rawH = fromNorth ? s.height - dy : s.height + dy;
    const desiredScale =
      (rawW / Math.max(1e-4, s.width) + rawH / Math.max(1e-4, s.height)) / 2;
    const capW = Math.min(maxW, maxH * ratio);
    const minW = Math.max(MIN_CROP_SPAN, MIN_CROP_SPAN * ratio);
    newW = Math.max(minW, Math.min(capW, s.width * desiredScale));
    newH = newW / ratio;
    const nx = fromWest ? anchorRight - newW : s.x;
    const ny = fromNorth ? anchorBottom - newH : s.y;
    setCrop({
      x: Math.max(0, Math.min(1 - newW, nx)),
      y: Math.max(0, Math.min(1 - newH, ny)),
      width: newW,
      height: newH,
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current) {
      stageRef.current?.releasePointerCapture?.(dragStateRef.current.pointerId);
      dragStateRef.current = null;
    }
    e.stopPropagation();
  };

  const normalizedExt = (
    ext ||
    filename.split('.').pop() ||
    ''
  ).toLowerCase();
  const canReplaceInPlace =
    !hasLivePhoto && IN_PLACE_REPLACE_EXTS.has(normalizedExt);

  const fullCrop = isFullFrameCrop(crop);
  const hasChanges = rotate !== 0 || flipH || flipV || !fullCrop;

  const outPxW = Math.max(1, Math.round(crop.width * postW));
  const outPxH = Math.max(1, Math.round(crop.height * postH));

  const submitTransform = async (saveMode: 'replace' | 'copy') => {
    if (!hasChanges || savingMode) return;
    setSavingMode(saveMode);
    try {
      await onApply({
        rotate,
        flipH,
        flipV,
        crop: fullCrop ? null : crop,
        saveMode,
      });
    } finally {
      setSavingMode(null);
    }
  };

  const imgUnrotatedW =
    rotate === 90 || rotate === 270
      ? stageGeometry.height
      : stageGeometry.width;
  const imgUnrotatedH =
    rotate === 90 || rotate === 270
      ? stageGeometry.width
      : stageGeometry.height;

  return (
    <div className="absolute inset-0 z-30 bg-zinc-950/95 flex flex-col select-none">
      {/* Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-white/10 bg-zinc-900/90">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            disabled={Boolean(savingMode)}
            onClick={onCancel}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 flex items-center gap-1 disabled:opacity-40"
          >
            <X className="w-3.5 h-3.5" />
            取消 (Esc)
          </button>
          <div className="text-xs text-zinc-300 truncate">
            <span className="font-semibold text-white">裁剪与翻转</span>
            <span className="mx-2 text-zinc-600">·</span>
            <span className="font-mono text-sky-300">
              {outPxW} × {outPxH} px
            </span>
            {!canReplaceInPlace && (
              <span className="hidden md:inline ml-2.5 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-[11px] text-amber-200">
                {hasLivePhoto
                  ? '实况照片将另存为新照片，无损保留原实况动静配对'
                  : `${normalizedExt.toUpperCase()} 原片将另存为高画质副本，保留底片原件`}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!hasChanges || Boolean(savingMode)}
            onClick={resetAll}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 flex items-center gap-1 disabled:opacity-35"
            title="重置所有旋转、翻转与裁切框"
          >
            <RefreshCcw className="w-3.5 h-3.5" />
            重置
          </button>

          {canReplaceInPlace ? (
            <>
              <button
                type="button"
                disabled={!hasChanges || Boolean(savingMode)}
                onClick={() => void submitTransform('copy')}
                className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-100 font-medium flex items-center gap-1.5 disabled:opacity-35"
                title="不改动当前照片，在同相册文件夹生成编辑后的新照片"
              >
                <CopyPlus className="w-3.5 h-3.5" />
                {savingMode === 'copy' ? '另存中...' : '另存为新照片'}
              </button>
              <button
                type="button"
                disabled={!hasChanges || Boolean(savingMode)}
                onClick={() => void submitTransform('replace')}
                className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs text-white font-semibold flex items-center gap-1.5 shadow-sm disabled:opacity-40"
                title="保存修改到当前照片，自动备份最初原图支持随时一键还原"
              >
                <Check className="w-3.5 h-3.5" />
                {savingMode === 'replace'
                  ? '保存中...'
                  : '保存修改（留底原图）'}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!hasChanges || Boolean(savingMode)}
              onClick={() => void submitTransform('copy')}
              className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs text-white font-semibold flex items-center gap-1.5 shadow-sm disabled:opacity-40"
            >
              <CopyPlus className="w-3.5 h-3.5" />
              {savingMode === 'copy'
                ? '正在生成新照片...'
                : '另存为新照片（保留原件）'}
            </button>
          )}
        </div>
      </div>

      {/* Interactive Crop Stage */}
      <div
        ref={viewportRef}
        className="flex-1 relative flex items-center justify-center overflow-hidden p-4 touch-none"
      >
        <div
          ref={stageRef}
          onPointerMove={onStagePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="relative shadow-2xl bg-zinc-900 overflow-visible"
          style={{
            width: `${stageGeometry.width}px`,
            height: `${stageGeometry.height}px`,
          }}
        >
          {/* Transformed Image Layer */}
          <div className="absolute inset-0 overflow-hidden pointer-events-none">
            <img
              src={imgSrc}
              alt={filename}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setLoadedDim({ w: img.naturalWidth, h: img.naturalHeight });
                }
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

          {/* Outside Darkened Masks (Top, Bottom, Left, Right) */}
          <div
            className="absolute left-0 right-0 top-0 bg-black/65 pointer-events-none"
            style={{ height: `${crop.y * 100}%` }}
          />
          <div
            className="absolute left-0 right-0 bottom-0 bg-black/65 pointer-events-none"
            style={{ height: `${Math.max(0, (1 - crop.y - crop.height) * 100)}%` }}
          />
          <div
            className="absolute left-0 bg-black/65 pointer-events-none"
            style={{
              top: `${crop.y * 100}%`,
              height: `${crop.height * 100}%`,
              width: `${crop.x * 100}%`,
            }}
          />
          <div
            className="absolute right-0 bg-black/65 pointer-events-none"
            style={{
              top: `${crop.y * 100}%`,
              height: `${crop.height * 100}%`,
              width: `${Math.max(0, (1 - crop.x - crop.width) * 100)}%`,
            }}
          />

          {/* Interactive Crop Window */}
          <div
            onPointerDown={(e) => startDrag('move', e)}
            className="absolute border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.5)] cursor-move"
            style={{
              left: `${crop.x * 100}%`,
              top: `${crop.y * 100}%`,
              width: `${crop.width * 100}%`,
              height: `${crop.height * 100}%`,
            }}
          >
            {/* Rule-of-Thirds 3x3 Grid */}
            <div className="absolute inset-0 pointer-events-none">
              <div className="absolute top-0 bottom-0 left-1/3 w-px bg-white/40" />
              <div className="absolute top-0 bottom-0 left-2/3 w-px bg-white/40" />
              <div className="absolute left-0 right-0 top-1/3 h-px bg-white/40" />
              <div className="absolute left-0 right-0 top-2/3 h-px bg-white/40" />
            </div>

            {/* 8 Resize Handles */}
            <div
              onPointerDown={(e) => startDrag('nw', e)}
              className="absolute -left-2 -top-2 w-4 h-4 bg-white rounded-xs shadow border border-zinc-900 cursor-nwse-resize"
            />
            <div
              onPointerDown={(e) => startDrag('ne', e)}
              className="absolute -right-2 -top-2 w-4 h-4 bg-white rounded-xs shadow border border-zinc-900 cursor-nesw-resize"
            />
            <div
              onPointerDown={(e) => startDrag('se', e)}
              className="absolute -right-2 -bottom-2 w-4 h-4 bg-white rounded-xs shadow border border-zinc-900 cursor-nwse-resize"
            />
            <div
              onPointerDown={(e) => startDrag('sw', e)}
              className="absolute -left-2 -bottom-2 w-4 h-4 bg-white rounded-xs shadow border border-zinc-900 cursor-nesw-resize"
            />
            <div
              onPointerDown={(e) => startDrag('n', e)}
              className="absolute left-1/2 -translate-x-1/2 -top-1.5 w-6 h-3 bg-white rounded-xs shadow border border-zinc-900 cursor-ns-resize"
            />
            <div
              onPointerDown={(e) => startDrag('s', e)}
              className="absolute left-1/2 -translate-x-1/2 -bottom-1.5 w-6 h-3 bg-white rounded-xs shadow border border-zinc-900 cursor-ns-resize"
            />
            <div
              onPointerDown={(e) => startDrag('w', e)}
              className="absolute top-1/2 -translate-y-1/2 -left-1.5 w-3 h-6 bg-white rounded-xs shadow border border-zinc-900 cursor-ew-resize"
            />
            <div
              onPointerDown={(e) => startDrag('e', e)}
              className="absolute top-1/2 -translate-y-1/2 -right-1.5 w-3 h-6 bg-white rounded-xs shadow border border-zinc-900 cursor-ew-resize"
            />
          </div>
        </div>
      </div>

      {/* Bottom Aspect Ratio & Transform Controls */}
      <div className="px-4 py-3 border-t border-white/10 bg-zinc-900/95 flex flex-col sm:flex-row items-center justify-between gap-2.5 text-xs">
        {/* Aspect Ratio Presets */}
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          <span className="text-[11px] text-zinc-400 mr-1">比例:</span>
          {ASPECT_PRESETS.map((preset) => (
            <button
              key={preset.key}
              type="button"
              disabled={Boolean(savingMode)}
              onClick={() => applyPreset(preset.key)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
                aspectPreset === preset.key
                  ? 'bg-sky-500 text-white'
                  : 'bg-white/10 hover:bg-white/20 text-zinc-300'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {/* Rotate & Flip Controls */}
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          <button
            type="button"
            disabled={Boolean(savingMode)}
            onClick={() => rotateBy(270)}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 flex items-center gap-1"
            title="逆时针旋转 90°"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>左旋 90°</span>
          </button>
          <button
            type="button"
            disabled={Boolean(savingMode)}
            onClick={() => rotateBy(90)}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 flex items-center gap-1"
            title="顺时针旋转 90°"
          >
            <RotateCw className="w-3.5 h-3.5" />
            <span>右旋 90°</span>
          </button>
          <button
            type="button"
            disabled={Boolean(savingMode)}
            onClick={toggleFlipH}
            className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1 transition-colors ${
              flipH
                ? 'bg-indigo-600 text-white'
                : 'bg-white/10 hover:bg-white/20 text-zinc-200'
            }`}
            title="水平镜像翻转"
          >
            <FlipHorizontal2 className="w-3.5 h-3.5" />
            <span>水平翻转</span>
          </button>
          <button
            type="button"
            disabled={Boolean(savingMode)}
            onClick={toggleFlipV}
            className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1 transition-colors ${
              flipV
                ? 'bg-indigo-600 text-white'
                : 'bg-white/10 hover:bg-white/20 text-zinc-200'
            }`}
            title="垂直翻转"
          >
            <FlipVertical2 className="w-3.5 h-3.5" />
            <span>垂直翻转</span>
          </button>
        </div>
      </div>
    </div>
  );
};
