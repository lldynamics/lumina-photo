import { useCallback, useEffect, useRef, useState, type TouchEvent } from 'react';
import { observeViewportChanges } from '../lib/viewport';

/** A drag belongs to one bottom sheet and one viewport, never to the docked panel. */
export function useSheetDrag(open: boolean, onDismiss: () => void, dockedWhen = '(min-width: 40rem)') {
  const start = useRef<number | null>(null);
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
      start.current = event.touches[0].clientY;
    },
    onTouchMove(event: TouchEvent) {
      if (start.current === null) return;
      if (event.touches.length !== 1) return cancel();
      setOffset(Math.max(0, event.touches[0].clientY - start.current));
    },
    onTouchEnd(event: TouchEvent) {
      const end = event.changedTouches[0];
      const dismiss = start.current !== null && end && end.clientY - start.current > 75;
      cancel();
      if (dismiss) onDismiss();
    },
    onTouchCancel: cancel,
  };
  return { offset, handlers };
}
