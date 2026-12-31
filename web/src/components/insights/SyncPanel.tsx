import { useSessionProofVersion } from '../../hooks/useSessionProofVersion';
import { useMemo, useState } from 'react';
import { ChevronRight, Images, LayoutList, MonitorSmartphone, Play, Plus } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { formatDuration, mediaThumbSmUrl } from '../../lib/format';
import { kindNames, reviewConflict, valueFor, type Entry, type ItemKind, type Replica } from '../../lib/mobileSync';
import { MediaPicker } from '../shared/MediaPicker';
import { SyncEditor } from './SyncEditor';

function describe(entry: Entry) {
  switch (entry.kind) {
    case 'progress': return '播放到 ' + formatDuration(valueFor(entry, 'progress').seconds * 1000);
    case 'adjust': {
      const value = valueFor(entry, 'adjust');
      return value.filter + ' · ' + value.ratio;
    }
    case 'review': {
      const value = valueFor(entry, 'review');
      if (reviewConflict(value)) return '保留与待复核冲突';
      if (value.pending) return '待复核';
      return value.kept.length || value.ignored.length ? '保留 ' + value.kept.length + ' 组 · 忽略 ' + value.ignored.length + ' 组' : '已完成';
    }
    case 'wall': return valueFor(entry, 'wall').source === 'nas' ? 'NAS 图库' : '全部照片';
    default: return '';
  }
}

export function SyncPanel({ replica, reload, loading }: { replica: Replica; reload: () => void; loading: boolean }) {
  useSessionProofVersion();
  const { canEdit } = useCatalog();
  const { toolDialog, setToolDialog, openLightbox } = useOverlay();
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const readonly = !canEdit || replica.readonly;
  const wall = replica.records.get('wall');
  const bookmark = wall && replica.photos.get(wall.item);
  const entries = useMemo(() => Array.from(replica.records.values()).reverse().filter(e =>
    e.kind !== 'layout' && e.kind !== 'wall' && replica.photos.has(e.item)), [replica]);
  const records = entries.filter(e => (!filter || e.kind === filter) &&
    replica.photos.get(e.item)!.filename.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const target = toolDialog?.kind === 'syncItem' ? toolDialog : null;
  const layoutOpen = toolDialog?.kind === 'syncLayout';
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 justify-between flex-wrap">
        <p className="tool-muted flex-1 min-w-[10rem]">
          {readonly ? '当前账号只读，可查看同步内容。' : '仅同步到当前账号。手机开启同步后，下一次同步时会接收修改。原文件保持不变。'}
        </p>
        {!readonly && <button type="button" disabled={loading} className="tool-primary" onClick={() => setToolDialog({ kind: 'syncPicker' })}>
          <Plus />选择照片或视频
        </button>}
      </div>
      <div className="grid gap-3 @min-[42rem]:grid-cols-2">
        <div className="tool-card p-3 flex items-center gap-3">
          {bookmark && wall ? <>
            <button type="button" className="shrink-0" aria-label="打开上次浏览的项目"
              onClick={() => openLightbox(bookmark, [bookmark], { boundary: false })}>
              <img src={mediaThumbSmUrl(bookmark.id, undefined, bookmark.mtimeMs)} alt="" className="size-16 rounded-xl object-cover" />
            </button>
            <button type="button" disabled={loading} className="min-w-0 flex-1 text-left" onClick={() => setToolDialog({ kind: 'syncItem', item: bookmark, tab: 'wall' })}>
              <span className="block font-medium text-sm">上次浏览 · {describe(wall)}</span>
              <span className="tool-muted block truncate">{bookmark.filename}</span>
            </button>
            <button type="button" className="tool-icon" disabled={loading} aria-label="接着查看"
              onClick={() => bookmark.mediaType === 'video' ? setToolDialog({ kind: 'syncItem', item: bookmark, tab: 'progress' }) :
                openLightbox(bookmark, [bookmark], { boundary: false })}><Play /></button>
          </> : <>
            <MonitorSmartphone className="size-12 shrink-0 rounded-xl p-3 bg-blue-50 text-blue-600 dark:bg-blue-950 dark:text-blue-300" />
            <div><h3 className="text-sm font-medium">浏览位置</h3>
              <p className="tool-muted">{readonly ? '暂无浏览记录' : '选择一项，设置下次接着看的位置。'}</p></div>
          </>}
        </div>
        <button type="button" disabled={loading} className="tool-card p-3 flex items-center gap-3 text-left hover:border-blue-400" onClick={() => setToolDialog({ kind: 'syncLayout' })}>
          <LayoutList className="size-12 rounded-xl shrink-0 p-3 bg-violet-50 text-violet-600 dark:bg-violet-950 dark:text-violet-300" />
          <span className="flex-1">
            <span className="font-medium text-sm block">相册布局</span>
            <span className="tool-muted">手机分区顺序、显示与置顶</span>
          </span>
          <ChevronRight className="size-4" />
        </button>
      </div>
      <div className="tool-card p-3 sm:p-4">
        <div className="flex flex-wrap gap-2 items-center mb-2">
          <h3 className="font-semibold mr-auto">同步记录 · {records.length}</h3>
          <select aria-label="同步类型" value={filter} className="tool-field" onChange={e => { setFilter(e.target.value); setLimit(30); }}>
            <option value="">全部类型</option>
            <option value="progress">播放进度</option>
            <option value="review">挑片记录</option>
            <option value="adjust">照片调整</option>
          </select>
          {!!entries.length && <input className="tool-field w-full @min-[36rem]:w-48" type="search" placeholder="搜索文件名"
            aria-label="搜索同步记录" value={query} onChange={e => { setQuery(e.target.value); setLimit(30); }} />}
        </div>
        {records.length ? (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {records.slice(0, limit).map(e => {
              const item = replica.photos.get(e.item)!;
              return (
                <button type="button" disabled={loading} key={e.revision} className="w-full text-left flex gap-3 items-center py-2.5 group"
                  onClick={() => setToolDialog({ kind: 'syncItem', item, tab: e.kind as ItemKind })}>
                  <img src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)} className="size-14 rounded-lg object-cover" loading="lazy" alt="" />
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-medium truncate group-hover:text-blue-600">{item.filename}</span>
                    <span className="tool-muted">{kindNames[e.kind]} · {describe(e)}</span>
                  </span>
                  <ChevronRight className="size-4 text-zinc-400" />
                </button>
              );
            })}
            {limit < records.length && <button type="button" className="tool-btn w-full" onClick={() => setLimit(n => n + 30)}>更多记录</button>}
          </div>
        ) : (
          <div className="py-8 text-center space-y-2">
            <Images className="size-8 text-zinc-400 mx-auto" />
            <p className="tool-muted">{entries.length ? '没有匹配的同步记录' : '还没有播放进度、挑片记录或照片调整'}</p>
          </div>
        )}
      </div>
      {toolDialog?.kind === 'syncPicker' && !readonly && (
        <MediaPicker title="选择要同步的项目" onChoose={item => setToolDialog({ kind: 'syncItem', item })} />
      )}
      {(layoutOpen || target) && (
        <SyncEditor key={target?.item.id ?? 'layout'} item={target?.item ?? null} loading={loading}
          initialKind={layoutOpen ? 'layout' : target?.tab ?? 'wall'} replica={replica} readonly={readonly} reload={reload} />
      )}
    </div>
  );
}
