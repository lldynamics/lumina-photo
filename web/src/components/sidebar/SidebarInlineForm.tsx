import React, { useLayoutEffect, useRef, useState } from 'react';
import { Ellipsis, X } from 'lucide-react';
import { useModalFocus } from '../../hooks/useModalFocus';

const ACCENT_BORDER_CLASS: Record<'blue' | 'indigo' | 'emerald', string> = {
  blue: 'border-[var(--lumina-accent)]',
  indigo: 'border-indigo-400',
  emerald: 'border-emerald-400',
};

interface SidebarInlineFormProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onCancel: () => void;
  placeholder?: string;
  accent: 'blue' | 'indigo' | 'emerald';
  className?: string;
  inputClassName?: string;
  style?: React.CSSProperties;
}

const CloseMenu = React.createContext<() => void>(() => {});

export const SidebarMenu: React.FC<{ name: string; children: React.ReactNode }> = ({ name, children }) => {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const panel = useModalFocus(open, close);
  useLayoutEffect(() => {
    const target = trigger.current;
    const menu = panel.current;
    if (!open || !target || !menu) return;
    const bounds = target.getBoundingClientRect();
    const padding = 8;
    const left = Math.min(bounds.right, window.innerWidth - menu.offsetWidth - padding);
    const top = bounds.bottom + menu.offsetHeight + padding <= window.innerHeight
      ? bounds.bottom : Math.max(padding, bounds.top - menu.offsetHeight);
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(padding, left)}px`;
    const outside = (e: Event) => {
      if (e.target instanceof Node && (menu.contains(e.target) || target.contains(e.target))) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', outside);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', outside);
    };
  }, [open, panel]);
  return (
    <div className="shrink-0" onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
      <button ref={trigger} type="button" title={`${name} · 更多操作`} aria-label={`${name} · 更多操作`}
        aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}
        className="size-8 [@media(hover:none)]:size-10 grid place-items-center rounded-lg text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-[var(--lumina-accent)]">
        <Ellipsis className="size-4" />
      </button>
      {open && <div ref={panel} role="dialog" tabIndex={-1} aria-label={`${name}的操作`}
        className="lumina-popover-in fixed z-[65] max-h-[calc(100dvh-1rem)] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-1.5 rounded-2xl bg-[var(--lumina-surface)]/95 backdrop-blur-xl text-zinc-800 dark:text-zinc-100 font-normal shadow-xl border border-[var(--lumina-border)]"
        onKeyDown={e => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          const buttons = Array.from(e.currentTarget.querySelectorAll('button:not([disabled])')) as HTMLButtonElement[];
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
            : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }}>
        <div className="text-xs px-3 py-2 truncate text-zinc-600 dark:text-zinc-400" title={name}>{name}</div>
        <CloseMenu.Provider value={close}>{children}</CloseMenu.Provider>
      </div>}
    </div>
  );
};

const ACTION_TONE_CLS = {
  default: 'hover:bg-zinc-100 dark:hover:bg-zinc-800',
  danger: 'mt-1 border-t border-zinc-200 dark:border-zinc-700 hover:bg-rose-50 dark:hover:bg-rose-900/40 text-rose-700 dark:text-rose-300',
  amber: 'hover:bg-amber-50 dark:hover:bg-amber-900/40 text-amber-800 dark:text-amber-300',
} as const;

export const SidebarActionButton: React.FC<{
  title: string;
  onClick: () => void;
  tone?: keyof typeof ACTION_TONE_CLS;
  children: React.ReactNode;
}> = ({ title, onClick, tone = 'default', children }) => {
  const close = React.useContext(CloseMenu);
  return (
    <button type="button" onClick={() => { close(); onClick(); }}
      className={`w-full min-h-10 [@media(hover:none)]:min-h-11 rounded-lg px-3 flex items-center gap-2.5 text-left text-sm [&_svg]:size-4 [&_svg]:shrink-0 ${ACTION_TONE_CLS[tone]}`}>
      {children}{title}
    </button>
  );
};

export const SidebarInlineForm: React.FC<SidebarInlineFormProps> = ({
  value,
  onChange,
  onSubmit,
  onCancel,
  placeholder,
  accent,
  className = 'flex items-center gap-1 py-1 pr-2',
  inputClassName = 'w-full text-xs px-2 py-1 rounded border',
  style,
}) => (
  <form onSubmit={onSubmit} className={className} style={style}>
    <input
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
      aria-label={placeholder || "名称"}
      placeholder={placeholder}
      className={`${inputClassName} min-w-0 ${ACCENT_BORDER_CLASS[accent]} bg-white dark:bg-zinc-900 outline-none`}
    />
    <button
      type="button"
      onClick={onCancel}
      aria-label="取消编辑"
      className="text-zinc-400 hover:text-zinc-600 p-1.5"
    >
      <X className="w-3.5 h-3.5" />
    </button>
  </form>
);
