import { useEffect, useRef } from 'react';
import { useCatalog, useToasts } from '../../context/CatalogContext';
import { latestTrashUndo, type ToastState } from '../../lib/toastQueue';

function ToastRow({ item, run }: { item: ToastState; run: () => void }) {
  const { setToastPaused } = useCatalog();
  const hovered = useRef(false);
  const focused = useRef(false);
  const sync = () => setToastPaused(item.id, hovered.current || focused.current);
  useEffect(() => () => {
    // The stack moves into the modal's focus trap when the viewer opens.
    if (hovered.current || focused.current) setToastPaused(item.id, false);
  }, [item.id, setToastPaused]);

  return (
    <div role="status" onMouseEnter={() => { hovered.current = true; sync(); }}
      onMouseLeave={() => { hovered.current = false; sync(); }}
      onFocus={() => { focused.current = true; sync(); }} onBlur={() => { focused.current = false; sync(); }}
      className="lumina-popover-in pointer-events-auto flex items-center gap-2.5 max-w-[min(30rem,calc(100vw-1.5rem))] px-4 py-2.5 rounded-2xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 backdrop-blur-md text-xs font-medium shadow-xl leading-snug">
      <span className="line-clamp-2 break-words">{item.message}</span>
      {item.action && <button type="button" onClick={run}
        aria-keyshortcuts={item.action.shortcut === 'trashUndo' ? 'Meta+Z Control+Z' : undefined}
        className="shrink-0 min-h-11 px-3 -my-2 rounded-lg bg-white/15 dark:bg-black/10 hover:bg-white/25 dark:hover:bg-black/20 text-teal-300 dark:text-teal-700 font-semibold">
        {item.action.label}
      </button>}
    </div>
  );
}

export function ToastStack({ allowUndo, viewer = false }: { allowUndo: boolean; viewer?: boolean }) {
  const { dismissToast } = useCatalog();
  const toasts = useToasts();
  const stack = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!allowUndo || !toasts.some(item => item.action?.shortcut === 'trashUndo')) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.altKey || e.shiftKey ||
          !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.isContentEditable || target?.closest('input, textarea, select, [role="textbox"]')) return;
      const dialog = target?.closest('[role="dialog"], dialog');
      if (stack.current?.closest('[inert]') || (dialog && !dialog.contains(stack.current))) return;
      const undo = latestTrashUndo(toasts, performance.now());
      if (!undo) return;
      e.preventDefault();
      dismissToast(undo.id);
      undo.action?.onClick();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toasts, dismissToast, allowUndo]);

  if (!toasts.length) return null;
  return (
    <div ref={stack} className={`pointer-events-none fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] ${viewer ? 'lg:bottom-24' : 'lg:bottom-16'} z-60 flex flex-col items-center gap-2`}>
      {toasts.map(item => <ToastRow key={item.id} item={item} run={() => {
        dismissToast(item.id);
        item.action?.onClick();
      }} />)}
    </div>
  );
}
