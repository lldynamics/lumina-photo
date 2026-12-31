import React, { useState } from 'react';
import { FolderPlus } from 'lucide-react';
import { formatFolderKey, type FlatAlbumOption, type FlatFolderOption } from '../../lib/folderTree';
import { selectedTag, typedTag, type TagEdit } from '../../lib/tagEdits';
import { tagLabelMap } from '../../lib/tagSpaces';
import type { TagItem } from '../../lib/types';
import { SegmentedControl } from './ui';

export const FolderTargetPickerContent: React.FC<{
  flatFolders: FlatFolderOption[];
  recentFolders?: FlatFolderOption[];
  variant: 'popover' | 'sheet';
  theme?: 'auto' | 'dark';
  showModeToggle?: boolean;
  canCreate?: boolean;
  createPlaceholder?: string;
  createLabel?: string;
  onSelectFolder: (libraryId: number, folderPath: string, mode: 'move' | 'copy') => void | Promise<void>;
  onCreateFolderAndMove?: (name: string, mode: 'move' | 'copy') => void | Promise<void>;
}> = ({
  flatFolders,
  recentFolders = [],
  variant,
  theme = 'auto',
  showModeToggle = true,
  canCreate = true,
  createPlaceholder = '新建目录，如 旅行/京都',
  createLabel = '',
  onSelectFolder,
  onCreateFolderAndMove,
}) => {
  const [mode, setMode] = useState<'move' | 'copy'>('move');
  const [newName, setNewName] = useState('');
  const isSheet = variant === 'sheet';
  const dark = theme === 'dark';

  const modeOpts = [
    { id: 'move' as const, label: isSheet ? '移动文件（改目录）' : '移动文件（改变磁盘位置）' },
    { id: 'copy' as const, label: '复制到目标' },
  ];

  return (
    <div className={isSheet ? 'space-y-3' : 'space-y-2'}>
      {showModeToggle && (
        <SegmentedControl
          fullWidth
          size={isSheet ? 'sm' : 'xs'}
          options={modeOpts}
          value={mode}
          onChange={setMode}
          className={isSheet ? (dark ? 'bg-zinc-800' : '') : ''}
        />
      )}

      {recentFolders.length > 0 && (
        <div className="space-y-1.5">
          <div className={`text-[11px] ${dark ? 'text-zinc-400' : 'text-zinc-500 font-medium'}`}>最近常用目录</div>
          <div className="flex flex-wrap gap-1.5">
            {recentFolders.map((f) => (
              <button
                key={`recent-${formatFolderKey(f.libraryId, f.folderPath)}`}
                type="button"
                onClick={() => void onSelectFolder(f.libraryId, f.folderPath, mode)}
                className={
                  dark
                    ? 'px-3 py-1.5 rounded-full bg-[var(--lumina-accent)]/25 border border-[var(--lumina-accent-border)] text-teal-200 font-medium'
                    : 'px-3 py-1.5 rounded-full bg-[var(--lumina-accent-soft)] border border-[var(--lumina-accent-border)] text-[var(--lumina-accent-text)] font-medium'
                }
              >
                {f.folderPath ? f.folderPath.split('/').pop() : f.label.trim()}
              </button>
            ))}
          </div>
        </div>
      )}

      {canCreate && onCreateFolderAndMove && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const clean = newName.trim();
            if (!clean) return;
            setNewName('');
            await onCreateFolderAndMove(clean, mode);
          }}
          className={isSheet ? 'flex gap-1.5' : 'flex gap-1'}
        >
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={createPlaceholder}
            className={
              dark
                ? 'flex-1 px-3 py-2 rounded-xl border border-zinc-700 bg-zinc-800 text-white'
                : isSheet
                  ? 'flex-1 px-3 py-2 rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)]'
                  : 'flex-1 text-xs px-2 py-1.5 rounded-lg border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)]'
            }
          />
          <button
            type="submit"
            className={
              isSheet
                ? 'px-3 py-2 rounded-xl bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white font-medium flex items-center gap-1 transition-colors'
                : 'px-2.5 py-1 rounded-lg text-xs bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white flex items-center gap-1 transition-colors'
            }
          >
            <FolderPlus className={isSheet ? 'w-3.5 h-3.5' : 'w-3 h-3'} />
            {createLabel}
          </button>
        </form>
      )}

      <div
        className={
          dark
            ? 'divide-y divide-zinc-800 rounded-2xl border border-zinc-800 overflow-hidden'
            : isSheet
              ? 'divide-y divide-zinc-100 dark:divide-zinc-800 rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden'
              : 'max-h-52 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800'
        }
      >
        {flatFolders.map((f) => (
          <button
            key={formatFolderKey(f.libraryId, f.folderPath)}
            type="button"
            disabled={Boolean(f.isLockedSealed)}
            onClick={() => {
              if (!f.isLockedSealed) void onSelectFolder(f.libraryId, f.folderPath, mode);
            }}
            className={
              dark
                ? 'w-full text-left px-3.5 py-2.5 hover:bg-zinc-800 flex items-center justify-between gap-2 disabled:opacity-40'
                : isSheet
                  ? 'w-full text-left px-3.5 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/70 flex items-center justify-between gap-2 disabled:opacity-40'
                  : 'w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded whitespace-pre truncate flex items-center justify-between disabled:opacity-40 disabled:pointer-events-none'
            }
          >
            <span className={isSheet ? 'whitespace-pre truncate' : 'truncate'}>
              {f.label}
              {f.isLockedSealed ? (dark ? '（🔒 上锁目录）' : '（🔒 需先解锁）') : ''}
            </span>
            {!f.isLockedSealed && (
              <span className={`${isSheet ? 'text-[11px]' : 'text-[10px]'} text-zinc-400 tabular-nums shrink-0`}>
                {f.totalCount}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
};

export const AlbumPickerList: React.FC<{
  albums: FlatAlbumOption[];
  variant: 'popover' | 'chips';
  onSelectAlbum: (albumId: number) => void;
}> = ({ albums, variant, onSelectAlbum }) =>
  variant === 'chips' ? (
    <div className="flex flex-wrap gap-1.5">
      {albums.map((a) => (
        <button key={a.id} type="button" onClick={() => onSelectAlbum(a.id)} className="px-3 py-1.5 rounded-full border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
          {a.label.trim()} ({a.count})
        </button>
      ))}
    </div>
  ) : (
    <div className="max-h-48 overflow-y-auto">
      {albums.map((a) => (
        <button key={a.id} type="button" onClick={() => onSelectAlbum(a.id)} className="w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded whitespace-pre truncate flex items-center justify-between">
          <span className="truncate">{a.label}</span>
          <span className="text-[10px] text-zinc-400">{a.count}</span>
        </button>
      ))}
    </div>
  );

export const TagPickerContent: React.FC<{
  tags: TagItem[];
  tagSpacesSupported?: boolean;
  variant: 'popover' | 'sheet';
  onApplyTag: (action: 'addTag' | 'removeTag', edit: TagEdit) => void | Promise<void>;
}> = ({ tags, tagSpacesSupported = false, variant, onApplyTag }) => {
  const [mode, setMode] = useState<'add' | 'remove'>('add');
  const [input, setInput] = useState('');
  const isSheet = variant === 'sheet';
  const draft = typedTag(input, tags, tagSpacesSupported);
  const labels = React.useMemo(() => tagLabelMap(tags), [tags]);
  const choose = (tag: TagItem) => onApplyTag(mode === 'add' ? 'addTag' : 'removeTag', selectedTag(tag, tagSpacesSupported));

  return (
    <div className={isSheet ? 'space-y-2' : 'space-y-1.5'}>
      <SegmentedControl
        fullWidth={!isSheet}
        options={[
          { id: 'add' as const, label: isSheet ? '添加' : '添加标签' },
          { id: 'remove' as const, label: isSheet ? '移除' : '移除标签', activeClassName: 'bg-white dark:bg-zinc-700 font-medium shadow-2xs text-rose-600' },
        ]}
        value={mode}
        onChange={setMode}
      />
      {mode === 'add' && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!draft.edit) return;
            setInput('');
            await onApplyTag('addTag', draft.edit);
          }}
          className={isSheet ? 'flex gap-1.5' : 'flex gap-1'}
        >
          <input
            aria-label="新标签" autoComplete="off"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={isSheet ? '输入新标签，如 旅行/海边' : '输入如 旅行/京都...'}
            className={
              isSheet
                ? 'flex-1 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none'
                : 'flex-1 text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none'
            }
          />
          <button type="submit" disabled={!draft.edit} className={isSheet ? 'px-3 py-2 rounded-xl bg-emerald-600 text-white font-medium' : 'px-2 py-1 rounded-lg text-xs bg-emerald-600 text-white'}>
            添加
          </button>
        </form>
      )}
      {mode === 'add' && draft.error && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{draft.error}</p>}
      {isSheet ? (
        tags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <button key={t.id} type="button" onClick={() => void choose(t)} className="max-w-full break-all px-2.5 py-1 rounded-full border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800">
                {mode === 'remove' ? '− ' : '+ '}{labels.get(t.id)}
              </button>
            ))}
          </div>
        )
      ) : (
        <div className="max-h-48 overflow-y-auto space-y-0.5">
          {tags.map((t) => (
            <button key={t.id} type="button" onClick={() => void choose(t)} className="w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded flex items-center justify-between">
              <span className="break-all">{mode === 'remove' ? '− ' : '+ '}{labels.get(t.id)}</span>
              <span className="text-zinc-400">{t.itemCount}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const RatingPicker: React.FC<{
  variant: 'popover' | 'grid';
  onSelectRating: (rating: number) => void;
}> = ({ variant, onSelectRating }) =>
  variant === 'grid' ? (
    <div className="grid grid-cols-6 gap-1.5">
      {[1, 2, 3, 4, 5, 0].map((r) => (
        <button key={r} type="button" onClick={() => onSelectRating(r)} className="py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 font-medium hover:border-amber-400">
          {r === 0 ? '清除' : `${r}★`}
        </button>
      ))}
    </div>
  ) : (
    <>
      {[5, 4, 3, 2, 1, 0].map((r) => (
        <button key={r} type="button" onClick={() => onSelectRating(r)} className="w-full text-left px-2 py-1.5 rounded-lg text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between">
          <span>{r === 0 ? '清除评分' : `${r} 星`}</span>
          <span className="text-amber-500">{'★'.repeat(r)}</span>
        </button>
      ))}
    </>
  );
