import { useEffect, useState } from 'react';
import { FileUp } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigationState } from '../../context/NavigationContext';
import { useAnyOverlayOpen, useOverlayActions } from '../../context/OverlayContext';
import { captureFileDrop, isFileDrag } from '../../lib/fileDrop';
import { parseFolderKey } from '../../lib/folderTree';

export function AlbumFileDrop() {
  const { canEdit, diskLevel, showToast, folderTrees } = useCatalog();
  const { section, activeFolder, activeFolderLockState } = useNavigationState();
  const anyOverlayOpen = useAnyOverlayOpen();
  const { setImportModal } = useOverlayActions();
  const [hint, setHint] = useState('');

  useEffect(() => {
    let timer: number;
    const clear = () => {
      window.clearTimeout(timer);
      setHint('');
    };
    const handle = (event: DragEvent) => {
      const dt = event.dataTransfer;
      if (!dt || !isFileDrag(dt)) return;
      // Keep the browser from navigating to the file, even for read-only accounts.
      event.preventDefault();
      if (anyOverlayOpen) {
        clear();
        return;
      }
      const row = event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-import-folder]') : null;
      const target = row ? parseFolderKey(row.dataset.importFolder ?? '') : section === 'folderAlbum' ? activeFolder : null;
      const locked = row ? row.dataset.importLocked === 'true' : activeFolderLockState;
      const blocked = !canEdit ? '当前账号没有导入权限'
        : diskLevel === 'blocked' ? '磁盘空间不足，暂时无法导入'
        : locked ? '请先解锁目标文件夹' : '';
      if (event.type === 'drop') {
        clear();
        if (blocked) return showToast(blocked);
        setImportModal({ defaultTarget: target, drop: captureFileDrop(dt) });
        return;
      }
      dt.dropEffect = blocked ? 'none' : 'copy';
      const library = target && folderTrees.find(t => t.libraryId === target.libraryId);
      const name = library && target ? [library.libraryName, target.folderPath].filter(Boolean).join(' / ') : '';
      setHint(blocked || (name ? `松开以导入到「${name}」` : '松开以选择导入位置'));
      window.clearTimeout(timer);
      timer = window.setTimeout(clear, 1200);
    };
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) clear();
    };
    // A thumbnail can replace the element under the pointer just before drop.
    window.addEventListener('dragenter', handle, true);
    window.addEventListener('dragover', handle, true);
    window.addEventListener('drop', handle, true);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('dragenter', handle, true);
      window.removeEventListener('dragover', handle, true);
      window.removeEventListener('drop', handle, true);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, [activeFolder, anyOverlayOpen, canEdit, diskLevel, folderTrees, activeFolderLockState, section, setImportModal, showToast]);

  if (!hint || anyOverlayOpen) return null;
  return (
    <div className="lumina-fade-in pointer-events-none fixed inset-2 z-40 rounded-3xl border-2 border-dashed border-[var(--lumina-accent)] bg-teal-500/8 backdrop-blur-[2px] flex items-end justify-center pb-10">
      <div role="status" className="mx-4 flex min-w-0 items-center gap-2.5 rounded-2xl bg-zinc-900/92 border border-white/12 backdrop-blur-md px-5 py-3 text-sm text-white shadow-2xl">
        <FileUp className="h-5 w-5 shrink-0 text-teal-400" /><span className="truncate">{hint}</span>
      </div>
    </div>
  );
}
