import { debugFallback } from '../../lib/debug';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera, Copy, FolderOpen, ImagePlus, MapPin, Pencil,
  Plus, ScanFace, ScanSearch, ScanText, Tag, X,
} from 'lucide-react';
import { useSheetDrag } from '../../hooks/useSheetDrag';
import { useCopyText } from '../../hooks/useAsync';
import { api } from '../../lib/api';
import type { CatalogChange } from '../../lib/catalogRefresh';
import { flattenAlbumOptions, flattenFolderTrees, formatFolderKey, parseFolderKey } from '../../lib/folderTree';
import { faceThumbUrl, formatBytes, toDatetimeLocalValue } from '../../lib/format';
import { selectedTag, typedTag, type BatchEditOptions } from '../../lib/tagEdits';
import { tagLabelMap } from '../../lib/tagSpaces';
import type {
  AlbumNode, BatchActionType, LibraryFolderTree, LibraryStats,
  MediaDetail, MediaItem, MediaMetadataPatch, PersonSummary, TagItem,
} from '../../lib/types';
import { HistoricalDateSection } from '../HistoricalDateFields';

interface LightboxInfoDrawerProps {
  detail: MediaDetail | null;
  detailFailed: boolean;
  onRetryDetail: () => void;
  readOnly: boolean;
  savingMeta: boolean;
  folderTrees: LibraryFolderTree[];
  albums: AlbumNode[];
  tags: TagItem[];
  tagSpacesSupported?: boolean;
  showFaceBoxes: boolean;
  onToggleFaceBoxes: () => void;
  hoveredFaceId: number | null;
  onHoverFace: (id: number | null) => void;
  editingFaceId: number | null;
  onChangeEditingFaceId: (id: number | null) => void;
  onCloseDrawer: () => void;
  onCloseLightbox: () => void;
  onDetailUpdated: (updated: MediaDetail) => void;
  onApplyBatch: (action: BatchActionType, extra?: BatchEditOptions) => Promise<void>;
  onApplySingleUpdate: (payload: MediaMetadataPatch, opts?: { rethrow?: boolean }) => Promise<void>;
  onMoveToFolder?: (mediaId: number, targetLibraryId: number, targetFolderPath: string) => Promise<void>;
  onSetFolderCover?: (libraryId: number, folderPath: string, mediaId: number) => Promise<void>;
  onJumpToPerson?: (personId: number) => void;
  onFindVisualSimilar?: (item: MediaItem) => void;
  onMutated: (opts: { change: CatalogChange; structural?: boolean; stats?: LibraryStats }) => void;
  onNotify?: (msg: string) => void;
}

const DARK_FIELD = 'w-full min-w-0 px-2.5 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none';

