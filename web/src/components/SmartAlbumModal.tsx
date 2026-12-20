import React, { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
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
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('sparkles');
  const [mediaType, setMediaType] = useState<MediaType | ''>('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [minRating, setMinRating] = useState(0);
  const [screenshotsOnly, setScreenshotsOnly] = useState(false);
  const [rawOnly, setRawOnly] = useState(false);
  const [hasLivePhotoOnly, setHasLivePhotoOnly] = useState(false);
  const [minSizeMb, setMinSizeMb] = useState('');
  const [recentDays, setRecentDays] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [tagPath, setTagPath] = useState('');
  const [location, setLocation] = useState('');
  const [search, setSearch] = useState('');
  const act = useAsyncAction('保存失败');

  useEffect(() => {
    if (!open) return;
    const f = editing?.filter ?? initialFilter ?? {};
    setName(editing?.name ?? ''); setIcon(editing?.icon ?? 'sparkles');
    setMediaType(f.mediaType ?? ''); setFavoriteOnly(Boolean(f.favoriteOnly));
    setMinRating(f.minRating ?? 0); setScreenshotsOnly(Boolean(f.screenshotsOnly));
    setRawOnly(Boolean(f.rawOnly)); setHasLivePhotoOnly(Boolean(f.hasLivePhotoOnly));
    setMinSizeMb(f.minFileSizeBytes ? String(f.minFileSizeBytes / (1024 * 1024)) : '');
    setRecentDays(f.recentDays ? String(f.recentDays) : '');
    setDateFrom(f.dateFrom ?? ''); setDateTo(f.dateTo ?? '');
    setTagPath(f.tagPath ?? ''); setLocation(f.location ?? ''); setSearch(f.search ?? '');
    act.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, initialFilter]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return act.setError('请输入智能相册名称');
    if (dateFrom.trim() && dateTo.trim() && dateFrom.trim() > dateTo.trim()) return act.setError('起始日期不能晚于结束日期');

    const seed = editing?.filter ?? initialFilter;
    const filter: MediaFilterParams = {};
    if (seed?.matchNone) filter.matchNone = true;
    if (seed?.personId) filter.personId = seed.personId;
    if (seed?.inboxOnly) filter.inboxOnly = true;
    if (seed?.maxFileSizeBytes) filter.maxFileSizeBytes = seed.maxFileSizeBytes;
    if (seed?.libraryId !== undefined) filter.libraryId = seed.libraryId;
    if (seed?.folderPath !== undefined) {
      filter.folderPath = seed.folderPath;
      if (seed.includeSubfolders !== undefined) filter.includeSubfolders = seed.includeSubfolders;
    }
    if (seed?.albumId !== undefined) {
      filter.albumId = seed.albumId;
      if (seed.includeSubAlbums !== undefined) filter.includeSubAlbums = seed.includeSubAlbums;
    }
    if (mediaType === 'photo' || mediaType === 'video') filter.mediaType = mediaType;
    if (favoriteOnly) filter.favoriteOnly = true;
    if (minRating > 0) filter.minRating = minRating;
    if (screenshotsOnly) filter.screenshotsOnly = true;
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

    if (Object.keys(filter).length === 0) return act.setError('请至少设置一项筛选条件（如星级、类型、时间窗口、标签或关键词）');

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
      <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs max-h-[78vh] overflow-y-auto">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="智能相册名称" className="sm:col-span-2">
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="如：近一年 5 星精选、待修 RAW..." className={INPUT_CLS} />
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

        <div className="grid grid-cols-2 gap-3">
          <Field label="最小文件体积 (MB，可选)">
            <input type="number" min={0} step="any" value={minSizeMb} onChange={(e) => setMinSizeMb(e.target.value)} placeholder="例如 100 表示 ≥100MB" className={INPUT_CLS} />
          </Field>
          <Field label="最近天数窗口">
            <select value={recentDays} onChange={(e) => setRecentDays(e.target.value)} className={INPUT_CLS}>
              <option value="">不限时间</option>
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
              {tags.map((t) => <option key={t.id} value={t.path}>#{t.path}</option>)}
            </select>
          </Field>
          <Field label="地点名称 (可选)">
            <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="如 中国 · 北京" className={INPUT_CLS} />
          </Field>
        </div>

        <Field label="关键词 (可选)">
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="匹配文件名、相机型号、目录或备注..." className={INPUT_CLS} />
        </Field>

        <Notice tone="error">{act.error}</Notice>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" disabled={act.busy} onClick={onClose} className={BTN_SECONDARY}>取消</button>
          <button type="submit" disabled={act.busy} className="px-4 py-2 rounded-xl font-medium bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
            {act.busy ? '保存中...' : editing ? '保存规则' : '创建智能相册'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};
