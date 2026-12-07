import React, { useMemo, useState } from 'react';
import {
  Album, CalendarClock, CheckCircle2, Columns2, Download, FolderInput, FolderPlus,
  Heart, HeartOff, MoreHorizontal, RotateCcw, Share2, Sparkles, Star, Tag, Trash2, X,
} from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import { loadRecentFolderKeys, resolveRecentFolders } from '../lib/mobileOrganize';

const BAR_BTN = 'flex-1 flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] font-medium active:scale-95 transition-transform';
const MORE_BTN = 'w-full px-3.5 py-3 rounded-xl border border-zinc-200 dark:border-zinc-800 flex items-center gap-3 text-left font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800';

export const MobileSelectionBar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const { selectedIds } = useSelection();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const selectedCount = selectedIds.size;
  const [sheet, setSheet] = useState<'move' | 'organize' | 'more' | null>(null);
  const [moveMode, setMoveMode] = useState<'move' | 'copy'>('move');
  const [newSubName, setNewSubName] = useState('');
  const [tagMode, setTagMode] = useState<'add' | 'remove'>('add');
  const [newTagInput, setNewTagInput] = useState('');

  const flatFolders = useMemo(() => flattenFolderTrees(catalog.folderTrees), [catalog.folderTrees]);
  const flatAlbums = useMemo(() => flattenAlbumOptions(catalog.albums), [catalog.albums]);
  const recentFolders = useMemo(
    () => resolveRecentFolders(loadRecentFolderKeys(), flatFolders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flatFolders, sheet],
  );

  if (selectedCount <= 0) return null;

  const sheetBtn = (active: boolean) =>
    `${BAR_BTN} ${active ? 'text-blue-600 dark:text-blue-400' : 'text-zinc-700 dark:text-zinc-200'}`;

  return (
    <>
      <div role="toolbar" aria-label="移动端批量操作栏" className="md:hidden fixed bottom-0 inset-x-0 z-35 border-t border-zinc-200 dark:border-zinc-800 bg-white/95 dark:bg-[#14171d]/95 backdrop-blur-md flex items-center px-1 pb-[env(safe-area-inset-bottom)] shadow-2xl">
        {!catalog.canEdit ? (
          <>
            <button type="button" onClick={ov.openExportSelection} className={`${BAR_BTN} text-blue-600 dark:text-blue-400`}>
              <Download className="w-5 h-5" /><span>导出选中</span>
            </button>
            {selectedCount >= 2 && selectedCount <= 4 && (
              <button type="button" onClick={ov.openCompareSelection} className={`${BAR_BTN} text-zinc-700 dark:text-zinc-200`}>
                <Columns2 className="w-5 h-5" /><span>并排对比</span>
              </button>
            )}
          </>
        ) : nav.section === 'trash' ? (
          <>
            <button type="button" onClick={() => void sel.handleBatchAction('restore')} className={`${BAR_BTN} text-blue-600 dark:text-blue-400`}>
              <RotateCcw className="w-5 h-5" /><span>恢复到相册</span>
            </button>
            {catalog.isAdmin && (
              <button type="button" onClick={ov.requestPurgeSelected} className={`${BAR_BTN} text-rose-600 dark:text-rose-400`}>
                <Trash2 className="w-5 h-5" /><span>移入废纸篓</span>
              </button>
            )}
          </>
        ) : (
          <>
            <button type="button" onClick={() => setSheet(sheet === 'move' ? null : 'move')} className={sheetBtn(sheet === 'move')}>
              <FolderInput className="w-5 h-5" /><span>移到目录</span>
            </button>
            <button type="button" onClick={() => void sel.handleBatchAction('favorite')} className={`${BAR_BTN} text-rose-600 dark:text-rose-400`}>
              <Heart className="w-5 h-5" /><span>收藏</span>
            </button>
            <button type="button" onClick={() => setSheet(sheet === 'organize' ? null : 'organize')} className={sheetBtn(sheet === 'organize')}>
              <Sparkles className="w-5 h-5" /><span>整理</span>
            </button>
            <button type="button" onClick={() => void sel.handleBatchAction('trash')} className={`${BAR_BTN} text-rose-600 dark:text-rose-400`}>
              <Trash2 className="w-5 h-5" /><span>回收站</span>
            </button>
            <button type="button" onClick={() => setSheet(sheet === 'more' ? null : 'more')} className={sheetBtn(sheet === 'more')}>
              <MoreHorizontal className="w-5 h-5" /><span>更多</span>
            </button>
          </>
        )}
      </div>

      {sheet && (
        <div className="md:hidden fixed inset-0 z-45 bg-black/50 backdrop-blur-xs flex flex-col justify-end" onClick={() => setSheet(null)}>
          <div role="dialog" aria-modal="true" aria-label="移动端批量操作面板" onClick={(e) => e.stopPropagation()} className="rounded-t-3xl bg-white dark:bg-zinc-900 border-t border-zinc-200 dark:border-zinc-800 max-h-[78vh] flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] shadow-2xl">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
              <div className="text-sm font-semibold">
                {sheet === 'move' ? `移动 / 复制 ${selectedCount} 项到相册目录`
                  : sheet === 'organize' ? `整理已选 ${selectedCount} 项`
                  : `更多操作（已选 ${selectedCount} 项）`}
              </div>
              <button type="button" onClick={() => setSheet(null)} aria-label="关闭操作面板" className="p-1.5 rounded-full hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto p-4 space-y-4 text-xs">
              {sheet === 'move' && (
                <>
                  <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 p-1 rounded-xl">
                    {(['move', 'copy'] as const).map((m) => (
                      <button key={m} type="button" onClick={() => setMoveMode(m)} className={`flex-1 py-1.5 rounded-lg font-medium transition-colors ${moveMode === m ? 'bg-white dark:bg-zinc-700 shadow-2xs' : 'text-zinc-500'}`}>
                        {m === 'move' ? '移动文件（改目录）' : '复制到目标'}
                      </button>
                    ))}
                  </div>
                  {recentFolders.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-zinc-500">最近常用目录</div>
                      <div className="flex flex-wrap gap-1.5">
                        {recentFolders.map((f) => (
                          <button
                            key={`recent-${f.libraryId}::${f.folderPath}`} type="button"
                            onClick={async () => { setSheet(null); await sel.moveSelectionToFolder(f.libraryId, f.folderPath, moveMode); }}
                            className="px-3 py-1.5 rounded-full bg-blue-50 dark:bg-blue-500/15 border border-blue-200 dark:border-blue-500/30 text-blue-700 dark:text-blue-300 font-medium"
                          >
                            {f.folderPath ? f.folderPath.split('/').pop() : f.label.trim()}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {catalog.folderTrees[0] && (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const name = newSubName.trim();
                        if (!name) return;
                        setSheet(null);
                        setNewSubName('');
                        await sel.createFolderAndMoveSelection(nav.activeFolder?.libraryId ?? catalog.folderTrees[0].libraryId, nav.activeFolder?.folderPath ?? '', name, moveMode).catch(() => {});
                      }}
                      className="flex gap-1.5"
                    >
                      <input value={newSubName} onChange={(e) => setNewSubName(e.target.value)} placeholder="新建目录，如 旅行/京都" className="flex-1 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none" />
                      <button type="submit" className="px-3 py-2 rounded-xl bg-blue-600 text-white font-medium flex items-center gap-1"><FolderPlus className="w-3.5 h-3.5" />新建</button>
                    </form>
                  )}
                  <div className="divide-y divide-zinc-100 dark:divide-zinc-800 rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
                    {flatFolders.map((f) => (
                      <button
                        key={`${f.libraryId}::${f.folderPath}`} type="button" disabled={Boolean(f.isLockedSealed)}
                        onClick={async () => { if (!f.isLockedSealed) { setSheet(null); await sel.moveSelectionToFolder(f.libraryId, f.folderPath, moveMode); } }}
                        className="w-full text-left px-3.5 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/70 flex items-center justify-between gap-2 disabled:opacity-40"
                      >
                        <span className="whitespace-pre truncate">{f.label}{f.isLockedSealed ? '（🔒 需先解锁）' : ''}</span>
                        {!f.isLockedSealed && <span className="text-[11px] text-zinc-400 tabular-nums shrink-0">{f.totalCount}</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {sheet === 'organize' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('markOrganized'); }} className="px-3 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-medium flex items-center justify-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />标记为已整理
                    </button>
                    <button type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('unmarkOrganized'); }} className="px-3 py-2.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 font-medium flex items-center justify-center gap-1.5">
                      移回待整理
                    </button>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Star className="w-3.5 h-3.5 text-amber-500" />批量评分</div>
                    <div className="grid grid-cols-6 gap-1.5">
                      {[1, 2, 3, 4, 5, 0].map((r) => (
                        <button key={r} type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('rate', { rating: r }); }} className="py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 font-medium hover:border-amber-400">
                          {r === 0 ? '清除' : `${r}★`}
                        </button>
                      ))}
                    </div>
                  </div>

                  {flatAlbums.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Album className="w-3.5 h-3.5 text-indigo-500" />加入虚拟精选集</div>
                      <div className="flex flex-wrap gap-1.5">
                        {flatAlbums.map((a) => (
                          <button key={a.id} type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('addToAlbum', { albumId: a.id }); }} className="px-3 py-1.5 rounded-full border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
                            {a.label.trim()} ({a.count})
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Tag className="w-3.5 h-3.5 text-emerald-500" />批量标签</span>
                      <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-lg text-[11px]">
                        {(['add', 'remove'] as const).map((m) => (
                          <button key={m} type="button" onClick={() => setTagMode(m)} className={`px-2 py-0.5 rounded ${tagMode === m ? `bg-white dark:bg-zinc-700 font-medium ${m === 'remove' ? 'text-rose-600' : ''}` : 'text-zinc-500'}`}>
                            {m === 'add' ? '添加' : '移除'}
                          </button>
                        ))}
                      </div>
                    </div>
                    {tagMode === 'add' && (
                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const p = newTagInput.trim();
                          if (!p) return;
                          setNewTagInput('');
                          setSheet(null);
                          await sel.handleBatchAction('addTag', { tagPath: p });
                        }}
                        className="flex gap-1.5"
                      >
                        <input value={newTagInput} onChange={(e) => setNewTagInput(e.target.value)} placeholder="输入新标签，如 旅行/海边" className="flex-1 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none" />
                        <button type="submit" className="px-3 py-2 rounded-xl bg-emerald-600 text-white font-medium">添加</button>
                      </form>
                    )}
                    {catalog.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {catalog.tags.map((t) => (
                          <button key={t.id} type="button" onClick={() => { setSheet(null); void sel.handleBatchAction(tagMode === 'add' ? 'addTag' : 'removeTag', { tagPath: t.path }); }} className="px-2.5 py-1 rounded-full border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800">
                            {tagMode === 'remove' ? '− ' : '+ '}#{t.path}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {sheet === 'more' && (
                <div className="grid grid-cols-1 gap-2">
                  {[
                    { show: true, label: '导出选中照片 / ZIP 打包下载', icon: <Download className="w-4 h-4 text-indigo-500" />, onClick: ov.openExportSelection },
                    { show: !nav.isViewingLockedFolder, label: '创建分享外链', icon: <Share2 className="w-4 h-4 text-blue-500" />, onClick: ov.openShareSelection },
                    { show: selectedCount >= 2 && selectedCount <= 4, label: '并排放大对比（2–4 张）', icon: <Columns2 className="w-4 h-4 text-sky-500" />, onClick: ov.openCompareSelection },
                    { show: true, label: '批量修正拍摄时间 / 地点', icon: <CalendarClock className="w-4 h-4 text-teal-500" />, onClick: ov.openBatchDateSelection },
                    { show: true, label: '取消收藏选中项', icon: <HeartOff className="w-4 h-4 text-zinc-400" />, extraCls: 'text-zinc-600 dark:text-zinc-300', onClick: () => void sel.handleBatchAction('unfavorite') },
                  ]
                    .filter((item) => item.show)
                    .map((item) => (
                      <button key={item.label} type="button" onClick={() => { setSheet(null); item.onClick(); }} className={`${MORE_BTN} ${item.extraCls ?? ''}`}>
                        {item.icon}{item.label}
                      </button>
                    ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
