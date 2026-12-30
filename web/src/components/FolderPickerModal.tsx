import { debugFallback } from '../lib/debug';
import React, { useEffect, useMemo, useState } from 'react';
import { Folder, FolderPlus, HardDrive, Search } from 'lucide-react';
import { flattenFolderTrees, formatFolderKey, parseFolderKey } from '../lib/folderTree';
import type { LibraryFolderTree } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from './shared/ui';

interface FolderPickerModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  confirmLabel?: string;
  folderTrees: LibraryFolderTree[];
  excludeFolder?: { libraryId: number; folderPath: string };
  onConfirm: (targetLibraryId: number, targetFolderPath: string) => Promise<void>;
  onCreateFolder: (libraryId: number, parentPath: string, name: string) => Promise<string | null>;
  onClose: () => void;
}

export const FolderPickerModal: React.FC<FolderPickerModalProps> = ({
  open, title, subtitle, confirmLabel = '确认移动', folderTrees, excludeFolder, onConfirm, onCreateFolder, onClose,
}) => {
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const pending = React.useRef(false);
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const flatOptions = useMemo(() => flattenFolderTrees(folderTrees), [folderTrees]);

  const isExcluded = (libId: number, fp: string) => Boolean(
    excludeFolder && libId === excludeFolder.libraryId && excludeFolder.folderPath &&
    (fp === excludeFolder.folderPath || fp.startsWith(`${excludeFolder.folderPath}/`)),
  );

  const initializePicker = React.useEffectEvent(() => {
    setQuery('');
    setNewFolderName('');
    const firstValid = flatOptions.find((o) => !isExcluded(o.libraryId, o.folderPath) && !o.isLockedSealed);
    setSelectedKey(firstValid ? formatFolderKey(firstValid.libraryId, firstValid.folderPath) : '');
  });
  useEffect(() => {
    if (open) initializePicker();
  }, [open]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filtered = q
    ? flatOptions.filter((opt) => opt.label.toLowerCase().includes(q) || opt.folderPath.toLowerCase().includes(q))
    : flatOptions;

  const busy = creating || submitting;
  const available = (libId: number, path: string) => !isExcluded(libId, path)
    && flatOptions.some(o => o.libraryId === libId && o.folderPath === path && !o.isLockedSealed);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    const sel = parseFolderKey(selectedKey);
    if (!sel || pending.current || !available(sel.libraryId, sel.folderPath)) return;
    pending.current = true;
    setCreating(true);
    try {
      const created = await onCreateFolder(sel.libraryId, sel.folderPath, name);
      if (created) { setSelectedKey(formatFolderKey(sel.libraryId, created)); setNewFolderName(''); }
    } finally { pending.current = false; setCreating(false); }
  };

  const confirmTarget = async (libId: number, fp: string) => {
    if (pending.current || !available(libId, fp)) return;
    pending.current = true;
    setSubmitting(true);
    try { await onConfirm(libId, fp); onClose(); }
    catch { /* parent toast shows error; keep modal open */ debugFallback('FolderPickerModal.selectFolder'); }
    finally { pending.current = false; setSubmitting(false); }
  };

  const handleConfirm = async () => {
    const sel = parseFolderKey(selectedKey);
    if (sel) await confirmTarget(sel.libraryId, sel.folderPath);
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      disableClose={busy} onEscape={onClose}
      ariaLabel="选择文件夹"
      title={title}
      subtitle={subtitle}
      maxWidthClass="max-w-md"
      maxHeightClass="max-h-[min(85dvh,100%)]"
      footer={
        <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={BTN_SECONDARY}>取消</button>
          <button type="button" disabled={busy || !selectedKey} onClick={() => void handleConfirm()} className={BTN_PRIMARY}>
            {submitting ? '处理中...' : confirmLabel}
          </button>
        </div>
      }
    >
      <div className="p-4 space-y-3 flex-1 overflow-y-auto text-xs">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索目标相册文件夹..." className={`${INPUT_CLS} pl-8`} />
        </div>

        <div className="max-h-64 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800/60">
          {filtered.map((opt) => {
            const key = formatFolderKey(opt.libraryId, opt.folderPath);
            const disabled = isExcluded(opt.libraryId, opt.folderPath) || Boolean(opt.isLockedSealed);
            const selected = selectedKey === key;
            return (
              <button
                key={key} type="button" disabled={disabled || busy}
                onClick={() => setSelectedKey(key)}
                onDoubleClick={() => { if (!disabled && !busy) { setSelectedKey(key); void confirmTarget(opt.libraryId, opt.folderPath); } }}
                className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 transition-colors disabled:opacity-35 ${
                  selected ? 'bg-blue-50 text-blue-700 font-medium dark:bg-blue-500/20 dark:text-blue-200' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0 whitespace-pre">
                  {opt.folderPath === '' ? <HardDrive className="w-3.5 h-3.5 text-zinc-500 shrink-0" /> : <Folder className="w-3.5 h-3.5 text-blue-500 shrink-0" />}
                  <span className="truncate">{opt.label}{opt.isLockedSealed ? '（🔒 需先解锁）' : ''}</span>
                </span>
                {!opt.isLockedSealed && <span className="text-[10px] text-zinc-400 tabular-nums shrink-0">{opt.totalCount}</span>}
              </button>
            );
          })}
        </div>

        <form onSubmit={handleCreate} className="flex gap-1.5 pt-1">
          <input value={newFolderName} onChange={(e) => setNewFolderName(e.target.value)} placeholder="在当前选中目录下新建（支持 / 多级）..." className={INPUT_CLS} />
          <button type="submit" disabled={busy || !selectedKey || !newFolderName.trim()} className="px-3 py-2 rounded-xl bg-zinc-200 dark:bg-zinc-700 hover:bg-zinc-300 dark:hover:bg-zinc-600 font-medium disabled:opacity-50 flex items-center gap-1 shrink-0">
            <FolderPlus className="w-3.5 h-3.5" />新建
          </button>
        </form>
      </div>
    </ModalShell>
  );
};
