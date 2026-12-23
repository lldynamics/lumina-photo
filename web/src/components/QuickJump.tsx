import { useEffect, useRef, useState } from 'react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { api } from '../lib/api';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import type { PersonSummary } from '../lib/types';
import { ModalShell } from './shared/ModalShell';

export function QuickJump() {
  const [mode, setMode] = useState<'jump' | 'search' | null>(null);
  const { anyOverlayOpen } = useOverlay();
  useEffect(() => {
    const open = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey || e.shiftKey || anyOverlayOpen ||
          document.querySelector('[role="dialog"], [role="menu"]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMode('jump');
      } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !target?.isContentEditable &&
          !target?.closest('input, textarea, select, [role="textbox"]') && !document.querySelector('input[aria-keyshortcuts="/"]')) {
        e.preventDefault();
        setMode('search');
      }
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, [anyOverlayOpen]);
  return mode && <JumpDialog search={mode === 'search'} close={() => setMode(null)} />;
}

function JumpDialog({ search, close }: { search: boolean; close: () => void }) {
  const catalog = useCatalog();
  const nav = useNavigation();
  const ov = useOverlay();
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    input.current?.focus();
    const controller = new AbortController();
    if (!search) void api.getPeople(false, controller.signal).then(({ people }) => {
      if (!controller.signal.aborted) setPeople(people);
    }).catch(() => {});
    return () => controller.abort();
  }, [search, catalog.privacyRefreshNonce]);
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [index]);
  const matches = (label: string) => label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const entries: { label: string; run: () => void }[] = [];
  const add = (label: string, run: () => void) => {
    if (entries.length < 60 && matches(label)) entries.push({ label, run });
  };
  if (search) {
    if (query.trim()) entries.push({ label: '搜索全部照片 · ' + query.trim(), run: () => {
      nav.selectSection('all');
      nav.clearFilters();
      nav.setSearchInput(query.trim());
    } });
  } else {
    add('设置中心', () => ov.openSettings());
    add('全部照片', () => nav.selectSection('all'));
    add('人物相册', () => nav.selectSection('people'));
    for (const person of people) add('人物 · ' + person.displayName, () => nav.jumpToPerson(person.id));
    for (const album of flattenAlbumOptions(catalog.albums)) add('精选集 · ' + album.label.trim(), () => nav.selectAlbum(album.id));
    for (const album of catalog.smartAlbums) add('智能相册 · ' + album.name, () => nav.selectSmartAlbum(album.id));
    for (const folder of flattenFolderTrees(catalog.folderTrees)) {
      if (!folder.isLockedSealed) add('目录 · ' + [folder.libraryName, folder.folderPath].filter(Boolean).join('/'),
        () => nav.selectFolderAlbum(folder.libraryId, folder.folderPath));
    }
    for (const tag of catalog.tags) add('标签 · ' + tag.path, () => nav.selectTag(tag.path));
  }
  const choose = (i: number) => {
    if (!entries[i]) return;
    close();
    entries[i].run();
  };
  const title = search ? '搜索全部照片' : '快速跳转';
  return <ModalShell open ariaLabel={title} title={title} onClose={close} onEscape={close} maxWidthClass="max-w-lg" backdropClass="z-[100]">
    <input ref={input} type="search" aria-label={title} placeholder={search ? '输入照片关键词' : '输入目录、精选集、人物、标签或设置'}
      className="m-3 p-3 rounded-xl bg-zinc-100 dark:bg-zinc-800" value={query}
      onChange={e => { setQuery(e.target.value); setIndex(0); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); choose(index); }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setIndex(i => Math.max(0, Math.min(entries.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))));
        }
      }} />
    <div ref={list} className="overflow-y-auto px-3 pb-3 max-h-[50dvh]">
      {entries.map(({ label }, i) => <button type="button" key={i} onClick={() => choose(i)}
        className={`w-full block text-left truncate px-3 py-2 rounded-lg hover:bg-blue-500/10 ${i === index ? 'bg-blue-500/15' : ''}`}>{label}</button>)}
      {!entries.length && query && <p role="status">没有匹配项</p>}
    </div>
  </ModalShell>;
}
