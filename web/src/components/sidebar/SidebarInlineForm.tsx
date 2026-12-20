import React from 'react';
import { X } from 'lucide-react';

const ACCENT_BORDER_CLASS: Record<'blue' | 'indigo' | 'emerald', string> = {
  blue: 'border-blue-400',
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

export const SIDEBAR_ROW_ACTIONS_CLS =
  'flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100';

const ACTION_TONE_CLS = {
  default: 'hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500',
  danger: 'hover:bg-red-100 dark:hover:bg-red-900/40 text-zinc-400 hover:text-red-500',
  amber: 'hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-600 dark:text-amber-400',
} as const;

export const SidebarActionButton: React.FC<{
  title: string;
  onClick: () => void;
  tone?: keyof typeof ACTION_TONE_CLS;
  children: React.ReactNode;
}> = ({ title, onClick, tone = 'default', children }) => (
  <button
    type="button"
    title={title}
    onClick={(e) => {
      e.stopPropagation();
      onClick();
    }}
    className={`p-0.5 rounded ${ACTION_TONE_CLS[tone]}`}
  >
    {children}
  </button>
);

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
      placeholder={placeholder}
      className={`${inputClassName} min-w-0 ${ACCENT_BORDER_CLASS[accent]} bg-white dark:bg-zinc-900 outline-none`}
    />
    <button
      type="button"
      onClick={onCancel}
      className="text-zinc-400 hover:text-zinc-600 p-1"
    >
      <X className="w-3.5 h-3.5" />
    </button>
  </form>
);
