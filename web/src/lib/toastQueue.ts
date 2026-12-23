export interface ToastAction {
  label: string;
  shortcut?: 'trashUndo';
  onClick: () => void;
}

export interface ToastState {
  id: number;
  message: string;
  action?: ToastAction;
  expiresAt: number;
  pausedAt?: number;
}

export function enqueueToast(queue: ToastState[], next: ToastState): ToastState[] {
  if (queue.length < 3) return [...queue, next];
  const ordinary = queue.findIndex(item => !item.action);
  if (ordinary < 0 && !next.action) return queue;
  return [...queue.filter((_, index) => index !== Math.max(0, ordinary)), next];
}

export function pauseToast(queue: ToastState[], id: number, pause: boolean, now: number): ToastState[] {
  return queue.map(item => {
    if (item.id !== id || pause === (item.pausedAt !== undefined)) return item;
    if (pause) return { ...item, pausedAt: now };
    return { ...item, expiresAt: item.expiresAt + now - item.pausedAt!, pausedAt: undefined };
  });
}

export function latestTrashUndo(queue: ToastState[], now: number) {
  return [...queue].reverse().find(item =>
    item.action?.shortcut === 'trashUndo' && (item.pausedAt ?? now) < item.expiresAt);
}