export const LightboxInfoDrawer: React.FC<LightboxInfoDrawerProps> = ({
  detail, detailFailed, onRetryDetail, readOnly, savingMeta, folderTrees, albums, tags, tagSpacesSupported = false,
  showFaceBoxes, onToggleFaceBoxes, hoveredFaceId, onHoverFace, editingFaceId, onChangeEditingFaceId,
  onCloseDrawer, onCloseLightbox, onDetailUpdated, onApplyBatch, onApplySingleUpdate,
  onMoveToFolder, onSetFolderCover, onJumpToPerson, onFindVisualSimilar, onMutated, onNotify,
}) => {
  const [notesDraft, setNotesDraft] = useState<string | null>(null);
  const [dateDraft, setDateDraft] = useState<string | null>(null);
  const savedDate = detail ? toDatetimeLocalValue(detail.takenAt) : '';
  const [tagInput, setTagInput] = useState('');
  // Detail may precede the catalogue, or contain a folder-scoped tag not
  // available to the global picker. Both sources participate in name checks.
  const knownTags = useMemo(() => {
    const byId = new Map([...tags, ...(detail?.tags ?? [])].map(tag => [tag.id, tag]));
    return Array.from(byId.values());
  }, [detail?.tags, tags]);
  const tagDraft = typedTag(tagInput, knownTags, tagSpacesSupported);
  const tagLabels = useMemo(() => tagLabelMap(knownTags), [knownTags]);
  const availableTags = useMemo(() => {
    const attached = new Set(detail?.tags.map(tag => tag.id));
    return tags.filter(tag => !attached.has(tag.id));
  }, [detail, tags]);
  const [peopleOptions, setPeopleOptions] = useState<PersonSummary[] | null>(null);
  const [reassignTargetId, setReassignTargetId] = useState('__new__');
  const [reassignNewName, setReassignNewName] = useState('');
  const [reassigning, setReassigning] = useState(false);
  const moving = useRef(false);
  const [movingFolder, setMovingFolder] = useState(false);
  const { offset: sheetDragY, handlers: sheetHandlers } = useSheetDrag(
    true, onCloseDrawer, '(min-width: 48rem), (vertical-viewport-segments: 2) and (min-height: 40rem)',
  );
  const { copy } = useCopyText();

  // Only clear an acknowledged draft. Another field or an earlier save may
  // finish while the user is still typing.
  useEffect(() => {
    setNotesDraft(draft => draft?.trim() === (detail?.notes ?? '') ? null : draft);
  }, [detail?.notes]);
  useEffect(() => {
    setDateDraft(draft => draft === savedDate ? null : draft);
  }, [savedDate]);

  const currentDetail = useRef(detail?.id);
  useEffect(() => {
    currentDetail.current = detail?.id;
    setReassignNewName('');
    return () => { currentDetail.current = undefined; };
  }, [detail?.id]);

  const flatAlbums = useMemo(() => flattenAlbumOptions(albums), [albums]);
  const flatFolders = useMemo(() => flattenFolderTrees(folderTrees), [folderTrees]);

  const exifMeta = detail ? [
    `尺寸: ${detail.width} × ${detail.height}`,
    `大小: ${formatBytes(detail.fileSize)}`,
    detail.focalLength ? `焦距: ${detail.focalLength}` : '',
    detail.aperture ? `光圈: ${detail.aperture}` : '',
    detail.shutterSpeed ? `快门: ${detail.shutterSpeed}` : '',
    detail.iso ? `ISO: ${detail.iso}` : '',
  ].filter(Boolean) : [];

  return (
    <div
      className="photo-info fixed inset-0 z-40 max-md:safe-inline md:static md:shrink-0 md:z-auto flex flex-col justify-end md:block bg-black/55 md:bg-transparent backdrop-blur-xs md:backdrop-blur-none"
      onClick={(e) => { if (e.target === e.currentTarget) onCloseDrawer(); }}
    >
      <aside
        style={sheetDragY > 0 ? { transform: `translateY(${sheetDragY}px)` } : undefined}
        className={`w-full md:w-80 lg:w-96 bg-zinc-950/92 backdrop-blur-xl border-t md:border-t-0 md:border-l border-white/10 rounded-t-3xl md:rounded-none max-h-[86dvh] md:max-h-none md:h-full flex flex-col overflow-hidden text-xs shadow-2xl md:shadow-none ${sheetDragY > 0 ? '' : 'transition-transform duration-150'}`}
      >
        <div
          {...sheetHandlers}
          className="shrink-0 touch-none px-4 pt-2 md:pt-[max(1rem,env(safe-area-inset-top))] pb-2.5 border-b border-zinc-800/80 md:border-b-0"
        >
          <div className="sheet-handle md:hidden flex justify-center pb-2">
            <span className="w-10 h-1 rounded-full bg-zinc-700" />
          </div>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">整理与拍摄参数</h3>
            <button type="button" onClick={onCloseDrawer} aria-label="关闭信息抽屉" className="p-2 -mr-1 rounded-lg hover:bg-zinc-800 text-zinc-400">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-4 pt-3 md:pt-1 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-5">

      {detail ? (
        <>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400 font-medium">所在相册文件夹</span>
              {!readOnly && detail.folderPath && onSetFolderCover && (
                <button type="button" onClick={() => void onSetFolderCover(detail.libraryId, detail.folderPath, detail.id)} className="text-[11px] text-blue-400 hover:underline flex items-center gap-1">
                  <ImagePlus className="w-3 h-3" />设为该文件夹封面
                </button>
              )}
            </div>
            <div className="px-2.5 py-1.5 rounded-lg bg-zinc-800/80 border border-zinc-700/70 text-zinc-200 font-mono text-[11px] truncate">
              {detail.folderPath || '根目录'}
            </div>
            {!readOnly && flatFolders.length > 0 && onMoveToFolder && (
              <select
                aria-label="移动到文件夹" disabled={movingFolder}
                value={formatFolderKey(detail.libraryId, detail.folderPath)}
                onChange={async (e) => {
                  const target = parseFolderKey(e.target.value);
                  if (!target || (target.libraryId === detail.libraryId && target.folderPath === detail.folderPath)) return;
                  if (moving.current) return;
                  moving.current = true;
                  setMovingFolder(true);
                  try {
                    await onMoveToFolder(detail.id, target.libraryId, target.folderPath);
                    onDetailUpdated(await api.getMediaDetail(detail.id));
                  } catch (error) {
                    onNotify?.((error as Error).message || '移动或刷新照片详情失败');
                  } finally {
                    moving.current = false;
                    setMovingFolder(false);
                  }
                }}
                className={DARK_FIELD}
              >
                {flatFolders.map((f) => (
                  <option key={formatFolderKey(f.libraryId, f.folderPath)} value={formatFolderKey(f.libraryId, f.folderPath)} disabled={Boolean(f.isLockedSealed)}>
                    移动到：{f.label}{f.isLockedSealed ? '（🔒 需先解锁）' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>

          {(detail.albums.length > 0 || (!readOnly && flatAlbums.length > 0)) && (
            <div className="space-y-2">
              <div className="text-zinc-400 font-medium">虚拟精选集（不移动原文件）</div>
              <div className="flex flex-wrap gap-1.5">
                {detail.albums.map((a) => (
                  <span key={a.id} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-indigo-500/20 text-indigo-300">
                    {a.name}
                    {!readOnly && (
                      <button type="button" aria-label={`从精选集「${a.name}」移出`} onClick={() => void onApplyBatch('removeFromAlbum', { albumId: a.id })} className="p-1.5 -my-1.5 hover:text-white"><X className="w-3 h-3" /></button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && flatAlbums.length > 0 && (
                <select aria-label="加入虚拟精选集" value="" onChange={(e) => { const val = Number(e.target.value); if (val) void onApplyBatch('addToAlbum', { albumId: val }); }} className={DARK_FIELD}>
                  <option value="">+ 加入虚拟精选集...</option>
                  {flatAlbums.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                </select>
              )}
            </div>
          )}

          {(detail.tags.length > 0 || !readOnly) && (
            <div className="space-y-2">
              <div className="text-zinc-400 font-medium">标签</div>
              <div className="flex flex-wrap gap-1.5">
                {detail.tags.map((t) => (
                  <span key={t.id} className="inline-flex max-w-full break-all items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300">
                    <Tag className="w-3 h-3 shrink-0" />{tagLabels.get(t.id)}
                    {!readOnly && (
                      <button type="button" aria-label={`移除标签「${tagLabels.get(t.id)}」`} onClick={() => void onApplyBatch('removeTag', selectedTag(t, tagSpacesSupported))} className="p-1.5 -my-1.5 hover:text-white"><X className="w-3 h-3" /></button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && availableTags.length > 0 && (
                <select aria-label="添加已有标签" className={DARK_FIELD} value="" onChange={event => {
                  const tag = availableTags.find(t => t.id === Number(event.target.value));
                  if (!tag) return;
                  setTagInput('');
                  void onApplyBatch('addTag', selectedTag(tag, tagSpacesSupported));
                }}>
                  <option value="">+ 添加已有标签...</option>
                  {availableTags.map(tag => <option key={tag.id} value={tag.id}>{tagLabels.get(tag.id)}</option>)}
                </select>
              )}
              {!readOnly && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!tagDraft.edit) return;
                    void onApplyBatch('addTag', tagDraft.edit);
                    setTagInput('');
                  }}
                  className="flex gap-1.5"
                >
                  <input aria-label="新标签" autoComplete="off" value={tagInput} onChange={(e) => setTagInput(e.target.value)} placeholder="添加标签 (如 旅行/京都)" className={`${DARK_FIELD} flex-1 focus:border-emerald-500`} />
                  <button type="submit" disabled={!tagDraft.edit} aria-label="添加标签" className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white flex items-center">
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </form>
              )}
              {!readOnly && tagDraft.error && <p role="status" className="text-amber-300">{tagDraft.error}</p>}
            </div>
          )}

          {(!readOnly || detail.notes) && (
            <div className="space-y-1.5">
              <div className="text-zinc-400 font-medium">备注说明</div>
              {readOnly ? (
                <div className="px-2.5 py-1.5 rounded-lg bg-zinc-800/80 border border-zinc-700/70 text-zinc-200 whitespace-pre-wrap">{detail.notes}</div>
              ) : (
                <textarea
                  rows={2} value={notesDraft ?? detail.notes ?? ''} onChange={(e) => setNotesDraft(e.target.value)}
                  onBlur={() => {
                    if (notesDraft !== null && (savingMeta || (detail.notes ?? '') !== notesDraft)) {
                      void onApplySingleUpdate({ notes: notesDraft });
                    }
                  }}
                  placeholder="写点拍摄故事或关键词，方便日后搜索..." className={`${DARK_FIELD} focus:border-blue-500 resize-none`}
                />
              )}
            </div>
          )}

          {(!readOnly || detail.estimatedDate || detail.scanDate) && (
            <HistoricalDateSection
              key={detail.id}
              item={detail}
              readOnly={readOnly}
              saving={savingMeta}
              onSave={(patch) => onApplySingleUpdate(patch, { rethrow: true })}
            />
          )}

          {!readOnly && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400">
                <span className="font-medium">拍摄时间修正</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800">来源: {detail.timeSource}</span>
              </div>
              <div className="flex gap-1.5">
                <input type="datetime-local" value={dateDraft ?? savedDate} onChange={(e) => setDateDraft(e.target.value)} className={`${DARK_FIELD} flex-1 px-2`} />
                <button
                  type="button" disabled={savingMeta}
                  onClick={() => {
                    if (!(dateDraft ?? savedDate)) return;
                    const parsed = new Date(dateDraft ?? savedDate);
                    if (!Number.isFinite(parsed.getTime())) { onNotify?.('请输入有效的日期与时间'); return; }
                    void onApplySingleUpdate({ takenAt: parsed.toISOString() });
                  }}
                  className="px-2.5 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 shrink-0"
                >
                  {detail.estimatedDate ? '改用精确时间' : '修正'}
                </button>
              </div>
            </div>
          )}

          <div className="pt-3 border-t border-zinc-800 space-y-2.5">
            <div className="text-zinc-400 font-medium">文件与相机信息</div>
            <div className="space-y-1.5 text-zinc-300">
              <div className="flex items-start gap-2">
                <FolderOpen className="w-3.5 h-3.5 text-zinc-500 mt-0.5 shrink-0" />
                <span className="break-all text-zinc-400">{detail.relPath}</span>
              </div>
              {(detail.cameraModel || detail.cameraMake) && (
                <div className="flex items-start gap-2">
                  <Camera className="w-3.5 h-3.5 text-zinc-500 mt-0.5 shrink-0" />
                  <div>
                    <div>{[detail.cameraMake, detail.cameraModel].filter(Boolean).join(' ')}</div>
                    {detail.lensModel && <div className="text-zinc-400">{detail.lensModel}</div>}
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] text-zinc-400">
                {exifMeta.map((line) => <div key={line}>{line}</div>)}
              </div>
              {(detail.locationName || (detail.gpsLat !== null && detail.gpsLng !== null)) && (
                <div className="pt-1 space-y-1">
                  {detail.locationName && (
                    <div className="text-zinc-200 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" /><span>{detail.locationName}</span>
                    </div>
                  )}
                  {detail.gpsLat !== null && detail.gpsLng !== null && (
                    <a
                      href={`https://www.openstreetmap.org/?mlat=${detail.gpsLat}&mlon=${detail.gpsLng}#map=15/${detail.gpsLat}/${detail.gpsLng}`}
                      target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-blue-400 hover:underline"
                    >
                      <MapPin className="w-3.5 h-3.5" />地图定位 ({detail.gpsLat.toFixed(4)}, {detail.gpsLng.toFixed(4)})
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>

          {(detail.faces?.length || detail.ocrText || (detail.mediaType === 'photo' && onFindVisualSimilar)) ? (
            <div className="pt-3 border-t border-zinc-800 space-y-3">
              {detail.faces && detail.faces.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-400 font-medium">画面人物 ({detail.faces.length})</span>
                    <button
                      type="button" onClick={onToggleFaceBoxes}
                      className={`text-[11px] inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition-colors ${showFaceBoxes ? 'bg-sky-500/20 text-sky-300' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'}`}
                    >
                      <ScanFace className="w-3 h-3" />{showFaceBoxes ? '隐藏人脸框' : '显示人脸框'}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {detail.faces.map((face) => (
                      <div
                        key={face.id} onMouseEnter={() => onHoverFace(face.id)} onMouseLeave={() => onHoverFace(null)}
                        className={`inline-flex items-center rounded-full border transition-colors ${
                          editingFaceId === face.id || hoveredFaceId === face.id ? 'bg-sky-600/25 border-sky-400' : 'bg-zinc-800 border-zinc-700'
                        }`}
                      >
                        <button
                          type="button" title="查看该人物相册"
                          onClick={() => { if (face.personId && onJumpToPerson) { onJumpToPerson(face.personId); onCloseLightbox(); } }}
                          className="flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-l-full hover:bg-zinc-700/80 transition-colors"
                        >
                          <span className="w-6 h-6 rounded-full overflow-hidden bg-zinc-700 flex items-center justify-center shrink-0">
                            <img src={faceThumbUrl(face.id)} alt={face.personName ?? '人物'} className="w-full h-full object-cover" />
                          </span>
                          <span className="text-[11px] text-zinc-200 max-w-[90px] truncate">
                            {face.personName || (face.personId ? `未命名 #${face.personId}` : '人物')}
                          </span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button" aria-label="重新指定该人脸所属人物" title="纠错：重新指定该人脸所属人物" className="pr-2.5 pl-1 py-1.5 text-zinc-400 hover:text-blue-400 rounded-r-full"
                            onClick={() => {
                              if (editingFaceId === face.id) { onChangeEditingFaceId(null); return; }
                              onChangeEditingFaceId(face.id); setReassignTargetId('__new__'); setReassignNewName('');
                              if (!peopleOptions) void api.getPeople(true).then((r) => setPeopleOptions(r.people)).catch(() => debugFallback('LightboxInfoDrawer.loadPeople'));
                            }}
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>

                  {!readOnly && editingFaceId !== null && (
                    <div className="rounded-xl bg-zinc-800/90 border border-zinc-700 p-2.5 space-y-2">
                      <div className="flex items-center justify-between text-[11px] text-zinc-300">
                        <span>纠错归属该人脸</span>
                        <button type="button" onClick={() => onChangeEditingFaceId(null)} className="text-zinc-500 hover:text-zinc-300">取消</button>
                      </div>
                      <select value={reassignTargetId} onChange={(e) => setReassignTargetId(e.target.value)} className="w-full px-2 py-1.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs outline-none">
                        <option value="__new__">+ 拆分为独立新人物...</option>
                        {(peopleOptions ?? [])
                          .filter((p) => p.id !== detail.faces?.find((f) => f.id === editingFaceId)?.personId)
                          .map((p) => <option key={p.id} value={String(p.id)}>归入：{p.displayName}（{p.mediaCount} 张）</option>)}
                      </select>
                      {reassignTargetId === '__new__' && (
                        <input value={reassignNewName} onChange={(e) => setReassignNewName(e.target.value)} placeholder="可选：直接输入新人物姓名" className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs outline-none focus:border-blue-500" />
                      )}
                      <button
                        type="button" disabled={reassigning}
                        onClick={async () => {
                          setReassigning(true);
                          try {
                            const payload = reassignTargetId === '__new__' ? { newPersonName: reassignNewName.trim() || undefined } : { personId: Number(reassignTargetId) };
                            const res = await api.reassignFace(editingFaceId, payload);
                            onMutated({ change: 'people' });
                            if (currentDetail.current !== detail.id) return;
                            setPeopleOptions(res.people);
                            onChangeEditingFaceId(null); setReassignNewName('');
                            try {
                              const refreshed = await api.getMediaDetail(detail.id);
                              if (currentDetail.current === detail.id) onDetailUpdated(refreshed);
                            } catch {
                              if (currentDetail.current === detail.id) onNotify?.('已更新人物归属，但详情刷新失败，请重新打开照片');
                              return;
                            }
                            if (currentDetail.current === detail.id) onNotify?.('已更新该人脸的人物归属');
                          } catch (err) { onNotify?.((err as Error).message); }
                          finally { setReassigning(false); }
                        }}
                        className="w-full py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium disabled:opacity-50"
                      >
                        {reassigning ? '保存中...' : '确认修改归属'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {detail.ocrText && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-medium flex items-center gap-1"><ScanText className="w-3.5 h-3.5 text-emerald-400" />图中文字 (OCR)</span>
                    <button type="button" onClick={async () => onNotify?.((await copy(detail.ocrText ?? '')) ? '已复制图中识别文字' : '复制失败，请手动选中复制')} className="text-[11px] text-emerald-400 hover:underline flex items-center gap-1">
                      <Copy className="w-3 h-3" />复制文字
                    </button>
                  </div>
                  <pre className="p-2.5 rounded-xl bg-zinc-800/80 border border-zinc-700/80 text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-40 overflow-y-auto font-sans select-text leading-relaxed">
                    {detail.ocrText}
                  </pre>
                </div>
              )}

              {detail.mediaType === 'photo' && onFindVisualSimilar && (
                <button type="button" onClick={() => { onFindVisualSimilar(detail); onCloseLightbox(); }} className="w-full py-2 px-3 rounded-xl bg-purple-600/20 hover:bg-purple-600/35 border border-purple-500/40 text-purple-200 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors">
                  <ScanSearch className="w-3.5 h-3.5" />AI 以图搜相似照片
                </button>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <div className="text-zinc-400 py-8 text-center">
          {detailFailed ? <button type="button" onClick={onRetryDetail}>详情加载失败，点击重试</button> : '加载详情中...'}
        </div>
      )}
        </div>
      </aside>
    </div>
  );
};
