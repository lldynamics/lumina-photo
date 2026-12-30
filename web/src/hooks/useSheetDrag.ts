import { useCallback, useEffect, useRef, useState, type TouchEvent } from 'react';
import { observeViewportChanges } from '../lib/viewport';

/** A drag belongs to one bottom sheet and one viewport, never to the docked panel. */
export function useSheetDrag(open: boolean, onDismiss: () => void, dockedWhen = '(min-width: 40rem)') {
  const start = useRef<{ y: number; t: number } | null>(null);
  const [offset, setOffset] = useState(0);
  const cancel = useCallback(() => {
    start.current = null;
    setOffset(0);
  }, []);

  useEffect(() => {
    if (!open) return cancel();
    return observeViewportChanges(cancel);
  }, [open, cancel]);

  const handlers = {
    onTouchStart(event: TouchEvent) {
      if (event.touches.length !== 1 || window.matchMedia(dockedWhen).matches) return cancel();
      start.current = { y: event.touches[0].clientY, t: performance.now() };
    },
    onTouchMove(event: TouchEvent) {
      if (start.current === null) return;
      if (event.touches.length !== 1) return cancel();
      setOffset(Math.max(0, event.touches[0].clientY - start.current.y));
    },
    onTouchEnd(event: TouchEvent) {
      const end = event.changedTouches[0];
      const delta = start.current !== null && end ? end.clientY - start.current.y : 0;
      const elapsed = start.current !== null ? Math.max(1, performance.now() - start.current.t) : 1000;
      const velocity = delta / elapsed;
      const dismiss = start.current !== null && (delta > 75 || (delta > 28 && velocity > 0.45));
      cancel();
      if (dismiss) onDismiss();
    },
    onTouchCancel: cancel,
  };
  return { offset, progress: Math.min(1, offset / 220), handlers };
}
