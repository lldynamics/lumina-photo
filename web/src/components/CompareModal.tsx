import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2, Heart, Link2, Link2Off, Maximize2, Trash2, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import { api } from '../lib/api';
import { formatBytes, formatCaptureDate, mediaOriginalUrl, mediaThumbLgUrl } from '../lib/format';
import { clampPanOffset, resizePanOffset } from '../lib/mobileOrganize';
import { TrashReview } from './shared/TrashReview';
import type { BatchActionResult, MediaFilterParams, MediaItem } from '../lib/types';
import { observeViewportChanges } from '../lib/viewport';

interface PaneTransform { scale: number; pan: { x: number; y: number } }
function Exposure({ id }: { id: number }) {
  const [value, setValue] = useState('正在读取拍摄参数…');
  useEffect(() => {
    const controller = new AbortController();
    api.getMediaDetail(id, controller.signal).then(detail => {
      if (!controller.signal.aborted) setValue(`快门 ${detail.shutterSpeed || '—'} · ISO ${detail.iso ?? '—'}`);
    }).catch(() => { if (!controller.signal.aborted) setValue('拍摄参数不可用'); });
    return () => controller.abort();
  }, [id]);
  return <div className="text-[11px] text-zinc-300 tabular-nums">{value}</div>;
}

const DEFAULT_PANE: PaneTransform = { scale: 1, pan: { x: 0, y: 0 } };

