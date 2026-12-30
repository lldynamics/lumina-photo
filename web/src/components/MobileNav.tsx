import React from 'react';
import { FolderOpen, Heart, Image as ImageIcon, Inbox, Menu } from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import type { NavSection } from '../lib/types';

export const MobileNav: React.FC = () => {
  const { stats } = useCatalog();
  const nav = useNavigation();

  const itemClass = (active: boolean) =>
    `flex flex-col items-center justify-center gap-0.5 flex-1 min-h-12 py-1.5 text-[11px] active:scale-95 transition-transform ${
      active ? 'text-[var(--lumina-accent-text)] font-medium' : 'text-zinc-500 dark:text-zinc-400'
    }`;

  const buttons: Array<{ target: NavSection; label: string; icon: React.ReactNode }> = [
    { target: 'all', label: '照片', icon: <ImageIcon className="w-5 h-5" /> },
    {
      target: 'inbox',
      label: '待整理',
      icon: (
        <div className="relative">
          <Inbox className="w-5 h-5" />
          {stats && stats.inboxCount > 0 && (
            <span className="absolute -top-1 -right-2 px-1 rounded-full bg-amber-500 text-white text-[9px] leading-tight">
              {stats.inboxCount > 99 ? '99+' : stats.inboxCount}
            </span>
          )}
        </div>
      ),
    },
    { target: 'favorites', label: '收藏', icon: <Heart className="w-5 h-5" /> },
    { target: 'folderAlbum', label: '相册目录', icon: <FolderOpen className="w-5 h-5" /> },
  ];
  const more = !buttons.some(button => nav.section === button.target);

  return (
    <nav aria-label="相册导航" className="md:hidden shrink-0 border-t border-[var(--lumina-border)] bg-[var(--lumina-sidebar)]/92 backdrop-blur-md flex items-stretch px-1 pb-[env(safe-area-inset-bottom)]">
      {buttons.map((b) => {
        const active = nav.section === b.target;
        return (
          <button
            key={b.target}
            type="button"
            aria-current={active ? 'page' : undefined}
            className={itemClass(active)}
            onClick={() => nav.selectMobileSection(b.target)}
          >
            <span className={`px-3 py-0.5 rounded-full transition-colors ${active ? 'bg-[var(--lumina-accent-soft)]' : ''}`}>
              {b.icon}
            </span>
            <span>{b.label}</span>
          </button>
        );
      })}
      <button type="button" aria-current={more ? 'page' : undefined} className={itemClass(more)} onClick={() => nav.setMobileMenuOpen(true)}>
        <span className={`px-3 py-0.5 rounded-full ${more ? 'bg-[var(--lumina-accent-soft)]' : ''}`}>
          <Menu className="w-5 h-5" />
        </span>
        <span>更多</span>
      </button>
    </nav>
  );
};
