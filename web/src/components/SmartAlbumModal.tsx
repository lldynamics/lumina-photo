import React, { useEffect, useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useResource } from '../hooks/useResource';
import { findAlbumById, flattenFolderTrees, formatFolderKey } from '../lib/folderTree';
import { inheritedScope, ruleLabels, ruleScope } from '../lib/smartRules';
import { canSaveTagRule } from '../lib/tagSpaces';
import { useAsyncAction } from '../hooks/useAsync';
import { api } from '../lib/api';
import type { MediaFilterParams, MediaType, SmartAlbum, TagItem } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { BTN_SECONDARY, Field, INPUT_CLS, Notice } from './shared/ui';

const ICONS = [
  { id: 'sparkles', label: '智能' }, { id: 'star', label: '星级' },
  { id: 'heart', label: '收藏' }, { id: 'film', label: '视频' },
  { id: 'camera', label: '相机' }, { id: 'smartphone', label: '手机' },
  { id: 'map-pin', label: '地点' }, { id: 'clock', label: '时间' },
];

export const SmartAlbumModal: React.FC<{
  open: boolean;
  editing: SmartAlbum | null;
  initialFilter?: MediaFilterParams;
  tags: TagItem[];
  onClose: () => void;
  onSaved: (smartAlbums: SmartAlbum[], createdId?: number) => void;
}> = ({ open, editing, initialFilter, tags, onClose, onSaved }) => {
  const catalog = useCatalog();
  const seed = editing?.filter ?? initialFilter;
  const rulePaths = useMemo(() => [...new Set(tags.filter(t => t.space !== 'personal').map(t => t.path))], [tags]);
  const invalidTag = !canSaveTagRule(seed?.tagId, tags);
  const seedTagPath = seed?.tagId === undefined ? seed?.tagPath
    : tags.find(t => t.id === seed.tagId && t.space !== 'personal')?.path;
  const originalScope = inheritedScope(seed);
  const hasScope = Object.keys(originalScope).length > 0;
  const restricted = catalog.authStatus?.currentUser?.allowedLibraryIds;
  const initialScope = hasScope ? 'current' : restricted ? (restricted.length === 1 ? `library:${restricted[0]}` : '') : 'all';
  const [scope, setScope] = useState(initialScope);
  const [includeSubfolders, setIncludeSubfolders] = useState(seed?.includeSubfolders ?? true);
  const [maxSizeMb, setMaxSizeMb] = useState('');
  const folders = useMemo(() => flattenFolderTrees(catalog.folderTrees).filter(f => !f.isLockedSealed), [catalog.folderTrees]);
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('sparkles');
  const [mediaType, setMediaType] = useState<MediaType | ''>('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [minRating, setMinRating] = useState(0);
  const [screenshotsOnly, setScreenshotsOnly] = useState(false);
  const [group, setGroup] = useState(false);
  const [outside, setOutside] = useState(false);
  const [city, setCity] = useState('');
  const [rawOnly, setRawOnly] = useState(false);
  const [hasLivePhotoOnly, setHasLivePhotoOnly] = useState(false);
  const [minSizeMb, setMinSizeMb] = useState('');
  const [recentDays, setRecentDays] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [tagPath, setTagPath] = useState('');
  const [confirmedPath, setConfirmedPath] = useState(false);
  const [location, setLocation] = useState('');
  const [search, setSearch] = useState('');
  const act = useAsyncAction('保存失败');
  const { clearError } = act;

  useEffect(() => {
    if (!open) return;
    const f = editing?.filter ?? initialFilter ?? {};
    setScope(initialScope);
    setIncludeSubfolders(f.folderPath !== undefined ? Boolean(f.includeSubfolders) : true);
    setMaxSizeMb(f.maxFileSizeBytes ? String(f.maxFileSizeBytes / 1048576) : '');
    setName(editing?.name ?? ''); setIcon(editing?.icon ?? 'sparkles');
    setMediaType(f.mediaType ?? ''); setFavoriteOnly(Boolean(f.favoriteOnly));
    setMinRating(f.minRating ?? 0); setScreenshotsOnly(Boolean(f.screenshotsOnly));
    setGroup(!!f.groupPhotosOnly); setOutside(!!f.outsideAlbumsOnly); setCity(f.city ?? '');
    setRawOnly(Boolean(f.rawOnly)); setHasLivePhotoOnly(Boolean(f.hasLivePhotoOnly));
    setMinSizeMb(f.minFileSizeBytes ? String(f.minFileSizeBytes / (1024 * 1024)) : '');
    setRecentDays(f.recentDays ? String(f.recentDays) : '');
    setDateFrom(f.dateFrom ?? ''); setDateTo(f.dateTo ?? '');
    setTagPath(seedTagPath ?? '');
    setConfirmedPath(false);
    setLocation(f.location ?? ''); setSearch(f.search ?? '');
    clearError();
  }, [clearError, open, editing, initialFilter, initialScope, seedTagPath]);

  const buildRule = () => {
    const filter = ruleScope(scope, seed, includeSubfolders);
    const max = Number(maxSizeMb);
    if (Number.isFinite(max) && max > 0) filter.maxFileSizeBytes = Math.round(max * 1048576);
    if (mediaType === 'photo' || mediaType === 'video') filter.mediaType = mediaType;
    if (favoriteOnly) filter.favoriteOnly = true;
    if (minRating > 0) filter.minRating = minRating;
    if (screenshotsOnly) filter.screenshotsOnly = true;
    if (group) filter.groupPhotosOnly = true;
    if (outside) filter.outsideAlbumsOnly = true;
    if (city.trim()) filter.city = city.trim();
    if (rawOnly) filter.rawOnly = true;
    if (hasLivePhotoOnly) filter.hasLivePhotoOnly = true;
    const mb = Number(minSizeMb);
    if (Number.isFinite(mb) && mb > 0) filter.minFileSizeBytes = Math.round(mb * 1024 * 1024);
    const rd = Number(recentDays);
    if (Number.isFinite(rd) && rd > 0) filter.recentDays = Math.round(rd);
    if (dateFrom.trim()) filter.dateFrom = dateFrom.trim();
    if (dateTo.trim()) filter.dateTo = dateTo.trim();
    if (tagPath.trim()) filter.tagPath = tagPath.trim();
    if (location.trim()) filter.location = location.trim();
    if (search.trim()) filter.search = search.trim();

    return filter;
  };

  const filter = buildRule();
  const libraryName = catalog.libraries.find(lib => lib.id === filter.libraryId)?.name;
  const albumName = filter.albumId && findAlbumById(catalog.albums, filter.albumId)?.name;
  const summary = ruleLabels(filter, libraryName, albumName || undefined);
  if (scope === 'all') summary.unshift('全部可访问图库');
  const missingLibrary = filter.libraryId !== undefined && (!libraryName || (restricted && !restricted.includes(filter.libraryId)));
  const convertingTag = seed?.tagId !== undefined && !invalidTag && tagPath === seedTagPath;
  const invalid = invalidTag ? '个人标签或已失效的标签不能存为共享智能相册'
    : convertingTag && !confirmedPath ? '请确认按路径匹配后再预览'
    : !scope || (restricted && filter.libraryId === undefined) ? '请指定已授权的图库'
    : filter.matchNone || missingLibrary ? '当前范围不可用或条件冲突，请明确选择新的查找范围'
    : dateFrom && dateTo && dateFrom > dateTo ? '起始日期不能晚于结束日期'
    : Number(maxSizeMb) > 0 && Number(minSizeMb) > Number(maxSizeMb) ? '最小体积不能超过最大体积'
    : !Object.keys(filter).length ? '请至少选择一个范围或筛选条件' : '';
  const key = open && !invalid ? JSON.stringify([filter, catalog.privacyRefreshNonce, catalog.authScope]) : null;
  const preview = useResource(key, async signal => {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, 280);
      signal.addEventListener('abort', () => { window.clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    return (await api.getTimelineBuckets(filter, signal)).totalCount;
  });
  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return act.setError('请输入智能相册名称');
    if (invalid || preview.loading || preview.error || preview.data === undefined) return;

    const ok = await act.run(async () => {
      if (editing) {
        onSaved((await api.updateSmartAlbum(editing.id, { name: cleanName, icon, filter })).smartAlbums, editing.id);
      } else {
        const res = await api.createSmartAlbum({ name: cleanName, icon, filter });
        onSaved(res.smartAlbums, res.id);
      }
      return true;
    });
    if (ok) onClose();
  };

  const toggles = [
    { checked: favoriteOnly, set: setFavoriteOnly, label: '仅已收藏' },
    { checked: screenshotsOnly, set: setScreenshotsOnly, label: '仅手机截屏' },
    { checked: group, set: setGroup, label: '合照（至少两张人脸）' },
    { checked: outside, set: setOutside, label: '未入精选集' },
    { checked: rawOnly, set: setRawOnly, label: '仅 RAW 原图' },
    { checked: hasLivePhotoOnly, set: setHasLivePhotoOnly, label: '仅实况照片' },
  ];

  return (
    <ModalShell
      open={open} onClose={onClose} disableClose={act.busy} onEscape={onClose}
      ariaLabel="智能相册" title={editing ? '编辑智能相册' : '新建动态智能相册'}
      subtitle="设定筛选条件后，新导入的照片符合规则会自动归入其中"
      icon={<Sparkles className="w-5 h-5 text-indigo-500" />} maxWidthClass="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="px-5 pb-5 space-y-4 text-sm min-h-0 overflow-y-auto">
        <div aria-live="polite" className="sticky top-0 z-10 bg-white dark:bg-zinc-900 py-3 border-b border-zinc-200 dark:border-zinc-800 space-y-1">
          <p className="text-sm font-medium break-words max-h-24 overflow-y-auto">
            {summary.join(' · ')}
          </p>
          {convertingTag ? <label className="flex items-start gap-2 py-1 text-xs">
            <input type="checkbox" checked={confirmedPath} onChange={e => setConfirmedPath(e.target.checked)} />
            改按路径匹配，包含可见的同名共享标签、受保护标签及子标签，不含个人标签。
          </label> : catalog.tagSpacesSupported && tagPath &&
            <p className="text-xs text-zinc-500">按路径匹配可见的共享和受保护标签及子标签，不含个人标签。</p>}
          {preview.error
            ? <div className="text-rose-600 dark:text-rose-300 text-xs">{preview.error} <button type="button" onClick={preview.reload} className="underline">重试</button></div>
            : <p className="text-xs text-zinc-600 dark:text-zinc-300">{invalid || (preview.loading ? '正在计算匹配数…' : `当前匹配 ${preview.data?.toLocaleString()} 项`)}</p>}
        </div>
        <Field label="查找范围">
          <select value={scope} onChange={e => {
            const next = e.target.value;
            setScope(next);
            setIncludeSubfolders(next === 'current' ? Boolean(seed?.includeSubfolders) : true);
          }} className={INPUT_CLS}>
            {!scope && <option value="" disabled>请选择图库</option>}
            {hasScope && <option value="current">沿用当前范围 · {ruleLabels(scope === 'current' ? ruleScope('current', seed, includeSubfolders) : originalScope, catalog.libraries.find(lib => lib.id === seed?.libraryId)?.name).join(' · ')}</option>}
            {!restricted && <option value="all">全部可访问图库</option>}
            {catalog.libraries.map(lib => <option key={lib.id} value={`library:${lib.id}`}>图库 · {lib.name}</option>)}
            <optgroup label="指定照片目录">
              {folders.map(f => <option key={formatFolderKey(f.libraryId, f.folderPath)} value={formatFolderKey(f.libraryId, f.folderPath)}>{f.libraryName} / {f.folderPath || '根目录'}</option>)}
            </optgroup>
          </select>
        </Field>
        {filter.folderPath !== undefined && <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeSubfolders} onChange={e => setIncludeSubfolders(e.target.checked)} />包含子相册
        </label>}
        <Field label="关键词（可选）">
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="文件名、目录、备注或识别出的文字" className={INPUT_CLS} />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="智能相册名称" className="sm:col-span-2">
            <input autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="如：近一年 5 星精选、待修 RAW..." className={INPUT_CLS} />
          </Field>
          <Field label="图标分类">
            <select value={icon} onChange={(e) => setIcon(e.target.value)} className={INPUT_CLS}>
              {ICONS.map((ic) => <option key={ic.id} value={ic.id}>{ic.label}</option>)}
            </select>
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="媒体类型">
            <select value={mediaType} onChange={(e) => setMediaType(e.target.value as MediaType | '')} className={INPUT_CLS}>
              <option value="">全部（照片+视频）</option>
              <option value="photo">仅照片</option>
              <option value="video">仅视频</option>
            </select>
          </Field>
          <Field label="最低评分">
            <select value={minRating} onChange={(e) => setMinRating(Number(e.target.value))} className={INPUT_CLS}>
              <option value={0}>不限星级</option>
              <option value={1}>1 星及以上</option>
              <option value={2}>2 星及以上</option>
              <option value={3}>3 星及以上</option>
              <option value={4}>4 星及以上</option>
              <option value={5}>仅 5 星</option>
            </select>
          </Field>
        </div>

        <div className="flex flex-wrap gap-3 pt-1">
          {toggles.map((t) => (
            <label key={t.label} className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={t.checked} onChange={(e) => t.set(e.target.checked)} />
              <span>{t.label}</span>
            </label>
          ))}
        </div>

        <details className="space-y-3">
          <summary className="cursor-pointer py-2 font-medium">更多条件 · 体积、日期、标签和地点</summary>
          <div className="grid grid-cols-2 gap-3">
          <Field label="最小文件体积 (MB，可选)">
            <input type="number" min={0} step="any" value={minSizeMb} onChange={(e) => setMinSizeMb(e.target.value)} placeholder="例如 100 表示 ≥100MB" className={INPUT_CLS} />
          </Field>
          <Field label="最大文件体积 (MB，可选)">
            <input type="number" min={0} step="any" value={maxSizeMb} onChange={e => setMaxSizeMb(e.target.value)} placeholder="不限" className={INPUT_CLS} />
          </Field>
          <Field label="最近天数窗口" className="col-span-2">
            <select value={recentDays} onChange={(e) => setRecentDays(e.target.value)} className={INPUT_CLS}>
              <option value="">不限时间</option>
              {recentDays && ![7, 30, 90, 365].includes(Number(recentDays)) && <option value={recentDays}>近 {recentDays} 天</option>}
              <option value="7">近 7 天</option>
              <option value="30">近 30 天</option>
              <option value="90">近 90 天</option>
              <option value="365">近 1 年</option>
            </select>
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="起始日期 (可选)">
            <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className={INPUT_CLS} />
          </Field>
          <Field label="结束日期 (可选)">
            <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className={INPUT_CLS} />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="包含标签 (可选)">
            <select value={tagPath} onChange={(e) => setTagPath(e.target.value)} className={INPUT_CLS}>
              <option value="">不限标签</option>
              {tagPath && !rulePaths.includes(tagPath) && <option value={tagPath}>#{tagPath}（原规则）</option>}
              {rulePaths.map(path => <option key={path} value={path}>#{path}</option>)}
            </select>
            {catalog.tagSpacesSupported && <span className="text-[11px] text-zinc-500">仅支持共享和受保护标签。</span>}
          </Field>
          <Field label="城市 (可选)">
            <input aria-label="城市" value={city} maxLength={100} onChange={e => setCity(e.target.value)} placeholder="城市，如北京" className={INPUT_CLS} />
          </Field>
          <Field label="地点名称 (可选)">
            <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="如 中国 · 北京" className={INPUT_CLS} />
          </Field>
        </div>

        </details>

        <Notice tone="error">{act.error}</Notice>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" disabled={act.busy} onClick={onClose} className={BTN_SECONDARY}>取消</button>
          <button type="submit" disabled={act.busy || !!invalid || preview.loading || !!preview.error || preview.data === undefined} className="px-4 py-2 rounded-xl font-medium bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
            {act.busy ? '保存中...' : editing ? '保存规则' : '创建智能相册'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};
