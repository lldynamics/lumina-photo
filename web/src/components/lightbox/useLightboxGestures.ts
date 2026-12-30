import React, { useCallback, useEffect, useRef, useState } from 'react';
import { clampPanOffset, computeFocalZoomPan, isDoubleTap } from '../../lib/mobileOrganize';
import { observeViewportChanges } from '../../lib/viewport';

function touchDistance(t1: React.Touch, t2: React.Touch): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

function touchMidpoint(t1: React.Touch, t2: React.Touch): { x: number; y: number } {
  return { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
}

interface GestureOptions {
  currentId: number;
  currentIndex: number;
  itemCount: number;
  isPhoto: boolean;
  hasLivePhoto: boolean;
  canInspect: boolean;
  infoOpen: boolean;
  cropModeOpen: boolean;
  playingLive: boolean;
  setChromeHidden: React.Dispatch<React.SetStateAction<boolean>>;
  setPlayingLive: (playing: boolean) => void;
  setLiveTranscode: (transcode: boolean) => void;
  setInfoOpen: (open: boolean) => void;
  onClose: () => void;
  goNext: () => void;
  goPrev: () => void;
}

export function useLightboxGestures({
  currentId,
  currentIndex,
  itemCount,
  isPhoto,
  hasLivePhoto,
  canInspect,
  infoOpen,
  cropModeOpen,
  playingLive,
  setChromeHidden,
  setPlayingLive,
  setLiveTranscode,
  setInfoOpen,
  onClose,
  goNext,
  goPrev,
}: GestureOptions) {
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    dragging: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const pinchRef = useRef<{
    startDist: number;
    startScale: number;
    startPan: { x: number; y: number };
    startMidOffsetX: number;
    startMidOffsetY: number;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const touchPointerRef = useRef(false);
  const singleTapTimerRef = useRef<number | null>(null);
  const liveLongPressRef = useRef<number | null>(null);
  const [dismissDragY, setDismissDragY] = useState(0);
  const [swipeOffsetX, setSwipeOffsetX] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const cropModeOpenRef = useRef(cropModeOpen);
  cropModeOpenRef.current = cropModeOpen;
  const isCurrentPhotoRef = useRef(isPhoto);
  isCurrentPhotoRef.current = isPhoto;
  const clearLiveLongPress = useCallback(() => {
    if (liveLongPressRef.current !== null) {
      window.clearTimeout(liveLongPressRef.current);
      liveLongPressRef.current = null;
    }
  }, []);

  const resetZoom = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    setScale((s) => {
      const next = Math.min(5, Math.max(1, s + delta));
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      } else {
        const rect = stageRef.current?.getBoundingClientRect();
        const stageW = rect?.width ?? window.innerWidth;
        const stageH = rect?.height ?? window.innerHeight;
        setPan((prev) => clampPanOffset(prev, next, stageW, stageH));
      }
      return next;
    });
  }, []);

  const clearSingleTapTimer = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearLiveLongPress();
      clearSingleTapTimer();
    },
    [clearLiveLongPress, clearSingleTapTimer],
  );

  const cancelGesture = useCallback(() => {
    clearLiveLongPress();
    clearSingleTapTimer();
    lastTapRef.current = null;
    swipeStartRef.current = null;
    zoomTouchStartRef.current = null;
    pinchRef.current = null;
    dragRef.current.dragging = false;
    dragRef.current.pointerId = null;
    setDismissDragY(0);
    setSwipeOffsetX(0);
  }, [clearLiveLongPress, clearSingleTapTimer]);

  useEffect(() => observeViewportChanges(cancelGesture), [cancelGesture]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (cropModeOpenRef.current || !isCurrentPhotoRef.current) return;
      if (e.ctrlKey || e.metaKey || scaleRef.current > 1 || e.altKey) {
        e.preventDefault();
        adjustZoom(e.deltaY < 0 ? 0.25 : -0.25);
      }
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, [currentId, adjustZoom]);

  const handleTapZoomCheck = (touch: React.Touch, target: EventTarget | null) => {
    if (!isPhoto || (target as HTMLElement | null)?.closest('button, a, video, input, select'))
      return;
    const nowTap = { time: Date.now(), x: touch.clientX, y: touch.clientY };
    if (isDoubleTap(lastTapRef.current, nowTap)) {
      clearSingleTapTimer();
      lastTapRef.current = null;
      if (scale > 1) {
        resetZoom();
      } else {
        const rect = stageRef.current?.getBoundingClientRect();
        const stageW = rect?.width ?? window.innerWidth;
        const stageH = rect?.height ?? window.innerHeight;
        const focalOffsetX = rect ? touch.clientX - (rect.left + rect.width / 2) : 0;
        const focalOffsetY = rect ? touch.clientY - (rect.top + rect.height / 2) : 0;
        const nextScale = 2.2;
        setScale(nextScale);
        setPan(
          computeFocalZoomPan({
            prevScale: 1,
            nextScale,
            prevPan: { x: 0, y: 0 },
            focalOffsetX,
            focalOffsetY,
            stageWidth: stageW,
            stageHeight: stageH,
          }),
        );
      }
    } else {
      lastTapRef.current = nowTap;
      clearSingleTapTimer();
      if (scale === 1 && !infoOpen && !cropModeOpen) {
        singleTapTimerRef.current = window.setTimeout(() => {
          singleTapTimerRef.current = null;
          setChromeHidden((v) => !v);
        }, 260);
      }
    }
  };

  const endPanDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current.dragging = false;
    dragRef.current.pointerId = null;
  };

  const handlers: React.DOMAttributes<HTMLDivElement> = {
    onTouchStart: (e) => {
      const targetEl =
        e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
      if (targetEl?.closest('video, input, button, a, select, textarea, [role="slider"]')) {
        cancelGesture();
        return;
      }
      if (cropModeOpen) return;
      clearLiveLongPress();
      if (e.touches.length === 2 && isPhoto) {
        clearSingleTapTimer();
        swipeStartRef.current = null;
        zoomTouchStartRef.current = null;
        setDismissDragY(0);
        setSwipeOffsetX(0);
        dragRef.current.dragging = false;
        const rect = stageRef.current?.getBoundingClientRect();
        const mid = touchMidpoint(e.touches[0], e.touches[1]);
        pinchRef.current = {
          startDist: Math.max(10, touchDistance(e.touches[0], e.touches[1])),
          startScale: scale,
          startPan: { ...pan },
          startMidOffsetX: rect ? mid.x - (rect.left + rect.width / 2) : 0,
          startMidOffsetY: rect ? mid.y - (rect.top + rect.height / 2) : 0,
        };
      } else if (e.touches.length === 1) {
        const t = e.touches[0];
        if (scale === 1) {
          zoomTouchStartRef.current = null;
          swipeStartRef.current = { x: t.clientX, y: t.clientY };
          if (isPhoto && hasLivePhoto && !playingLive) {
            liveLongPressRef.current = window.setTimeout(() => {
              liveLongPressRef.current = null;
              setLiveTranscode(false);
              setPlayingLive(true);
            }, 380);
          }
        } else {
          zoomTouchStartRef.current = { x: t.clientX, y: t.clientY };
        }
      }
    },
    onTouchMove: (e) => {
      if (cropModeOpen) return;
      if (e.touches.length === 2 && pinchRef.current && isPhoto) {
        const pr = pinchRef.current;
        const nextScale = Math.min(
          5,
          Math.max(1, pr.startScale * (touchDistance(e.touches[0], e.touches[1]) / pr.startDist)),
        );
        const rect = stageRef.current?.getBoundingClientRect();
        const stageW = rect?.width ?? window.innerWidth;
        const stageH = rect?.height ?? window.innerHeight;
        const mid = touchMidpoint(e.touches[0], e.touches[1]);
        const curMidX = rect ? mid.x - (rect.left + rect.width / 2) : 0;
        const curMidY = rect ? mid.y - (rect.top + rect.height / 2) : 0;
        const anchored = computeFocalZoomPan({
          prevScale: pr.startScale,
          nextScale,
          prevPan: pr.startPan,
          focalOffsetX: pr.startMidOffsetX,
          focalOffsetY: pr.startMidOffsetY,
          stageWidth: stageW,
          stageHeight: stageH,
        });
        const shifted = clampPanOffset(
          {
            x: anchored.x + (curMidX - pr.startMidOffsetX),
            y: anchored.y + (curMidY - pr.startMidOffsetY),
          },
          nextScale,
          stageW,
          stageH,
        );
        setScale(nextScale);
        setPan(shifted);
        return;
      }
      if (e.touches.length === 1 && swipeStartRef.current && scale === 1) {
        const dx = e.touches[0].clientX - swipeStartRef.current.x;
        const dy = e.touches[0].clientY - swipeStartRef.current.y;
        if (Math.hypot(dx, dy) > 10) {
          clearLiveLongPress();
          clearSingleTapTimer();
        }
        if (!infoOpen && dy > 14 && dy > Math.abs(dx) * 1.25) {
          setDismissDragY(Math.min(240, dy));
          if (swipeOffsetX !== 0) setSwipeOffsetX(0);
        } else if (canInspect && !infoOpen && dy < -14 && Math.abs(dy) > Math.abs(dx) * 1.25) {
          setDismissDragY(Math.max(-44, dy * 0.35));
          if (swipeOffsetX !== 0) setSwipeOffsetX(0);
        } else if (!infoOpen && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          const atEdge = (dx > 0 && currentIndex <= 0) || (dx < 0 && currentIndex >= itemCount - 1);
          const damped = atEdge ? dx * 0.28 : dx;
          setSwipeOffsetX(Math.max(-220, Math.min(220, damped)));
          if (dismissDragY !== 0) setDismissDragY(0);
        } else {
          if (dismissDragY !== 0) setDismissDragY(0);
          if (swipeOffsetX !== 0) setSwipeOffsetX(0);
        }
      }
    },
    onTouchEnd: (e) => {
      clearLiveLongPress();
      if (e.touches.length < 2) pinchRef.current = null;
      if (cropModeOpen) {
        setDismissDragY(0);
        setSwipeOffsetX(0);
        return;
      }
      const touch = e.changedTouches[0];
      if (!touch) {
        setDismissDragY(0);
        setSwipeOffsetX(0);
        return;
      }
      if (swipeStartRef.current && scale === 1) {
        const dx = touch.clientX - swipeStartRef.current.x;
        const dy = touch.clientY - swipeStartRef.current.y;
        swipeStartRef.current = null;
        setDismissDragY(0);
        setSwipeOffsetX(0);
        if (!infoOpen && dy > 95 && dy > Math.abs(dx) * 1.35) return onClose();
        if (canInspect && !infoOpen && dy < -75 && Math.abs(dy) > Math.abs(dx) * 1.35) {
          lastTapRef.current = null;
          clearSingleTapTimer();
          setInfoOpen(true);
          return;
        }
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          lastTapRef.current = null;
          clearSingleTapTimer();
          return dx > 0 ? goPrev() : goNext();
        }
        if (Math.hypot(dx, dy) < 12) handleTapZoomCheck(touch, e.target);
      } else if (scale > 1 && e.touches.length === 0) {
        const startPos = zoomTouchStartRef.current;
        zoomTouchStartRef.current = null;
        if (startPos && Math.hypot(touch.clientX - startPos.x, touch.clientY - startPos.y) < 12) {
          handleTapZoomCheck(touch, e.target);
        } else {
          lastTapRef.current = null;
        }
      }
    },
    onTouchCancel: cancelGesture,
    onDoubleClick: (e) => {
      // Zoomed drags capture the pointer here. Touch double taps already zoom in onTouchEnd.
      if (touchPointerRef.current || cropModeOpen || !isPhoto) return;
      const targetEl =
        e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
      if (targetEl?.closest('button, a, video, input, select')) return;
      if (scale > 1) resetZoom();
      else setScale(2);
    },
    onPointerDown: (e) => {
      touchPointerRef.current = e.pointerType === 'touch';
      if (
        dragRef.current.dragging ||
        cropModeOpen ||
        scale <= 1 ||
        e.button !== 0 ||
        pinchRef.current
      )
        return;
      if ((e.target as HTMLElement | null)?.closest('button, a, input, select, video')) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragRef.current = {
        dragging: true,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origX: pan.x,
        origY: pan.y,
      };
    },
    onPointerMove: (e) => {
      if (
        !dragRef.current.dragging ||
        e.pointerId !== dragRef.current.pointerId ||
        pinchRef.current
      )
        return;
      const maxX = Math.max(
        0,
        ((scale - 1) * (stageRef.current?.clientWidth ?? window.innerWidth)) / 2,
      );
      const maxY = Math.max(
        0,
        ((scale - 1) * (stageRef.current?.clientHeight ?? window.innerHeight)) / 2,
      );
      setPan({
        x: Math.max(
          -maxX,
          Math.min(maxX, dragRef.current.origX + (e.clientX - dragRef.current.startX)),
        ),
        y: Math.max(
          -maxY,
          Math.min(maxY, dragRef.current.origY + (e.clientY - dragRef.current.startY)),
        ),
      });
    },
    onPointerUp: endPanDrag,
    onPointerCancel: endPanDrag,
    onLostPointerCapture: endPanDrag,
  };

  return {
    handlers,
    stageRef,
    scale,
    scaleRef,
    setScale,
    pan,
    setPan,
    adjustZoom,
    resetZoom,
    cancelGesture,
    swipeOffsetX,
    dismissDragY,
    manipulating: dragRef.current.dragging || Boolean(pinchRef.current),
  };
}
