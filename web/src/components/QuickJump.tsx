import { debugFallback } from '../lib/debug';
import { useEffect, useMemo, useRef, useState } from 'react';
import { tagLabelMap } from '../lib/tagSpaces';
import { useCatalog } from '../context/CatalogContext';
import { useNavigationActions, useNavigationState } from '../context/NavigationContext';
import { useAnyOverlayOpen, useOverlayActions } from '../context/OverlayContext';
import { api } from '../lib/api';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import type { PersonSummary } from '../lib/types';
import { ModalShell } from './shared/ModalShell';

export function QuickJump() {
  const [mode, setMode] = useState<'jump' | 'search' | null>(null);
  const anyOverlayOpen = useAnyOverlayOpen();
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
    const onCustomOpen = () => {
      if (!anyOverlayOpen && !document.querySelector('[role="dialog"], [role="menu"]')) setMode('jump');
    };
    window.addEventListener('keydown', open);
    window.addEventListener('lumina:open-quick-jump', onCustomOpen);
    return () => {
      window.removeEventListener('keydown', open);
      window.removeEventListener('lumina:open-quick-jump', onCustomOpen);
    };
  }, [anyOverlayOpen]);
  return mode && <JumpDialog search={mode === 'search'} close={() => setMode(null)} />;
}

function JumpDialog({ search, close }: { search: boolean; close: () => void }) {
  const catalog = useCatalog();
  const tagLabels = useMemo(() => tagLabelMap(catalog.tags), [catalog.tags]);
  const nav = useNavigationActions();
  const { section, activeFolderLockState } = useNavigationState();
  const ov = useOverlayActions();
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    input.current?.focus();
    setPeople([]);
    const controller = new AbortController();
    if (!search) void api.getPeople(false, controller.signal).then(({ people }) => {
      if (!controller.signal.aborted) setPeople(people);
    }).catch(() => debugFallback('QuickJump.searchPeople'));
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
    add('待整理', () => nav.selectSection('inbox'));
    add('我的收藏', () => nav.selectSection('favorites'));
    add('人物相册', () => nav.selectSection('people'));
    add('足迹地图', () => nav.selectSection('map'));
    if (catalog.canEdit) {
      add('操作 · 导入照片', () => ov.openImport());
      add('操作 · 快速挑片', () => {
        if (section === 'trash' || activeFolderLockState) {
          nav.clearFilters();
          nav.selectSection('inbox');
        }
        ov.setTriageOpen(true);
      });
      add('操作 · 增量扫描图库', () => void catalog.scanAll());
    }
    add('操作 · 进入沉浸浏览', () => nav.setImmersive(true));
    add('主题 · 浅色模式', () => catalog.updatePreferences({ themeMode: 'light' }));
    add('主题 · 暖纸画廊', () => catalog.updatePreferences({ themeMode: 'paper' }));
    add('主题 · 深色模式', () => catalog.updatePreferences({ themeMode: 'dark' }));
    add('主题 · 纯黑 OLED', () => catalog.updatePreferences({ themeMode: 'oled' }));
    for (const person of people) add('人物 · ' + person.displayName, () => nav.jumpToPerson(person.id));
    for (const album of flattenAlbumOptions(catalog.albums)) add('精选集 · ' + album.label.trim(), () => nav.selectAlbum(album.id));
    for (const album of catalog.smartAlbums) add('智能相册 · ' + album.name, () => nav.selectSmartAlbum(album.id));
    for (const folder of flattenFolderTrees(catalog.folderTrees)) {
      if (!folder.isLockedSealed) add('目录 · ' + [folder.libraryName, folder.folderPath].filter(Boolean).join('/'),
        () => nav.selectFolderAlbum(folder.libraryId, folder.folderPath));
    }
    for (const tag of catalog.tags) add('标签 · ' + (catalog.tagSpacesSupported ? tagLabels.get(tag.id) : tag.path),
      () => nav.selectTag(tag.path, catalog.tagSpacesSupported ? tag.id : undefined));
  }
  const choose = (i: number) => {
    if (!entries[i]) return;
    close();
    entries[i].run();
  };
  const title = search ? '搜索全部照片' : '快速跳转与指令';
  return <ModalShell open ariaLabel={title} title={title} onClose={close} onEscape={close} maxWidthClass="max-w-lg" backdropClass="z-[100]">
    <input ref={input} type="search" aria-label={title} placeholder={search ? '输入照片关键词' : '输入目录、精选集、人物、标签、主题或操作'}
      className="m-3 p-3 rounded-xl bg-[var(--lumina-surface-muted)] border border-[var(--lumina-border)]" value={query}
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
        className={`w-full block text-left truncate px-3 py-2 rounded-xl transition-colors hover:bg-[var(--lumina-accent-soft)] ${i === index ? 'bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] font-medium' : ''}`}>{label}</button>)}
      {!entries.length && query && <p role="status" className="px-3 py-4 text-xs text-zinc-500">没有匹配项</p>}
    </div>
  </ModalShell>;
}
