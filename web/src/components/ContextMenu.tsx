import React, { useEffect, useRef } from 'react';
import { observeViewportChanges } from '../lib/viewport';

export type ContextMenuEntry =
  | {
      type: 'item';
      label: string;
      icon?: React.ReactNode;
      danger?: boolean;
      disabled?: boolean;
      shortcut?: string;
      onClick: () => void;
    }
  | {
      type: 'divider';
    }
  | {
      type: 'custom';
      key: string;
      render: () => React.ReactNode;
    };

interface ContextMenuProps {
  x: number;
  y: number;
  header?: string;
  entries: ContextMenuEntry[];
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  header,
  entries,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    const menu = menuRef.current!;
    (menu.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? menu).focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && (document.activeElement === document.body || menu.contains(document.activeElement))) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [x, y]);

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') { onClose(); return; }
      if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        const controls = Array.from(menuRef.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'));
        if (!controls.length) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const i = controls.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? controls.length - 1
          : (i + (e.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length;
        controls[next].focus({ preventScroll: true });
        controls[next].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    const handleScroll = (e: Event) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        return;
      }
      onClose();
    };
    const stopObserving = observeViewportChanges(onClose);

    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      stopObserving();
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef} role="menu" tabIndex={-1} aria-label={header || "照片操作"}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        // Percentages in translate refer to the menu itself, even after it wraps.
        transform: `translate(
          clamp(8px + env(safe-area-inset-left), ${x}px, 100vw - 100% - 8px - env(safe-area-inset-right)),
          clamp(8px + env(safe-area-inset-top), ${y}px, 100dvh - 100% - 8px - env(safe-area-inset-bottom))
        )`,
      }}
      className="fixed top-0 left-0 z-50 min-w-52 max-w-68 max-h-[calc(100dvh-1rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain py-1.5 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md border border-zinc-200/90 dark:border-zinc-700/80 shadow-2xl text-xs select-none"
    >
      {header && (
        <div className="px-3 py-1.5 text-[11px] font-medium text-zinc-400 truncate border-b border-zinc-100 dark:border-zinc-800 mb-1">
          {header}
        </div>
      )}

      {entries.map((entry, idx) => {
        if (entry.type === 'divider') {
          return (
            <div
              role="separator" key={`div-${idx}`}
              className="my-1 border-t border-zinc-100 dark:border-zinc-800"
            />
          );
        }
        if (entry.type === 'custom') {
          return <div key={entry.key}>{entry.render()}</div>;
        }
        return (
          <button
            key={`${entry.label}-${idx}`}
            type="button"
            role="menuitem" tabIndex={-1} disabled={entry.disabled}
            onClick={() => {
              onClose();
              entry.onClick();
            }}
            className={`w-full px-3 py-2 flex items-center justify-between gap-3 text-left transition-colors disabled:opacity-40 ${
              entry.danger
                ? 'text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50'
                : 'text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            <span className="flex items-center gap-2 min-w-0">
              {entry.icon && <span className="shrink-0">{entry.icon}</span>}
              <span className="truncate">{entry.label}</span>
            </span>
            {entry.shortcut && (
              <span className="text-[10px] text-zinc-400 shrink-0">
                {entry.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
