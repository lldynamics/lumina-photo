import React, { useState } from 'react';
import { FolderPlus } from 'lucide-react';
import { formatFolderKey, type FlatFolderOption } from '../../lib/folderTree';

export const INPUT_CLS =
  'w-full px-3 py-2 rounded-xl text-base sm:text-xs border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none focus:border-blue-500';
export const BTN_PRIMARY =
  'px-4 py-2 rounded-xl text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors';
export const BTN_SECONDARY =
  'px-4 py-2 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors';
export const BTN_DANGER =
  'px-4 py-2 rounded-xl text-xs font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors';

export type NoticeTone = 'error' | 'success' | 'warn' | 'info' | 'purple';

const TONE_CLS: Record<NoticeTone, string> = {
  error: 'border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300',
  success: 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/80 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200',
  warn: 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-950 dark:text-amber-100',
  info: 'border-blue-200 dark:border-blue-500/30 bg-blue-50/80 dark:bg-blue-950/30 text-blue-900 dark:text-blue-200',
  purple: 'border-purple-200 dark:border-purple-500/30 bg-purple-50/90 dark:bg-purple-950/30 text-purple-900 dark:text-purple-100',
};

export const Notice: React.FC<{
  tone?: NoticeTone;
  role?: 'alert' | 'note' | 'status';
  icon?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}> = ({ tone = 'error', role, icon, className = '', children }) => {
  if (!children) return null;
  return (
    <div role={role ?? (tone === 'error' ? 'alert' : undefined)} className={`rounded-xl border px-3 py-2 text-xs leading-relaxed ${icon ? 'flex items-start gap-2' : ''} ${TONE_CLS[tone]} ${className}`}>
      {icon && <span className="shrink-0 mt-0.5">{icon}</span>}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
};

export function SegmentedControl<T extends string>({
  options, value, onChange, size = 'xs', fullWidth = false, disabled = false, className = '',
}: {
  options: ReadonlyArray<{ id: T; label: React.ReactNode; title?: string; activeClassName?: string }>;
  value: T;
  onChange: (next: T) => void;
  size?: 'xs' | 'sm';
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`inline-flex items-center gap-0.5 bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-xl ${fullWidth ? 'w-full' : ''} ${className}`}>
      {options.map((opt) => {
        const active = value === opt.id;
        return (
          <button
            key={opt.id} type="button" title={opt.title} aria-pressed={active} disabled={disabled} onClick={() => onChange(opt.id)}
            className={`${fullWidth ? 'flex-1' : ''} ${size === 'sm' ? 'px-3 py-1.5 text-xs' : 'px-2.5 py-1 text-[11px]'} rounded-lg transition-colors flex items-center justify-center gap-1 disabled:opacity-60 ${
              active ? (opt.activeClassName ?? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white font-medium shadow-2xs') : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function UnderlineTabs<T extends string>({
  tabs, value, onChange, disabled = false, className = '',
}: {
  tabs: ReadonlyArray<{ id: T; label: React.ReactNode; icon?: React.ReactNode; activeClassName?: string; hidden?: boolean }>;
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`px-2 min-[24rem]:px-5 pt-2 border-b border-zinc-200 dark:border-zinc-800 flex gap-1 min-[24rem]:gap-2 shrink-0 overflow-x-auto max-[19rem]:[&_svg]:hidden ${className}`}>
      {tabs.filter((t) => !t.hidden).map((t) => {
        const active = value === t.id;
        return (
          <button
            key={t.id} type="button" disabled={disabled} onClick={() => onChange(t.id)}
            className={`px-2 min-[24rem]:px-3 py-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap ${
              active ? (t.activeClassName ?? 'border-blue-600 text-blue-600 dark:text-blue-400') : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            {t.icon}
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

export const EmptyState: React.FC<{
  icon?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}> = ({ icon, title, subtitle, action, compact = false, className = '' }) => (
  <div className={`${compact ? 'py-8' : 'py-14'} flex flex-col items-center justify-center text-center px-4 space-y-2 text-zinc-500 ${className}`}>
    {icon && <div className="text-zinc-400">{icon}</div>}
    <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{title}</div>
    {subtitle && <div className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md leading-relaxed">{subtitle}</div>}
    {action && <div className="pt-1">{action}</div>}
  </div>
);

export const Field: React.FC<{
  label: React.ReactNode;
  extra?: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}> = ({ label, extra, hint, className = '', children }) => {
  const generated = React.useId();
  const control = React.isValidElement<{id?:string}>(children) &&
    (children.type === 'input' || children.type === 'select' || children.type === 'textarea') ? children : null;
  const id = control ? control.props.id || generated : undefined;
  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">{label}</label>
        {extra}
      </div>
      {control ? React.cloneElement(control,{id}) : children}
      {hint && <div className="text-[11px] text-zinc-400">{hint}</div>}
    </div>
  );
};

export const FolderSelect: React.FC<{
  options: FlatFolderOption[];
  value: string;
  onChange: (key: string) => void;
  lockedSuffix?: string;
  className?: string;
  onCreateSubfolder?: (name: string) => Promise<void>;
}> = ({ options, value, onChange, lockedSuffix = '（🔒 需先解锁）', className = '', onCreateSubfolder }) => {
  const [creating, setCreating] = useState(false);
  const [subName, setSubName] = useState('');
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <select value={value} onChange={(e) => onChange(e.target.value)} className={`${INPUT_CLS} ${className}`}>
          {options.map((opt) => {
            const key = formatFolderKey(opt.libraryId, opt.folderPath);
            return (
              <option key={key} value={key} disabled={Boolean(opt.isLockedSealed)}>
                {opt.label}{opt.isLockedSealed ? lockedSuffix : ''}
              </option>
            );
          })}
        </select>
        {onCreateSubfolder && (
          <button type="button" onClick={() => setCreating((v) => !v)} className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 shrink-0">
            <FolderPlus className="w-3 h-3" />新建子相册
          </button>
        )}
      </div>
      {creating && onCreateSubfolder && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const clean = subName.trim();
            if (!clean) return;
            try {
              await onCreateSubfolder(clean);
              setSubName('');
              setCreating(false);
            } catch {
              // Error is surfaced by caller; preserve input so user can edit and retry.
            }
          }}
          className="flex gap-1.5"
        >
          <input autoFocus value={subName} onChange={(e) => setSubName(e.target.value)} placeholder="新建相册，如 旅行/京都" className="flex-1 px-3 py-1.5 rounded-xl text-xs border border-blue-400 bg-white dark:bg-zinc-900 outline-none" />
          <button type="submit" className="px-3 py-1.5 rounded-xl text-xs bg-blue-600 text-white">创建</button>
        </form>
      )}
    </div>
  );
};