export const CompareModal: React.FC<{
  open: boolean;
  items: MediaItem[];
  onClose: () => void;
  onChoose: (item: MediaItem) => void;
  onTrashed: (result: BatchActionResult) => void;
  filter: MediaFilterParams;
  reviewBackHandler: React.MutableRefObject<(() => boolean) | null>;
  onToggleFavorite?: (item: MediaItem) => Promise<void>;
  readOnly?: boolean;
}> = ({ open, items, onClose, onChoose, onTrashed, filter, reviewBackHandler, onToggleFavorite, readOnly = false }) => {
  const [original, setOriginal] = useState(false);
  const [failedOriginals, setFailedOriginals] = useState<Set<number>>(new Set());
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [paneTransforms, setPaneTransforms] = useState<Record<number, PaneTransform>>({});
  const [syncPanZoom, setSyncPanZoom] = useState(true);
  const [preferredId, setPreferredId] = useState<number | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const [review, setReview] = useState<MediaItem[] | null>(null);

  const dragRef = useRef({ dragging: false, pointerId: null as number | null, itemId: null as number | null, startX: 0, startY: 0, origX: 0, origY: 0 });
  const pinchRef = useRef<{ itemId: number; startDist: number; startScale: number } | null>(null);
  const paneElRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const syncPanZoomRef = useRef(syncPanZoom);
  syncPanZoomRef.current = syncPanZoom;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  useEffect(() => {
    if (!open) return;
    setOriginal(false); setFailedOriginals(new Set());
    setPreferredId(null); setReview(null); setExcluded(new Set());
    setScale(1); setPan({ x: 0, y: 0 }); setPaneTransforms({}); setSyncPanZoom(true);
  }, [open]);

  const visibleItems = items.slice(0, 4);
  const visibleIdsKey = visibleItems.map((it) => it.id).join(',');

  const getPaneBounds = (itemId?: number): { width: number; height: number } => {
    const el = (itemId !== undefined ? paneElRefs.current.get(itemId) : undefined)
      ?? paneElRefs.current.values().next().value;
    const rect = el?.getBoundingClientRect();
    return {
      width: rect?.width || Math.max(300, window.innerWidth / 2),
      height: rect?.height || Math.max(240, window.innerHeight / 2),
    };
  };

  useEffect(() => {
    if (!open || original || visibleItems.length === 0) return;
    const cancelGesture = () => {
      pinchRef.current = null;
      dragRef.current.dragging = false;
      dragRef.current.pointerId = null;
      dragRef.current.itemId = null;
    };
    const cleanups = [observeViewportChanges(cancelGesture)];
    for (const item of visibleItems) {
      const el = paneElRefs.current.get(item.id);
      if (!el) continue;
      let previous = el.getBoundingClientRect();
      const observer = new ResizeObserver(() => {
        const next = el.getBoundingClientRect();
        if (!next.width || !next.height || (next.width === previous.width && next.height === previous.height)) return;
        const from = previous;
        previous = next;
        cancelGesture();
        if (item === visibleItems[0]) {
          const zoom = scaleRef.current;
          if (zoom > 1) setPan(p => resizePanOffset(p, zoom, from, next));
        }
        if (!syncPanZoomRef.current) {
          setPaneTransforms(prev => {
            const pane = prev[item.id];
            if (!pane || pane.scale <= 1) return prev;
            return { ...prev, [item.id]: { ...pane, pan: resizePanOffset(pane.pan, pane.scale, from, next) } };
          });
        }
      });
      observer.observe(el);
      cleanups.push(() => observer.disconnect());
      const onNativeWheel = (e: WheelEvent) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        const rect = el.getBoundingClientRect();
        const stageW = rect.width || 400;
        const stageH = rect.height || 300;
        if (syncPanZoomRef.current) {
          setScale((prev) => {
            const next = Math.min(5, Math.max(1, Number((prev + delta).toFixed(2))));
            if (next <= 1) setPan({ x: 0, y: 0 });
            else setPan((p) => clampPanOffset(p, next, stageW, stageH));
            return next;
          });
        } else {
          setPaneTransforms((prev) => {
            const cur = prev[item.id] ?? DEFAULT_PANE;
            const nextScale = Math.min(5, Math.max(1, Number((cur.scale + delta).toFixed(2))));
            return {
              ...prev,
              [item.id]: {
                scale: nextScale,
                pan: nextScale <= 1 ? { x: 0, y: 0 } : clampPanOffset(cur.pan, nextScale, stageW, stageH),
              },
            };
          });
        }
      };
      el.addEventListener('wheel', onNativeWheel, { passive: false });
      cleanups.push(() => el.removeEventListener('wheel', onNativeWheel));
    }
    return () => { for (const fn of cleanups) fn(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, visibleIdsKey, original]);

  const modalRef = useModalFocus(open && items.length > 0, onClose);
  if (!open || items.length === 0) return null;

  const preferred = visibleItems.find(item => item.id === preferredId);
  const others = visibleItems.filter(item => item.id !== preferredId);
  const areas = visibleItems.map(it => it.width * it.height);
  const bestPixelArea = Math.max(...areas);
  const uniqueBest = areas.filter(area => area === bestPixelArea).length === 1 && areas.length > 1;

  const patchPane = (id: number, fn: (cur: PaneTransform) => PaneTransform) =>
    setPaneTransforms((prev) => ({ ...prev, [id]: fn(prev[id] ?? DEFAULT_PANE) }));

  const applyGlobalScale = (nextScale: number) => {
    const clamped = Math.min(5, Math.max(1, Number(nextScale.toFixed(2))));
    const bounds = getPaneBounds();
    setScale(clamped);
    if (clamped <= 1) setPan({ x: 0, y: 0 });
    else setPan((prev) => clampPanOffset(prev, clamped, bounds.width, bounds.height));
    if (!syncPanZoom) {
      setPaneTransforms((prev) => Object.fromEntries(visibleItems.map((it) => {
        const b = getPaneBounds(it.id);
        return [
          it.id,
          { scale: clamped, pan: clamped <= 1 ? { x: 0, y: 0 } : clampPanOffset(prev[it.id]?.pan ?? { x: 0, y: 0 }, clamped, b.width, b.height) },
        ];
      })));
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current.dragging = false; dragRef.current.pointerId = null; dragRef.current.itemId = null;
  };

  const anyPaneZoomed = scale > 1 || (!syncPanZoom && visibleItems.some((it) => (paneTransforms[it.id]?.scale ?? 1) > 1));
  const columns = visibleItems.length === 3 ? 'min-[36rem]:grid-cols-3'
    : visibleItems.length === 4 ? 'min-[22rem]:grid-cols-2' : 'min-[32rem]:grid-cols-2';

  return (
    <div ref={modalRef} role="dialog" aria-modal="true" aria-label="照片对比" tabIndex={-1} className="fixed inset-0 safe-inline z-50 bg-black/95 text-white flex flex-col select-none pb-[env(safe-area-inset-bottom)]">
      <div className="px-2 sm:px-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 border-b border-zinc-800 flex shrink-0 items-center justify-between gap-2 flex-wrap bg-zinc-950/90">
        <div className="flex items-center gap-2 shrink-0">
          <button type="button" onClick={onClose} className="p-2.5 rounded-full bg-white/10 hover:bg-white/20 transition-colors" title="关闭 (Esc)" aria-label="关闭照片对比">
            <X className="w-4 h-4" />
          </button>
          <div className="hidden min-[25rem]:block">
            <h2 className="text-sm font-semibold"><span className="hidden md:inline">并排放大</span>对比<span className="hidden md:inline">挑图</span>（{visibleItems.length} 张）</h2>
            <p className="hidden lg:block text-[11px] text-zinc-400">
              {original ? '按原图像素显示，拖动查看细节' : syncPanZoom ? '滚轮或滑块同步放大细节，拖拽平移对比清晰度与表情' : '独立缩放平移已开启：在任意单张画框内滚轮放大或拖拽，互不干扰'}
            </p>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          {visibleItems.some(item => item.mediaType === 'photo') && (
            <button type="button" aria-pressed={original}
              className="min-h-11 rounded-xl border border-zinc-600 px-2 aria-pressed:bg-blue-700"
              onClick={() => {
                setOriginal(!original); setFailedOriginals(new Set());
                setPan({ x: 0, y: 0 }); setPaneTransforms({}); setScale(1);
              }}>100% 原图</button>
          )}
          <button
            type="button"
            aria-label="同步缩放平移"
            aria-pressed={syncPanZoom}
            onClick={() => {
              if (syncPanZoom) {
                setPaneTransforms(Object.fromEntries(visibleItems.map((it) => [it.id, { scale, pan: { ...pan } }])));
                setSyncPanZoom(false);
              } else { setSyncPanZoom(true); }
            }}
            className={`p-2.5 rounded-xl border flex shrink-0 items-center gap-1.5 transition-colors ${syncPanZoom ? 'bg-blue-600/20 border-blue-500/50 text-blue-300' : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'}`}
          >
            {syncPanZoom ? <Link2 className="w-4 h-4" /> : <Link2Off className="w-4 h-4" />}<span className="hidden sm:inline">同步缩放平移</span>
          </button>

          <div hidden={original} className="not-[hidden]:flex min-w-0 items-center gap-1 bg-zinc-900 border border-zinc-800 rounded-xl [&>button]:p-2.5">
            <button type="button" onClick={() => applyGlobalScale(scale - 0.5)} className="rounded hover:bg-zinc-800" aria-label="缩小" title="缩小"><ZoomOut className="w-4 h-4" /></button>
            <input type="range" aria-label="对比缩放比例" min={1} max={5} step={0.1} value={scale} onChange={(e) => applyGlobalScale(Number(e.target.value))} className="w-24 min-w-0 accent-blue-500" />
            <span className="w-8 shrink-0 text-center tabular-nums text-[11px]">{scale.toFixed(1)}x</span>
            <button type="button" onClick={() => applyGlobalScale(scale + 0.5)} className="rounded hover:bg-zinc-800" aria-label="放大" title="放大"><ZoomIn className="w-4 h-4" /></button>
            {anyPaneZoomed && (
              <button type="button" onClick={() => { setScale(1); setPan({ x: 0, y: 0 }); setPaneTransforms({}); }} className="rounded hover:bg-zinc-800 text-blue-400" aria-label="还原 1x" title="还原 1x">
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className={`compare-panes flex-1 grid auto-rows-[minmax(9rem,1fr)] grid-cols-1 ${columns} gap-2 p-2 lg:p-3 min-h-0 overflow-y-auto`}>
        {visibleItems.map((item, idx) => {
          const isHighestRes = uniqueBest && bestPixelArea > 0 && item.width * item.height === bestPixelArea;
          const showOriginal = original && item.mediaType === 'photo' && !failedOriginals.has(item.id);
          const paneState = syncPanZoom ? { scale, pan } : (paneTransforms[item.id] ?? DEFAULT_PANE);

          return (
            <div key={item.id} className={`@container flex flex-col rounded-2xl border bg-zinc-900/70 overflow-hidden ${item.id === preferredId ? 'border-emerald-400 ring-1 ring-emerald-400' : 'border-zinc-800'}`}>
              <div
                ref={(el) => {
                  if (el) paneElRefs.current.set(item.id, el);
                  else paneElRefs.current.delete(item.id);
                }}
                className={`flex-1 relative overflow-hidden [container-type:size] bg-black flex items-center justify-center min-h-0 ${showOriginal || paneState.scale > 1 ? 'touch-none' : 'touch-pan-y'}`}
                onTouchStart={(e) => {
                  if (original) return;
                  if (e.touches.length === 2) {
                    dragRef.current.dragging = false;
                    const dist = Math.max(10, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
                    pinchRef.current = { itemId: item.id, startDist: dist, startScale: paneState.scale };
                  }
                }}
                onTouchMove={(e) => {
                  if (e.touches.length === 2 && pinchRef.current && pinchRef.current.itemId === item.id) {
                    const dist = Math.max(10, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
                    const nextScale = Math.min(5, Math.max(1, Number((pinchRef.current.startScale * (dist / pinchRef.current.startDist)).toFixed(2))));
                    const bounds = getPaneBounds(item.id);
                    if (syncPanZoom) {
                      setScale(nextScale);
                      if (nextScale <= 1) setPan({ x: 0, y: 0 });
                      else setPan((p) => clampPanOffset(p, nextScale, bounds.width, bounds.height));
                    } else {
                      patchPane(item.id, (cur) => ({
                        scale: nextScale,
                        pan: nextScale <= 1 ? { x: 0, y: 0 } : clampPanOffset(cur.pan, nextScale, bounds.width, bounds.height),
                      }));
                    }
                  }
                }}
                onTouchEnd={(e) => { if (e.touches.length < 2) pinchRef.current = null; }}
                onTouchCancel={() => { pinchRef.current = null; }}
                onDoubleClick={() => {
                  if (original) return;
                  if (syncPanZoom) {
                    if (scale > 1) { setScale(1); setPan({ x: 0, y: 0 }); } else setScale(2.5);
                  } else {
                    patchPane(item.id, (cur) => cur.scale > 1 ? DEFAULT_PANE : { scale: 2.5, pan: cur.pan });
                  }
                }}
                onPointerDown={(e) => {
                  if (dragRef.current.dragging || (!showOriginal && paneState.scale <= 1) || e.button !== 0 || pinchRef.current || (e.target as HTMLElement | null)?.closest('button, a')) return;
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                  dragRef.current = { dragging: true, pointerId: e.pointerId, itemId: item.id, startX: e.clientX, startY: e.clientY, origX: paneState.pan.x, origY: paneState.pan.y };
                }}
                onPointerMove={(e) => {
                  if (!dragRef.current.dragging || e.pointerId !== dragRef.current.pointerId || pinchRef.current) return;
                  const bounds = getPaneBounds(item.id);
                  const rawPan = { x: dragRef.current.origX + (e.clientX - dragRef.current.startX), y: dragRef.current.origY + (e.clientY - dragRef.current.startY) };
                  if (showOriginal) {
                    const img = e.currentTarget.querySelector('img');
                    if (!img) return;
                    const limitX = Math.max(0, (img.naturalWidth - bounds.width) / 2);
                    const limitY = Math.max(0, (img.naturalHeight - bounds.height) / 2);
                    const offset = {
                      x: Math.max(-limitX, Math.min(limitX, rawPan.x)),
                      y: Math.max(-limitY, Math.min(limitY, rawPan.y)),
                    };
                    if (syncPanZoom) setPan(offset);
                    else patchPane(item.id, cur => ({ ...cur, pan: offset }));
                  } else if (syncPanZoom) setPan(clampPanOffset(rawPan, scale, bounds.width, bounds.height));
                  else if (dragRef.current.itemId === item.id) {
                    patchPane(item.id, (cur) => ({ ...cur, pan: clampPanOffset(rawPan, cur.scale, bounds.width, bounds.height) }));
                  }
                }}
                onPointerUp={endDrag}
                onPointerCancel={endDrag} onLostPointerCapture={endDrag}
              >
                {showOriginal ? <img
                  src={mediaOriginalUrl(item.id, false, undefined, item.mtimeMs)} alt={item.filename} draggable={false}
                  onError={() => setFailedOriginals(prev => new Set(prev).add(item.id))}
                  style={{ transform: `translate(clamp(min(0px, 50cqw - 50%), ${paneState.pan.x}px, max(0px, 50% - 50cqw)), clamp(min(0px, 50cqh - 50%), ${paneState.pan.y}px, max(0px, 50% - 50cqh)))` }}
                  className="max-w-none max-h-none shrink-0 cursor-grab active:cursor-grabbing"
                /> : <img
                  src={mediaThumbLgUrl(item.id, undefined, item.mtimeMs)} alt={item.filename} draggable={false}
                  style={{ transform: `translate(${paneState.pan.x}px, clamp(min(0px, 50cqh - 50%), ${paneState.pan.y}px, max(0px, 50% - 50cqh))) scale(${paneState.scale})` }}
                  className={`max-w-full max-h-full object-contain transition-transform duration-75 ${paneState.scale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
                />}
                <div className="absolute top-2.5 left-2.5 right-10 flex flex-wrap items-center gap-1.5 pointer-events-none">
                  <span className="px-2 py-0.5 rounded-full bg-black/70 text-[11px] font-medium">#{idx + 1}</span>
                  {original && !showOriginal && <span className="bg-black/80 text-xs">仅预览</span>}
                  {isHighestRes && <span className="px-2 py-0.5 rounded-full bg-emerald-600/90 text-[10px] font-medium">最高像素</span>}
                  {!syncPanZoom && paneState.scale > 1 && <span className="px-2 py-0.5 rounded-full bg-blue-600/80 text-[10px] font-medium tabular-nums">{paneState.scale.toFixed(1)}x</span>}
                </div>
                {onToggleFavorite && !readOnly && (
                  <button type="button" onClick={() => void onToggleFavorite(item)} className="absolute top-2.5 right-2.5 p-1.5 rounded-full bg-black/55 hover:bg-black/80" aria-label={item.isFavorite ? '取消收藏' : '收藏'} title={item.isFavorite ? '取消收藏' : '收藏'}>
                    <Heart className={`w-3.5 h-3.5 ${item.isFavorite ? 'text-rose-500 fill-rose-500' : 'text-white'}`} />
                  </button>
                )}
              </div>

              <div className="px-2 py-2 @sm:px-3.5 border-t border-zinc-800 bg-zinc-900 flex flex-wrap items-center justify-between gap-1 text-xs shrink-0">
                <div className="min-w-0 flex-1 basis-20">
                  <div className="font-medium truncate">{item.filename}</div>
                  <Exposure key={item.mtimeMs} id={item.id} />
                  <div className="text-[11px] text-zinc-400 tabular-nums truncate">{item.width}×{item.height} · {formatBytes(item.fileSize)} · {formatCaptureDate(item)}</div>
                </div>
                {!readOnly && (
                  <div className="flex items-center gap-1.5 shrink-0 @max-[13rem]:[&_svg]:hidden">
                    {visibleItems.length > 1 && (
                      <button
                        type="button" aria-pressed={preferredId === item.id}
                        onClick={() => setPreferredId(preferredId === item.id ? null : item.id)}
                        className={`px-2.5 py-2 rounded-lg text-xs font-medium flex items-center gap-1 ${preferredId === item.id ? 'bg-emerald-700 text-white' : 'bg-white/10 hover:bg-white/20'}`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />{preferredId === item.id ? '已选首选' : '选为首选'}
                      </button>
                    )}
                    {preferredId !== item.id && <button
                      type="button" aria-label="复核这张照片" title="复核这张照片" onClick={() => setReview([item])}
                      className="px-2 py-2 rounded-lg text-xs text-rose-300 hover:bg-rose-900/40 flex items-center gap-1"
                    >
                      <Trash2 className="w-3.5 h-3.5" />待删
                    </button>}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {!readOnly && preferred && (
        <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-4 p-2 border-t border-zinc-800 text-sm">
          <span className="hidden sm:block max-w-xs truncate">首选 · {preferred.filename}</span>
          <button type="button" onClick={() => onChoose(preferred)} className="rounded-xl px-3 min-h-11 bg-emerald-700 hover:bg-emerald-600">选中首选并返回</button>
          <button type="button" onClick={() => setReview(others)} className="rounded-xl px-3 min-h-11 text-rose-300 hover:bg-rose-900/40">复核其余 {others.length} 张待删照片</button>
        </div>
      )}
      {!readOnly && review && <TrashReview items={review} filter={filter} keeper={preferred} initialExclusions={excluded}
        onCancel={unchecked => {
          setExcluded(prev => {
            const next = new Set(prev);
            for (const item of review) {
              if (unchecked.has(item.id)) next.add(item.id); else next.delete(item.id);
            }
            return next;
          });
          setReview(null);
        }}
        backHandler={reviewBackHandler} onApplied={onTrashed} />}
    </div>
  );
};
