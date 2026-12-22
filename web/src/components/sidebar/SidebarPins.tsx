import React, { useContext, useMemo, useState } from 'react';
import { Pin, PinOff } from 'lucide-react';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { flattenAlbumOptions, flattenFolderTrees, formatFolderKey } from '../../lib/folderTree';
import { SidebarActionButton } from './SidebarInlineForm';

// Persist references only. Never restore names or paths from storage. Resolve
// them from the signed-in account's currently visible, unlocked catalog.
function reference(identity: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(identity)));
}

const Pins = React.createContext<{ keys: string[]; toggle: (key: string) => void }>({ keys: [], toggle: () => {} });

export const SidebarPins: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const catalog = useCatalog();
  const storageKey = `lumina.pinned.v1.${reference(catalog.authScope)}`;
  const [keys, setKeys] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(stored)) return [...new Set(stored.filter(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)))];
    } catch { /* optional browser storage */ }
    return [];
  });
  const toggle = (key: string) => {
    const next = keys.includes(key) ? keys.filter(k => k !== key) : [key, ...keys];
    setKeys(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); }
    catch { catalog.showToast('浏览器未开放本地存储，置顶仅在本次会话生效'); }
  };
  return <Pins.Provider value={{ keys, toggle }}>{children}</Pins.Provider>;
};

export const PinAction: React.FC<{ identity: string }> = ({ identity }) => {
  const { keys, toggle } = useContext(Pins);
  const key = reference(identity);
  const pinned = keys.includes(key);
  return (
    <SidebarActionButton title={pinned ? '取消置顶' : '置顶到常用相册'} onClick={() => toggle(key)}>
      {pinned ? <PinOff /> : <Pin />}
    </SidebarActionButton>
  );
};

export const PinnedAlbums: React.FC = () => {
  const { keys, toggle } = useContext(Pins);
  const { albums, folderTrees, smartAlbums } = useCatalog();
  const nav = useNavigation();
  const visible = useMemo(() => {
    const entries = new Map<string, { label: string; open: () => void }>();
    if (!keys.length) return entries;
    const wanted = new Set(keys);
    const add = (id: string, label: string, open: () => void) => {
      const key = reference(id);
      if (wanted.has(key)) entries.set(key, { label, open });
    };
    for (const folder of flattenFolderTrees(folderTrees)) {
      if (!folder.isEffectiveLocked && !folder.isLockedSealed) add(
        `folder:${formatFolderKey(folder.libraryId, folder.folderPath)}`, folder.folderPath || folder.libraryName,
        () => nav.selectFolderAlbum(folder.libraryId, folder.folderPath));
    }
    for (const a of flattenAlbumOptions(albums)) add(`album:${a.id}`, a.label.trim(), () => nav.selectAlbum(a.id));
    for (const a of smartAlbums) add(`smart:${a.id}`, a.name, () => nav.selectSmartAlbum(a.id));
    return entries;
  }, [keys, albums, folderTrees, smartAlbums, nav.selectAlbum, nav.selectFolderAlbum, nav.selectSmartAlbum]);

  if (!visible.size) return null;
  return (
    <section aria-label="常用相册" className="mt-3">
      <h2 className="px-3 py-1 text-xs font-medium text-zinc-600 dark:text-zinc-400">常用相册</h2>
      {keys.map(key => {
        const entry = visible.get(key);
        if (!entry) return null;
        return <div key={key} className="flex items-center px-2 gap-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800">
          <button type="button" title={entry.label} onClick={() => { entry.open(); nav.setMobileMenuOpen(false); }} className="flex-1 truncate text-left min-h-9 text-sm">{entry.label}</button>
          <button type="button" aria-label={`取消置顶 ${entry.label}`} title="取消置顶" onClick={() => toggle(key)} className="size-8 grid place-items-center rounded-lg hover:bg-zinc-200 dark:hover:bg-zinc-700"><Pin className="size-3.5 text-blue-600 dark:text-blue-400" /></button>
        </div>;
      })}
    </section>
  );
};
