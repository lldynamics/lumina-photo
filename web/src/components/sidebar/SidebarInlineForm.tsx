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
          onCancel();
        }
      }}
      placeholder={placeholder}
      className={`${inputClassName} ${ACCENT_BORDER_CLASS[accent]} bg-white dark:bg-zinc-900 outline-none`}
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
