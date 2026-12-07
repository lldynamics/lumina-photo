import React, { useEffect, useMemo, useState } from 'react';
import {
  Camera,
  Copy,
  FolderOpen,
  ImagePlus,
  MapPin,
  Pencil,
  Plus,
  ScanFace,
  ScanSearch,
  ScanText,
  Tag,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { CatalogChange } from '../../lib/catalogRefresh';
import { flattenFolderTrees } from '../../lib/folderTree';
import {
  faceThumbUrl,
  formatBytes,
  toDatetimeLocalValue,
} from '../../lib/format';
import type {
  AlbumNode,
  BatchActionType,
  LibraryFolderTree,
  LibraryStats,
  MediaDetail,
  MediaItem,
  MediaMetadataPatch,
  PersonSummary,
  TagItem,
} from '../../lib/types';
import { HistoricalDateSection } from '../HistoricalDateFields';

function flattenAlbums(
  nodes: AlbumNode[],
  depth = 0,
): Array<{ id: number; label: string }> {
  const out: Array<{ id: number; label: string }> = [];
  for (const n of nodes) {
    out.push({ id: n.id, label: `${'  '.repeat(depth)}${n.name}` });
    if (n.children.length > 0) {
      out.push(...flattenAlbums(n.children, depth + 1));
    }
  }
  return out;
}

interface LightboxInfoDrawerProps {
  detail: MediaDetail | null;
  detailFailed: boolean;
  onRetryDetail: () => void;
  readOnly: boolean;
  savingMeta: boolean;
  folderTrees: LibraryFolderTree[];
  albums: AlbumNode[];
  tags: TagItem[];
  showFaceBoxes: boolean;
  onToggleFaceBoxes: () => void;
  hoveredFaceId: number | null;
  onHoverFace: (id: number | null) => void;
  editingFaceId: number | null;
  onChangeEditingFaceId: (id: number | null) => void;
  onCloseDrawer: () => void;
  onCloseLightbox: () => void;
  onDetailUpdated: (updated: MediaDetail) => void;
  onApplyBatch: (
    action: BatchActionType,
    extra?: { albumId?: number; tagPath?: string; rating?: number },
  ) => Promise<void>;
  onApplySingleUpdate: (payload: MediaMetadataPatch) => Promise<void>;
  onMoveToFolder?: (
    mediaId: number,
    targetLibraryId: number,
    targetFolderPath: string,
  ) => Promise<void>;
  onSetFolderCover?: (
    libraryId: number,
    folderPath: string,
    mediaId: number,
  ) => Promise<void>;
  onJumpToPerson?: (personId: number) => void;
  onFindVisualSimilar?: (item: MediaItem) => void;
  onMutated: (opts: {
    change: CatalogChange;
    structural?: boolean;
    stats?: LibraryStats;
  }) => void;
  onNotify?: (msg: string) => void;
}

export const LightboxInfoDrawer: React.FC<LightboxInfoDrawerProps> = ({
  detail,
  detailFailed,
  onRetryDetail,
  readOnly,
  savingMeta,
  folderTrees,
  albums,
  tags,
  showFaceBoxes,
  onToggleFaceBoxes,
  hoveredFaceId,
  onHoverFace,
  editingFaceId,
  onChangeEditingFaceId,
  onCloseDrawer,
  onCloseLightbox,
  onDetailUpdated,
  onApplyBatch,
  onApplySingleUpdate,
  onMoveToFolder,
  onSetFolderCover,
  onJumpToPerson,
  onFindVisualSimilar,
  onMutated,
  onNotify,
}) => {
  const [notesDraft, setNotesDraft] = useState(detail?.notes ?? '');
  const [dateDraft, setDateDraft] = useState(
    detail ? toDatetimeLocalValue(detail.takenAt) : '',
  );
  const [tagInput, setTagInput] = useState('');
  const [peopleOptions, setPeopleOptions] = useState<PersonSummary[] | null>(
    null,
  );
  const [reassignTargetId, setReassignTargetId] = useState<string>('__new__');
  const [reassignNewName, setReassignNewName] = useState('');
  const [reassigning, setReassigning] = useState(false);

  useEffect(() => {
    setNotesDraft(detail?.notes ?? '');
    setDateDraft(detail ? toDatetimeLocalValue(detail.takenAt) : '');
  }, [detail?.id, detail?.notes, detail?.takenAt]);

  useEffect(() => {
    setReassignNewName('');
  }, [detail?.id]);

  const flatAlbums = useMemo(() => flattenAlbums(albums), [albums]);
  const flatFolders = useMemo(
    () => flattenFolderTrees(folderTrees),
    [folderTrees],
  );

  return (
    <aside className="fixed inset-0 z-40 w-full sm:static sm:z-auto sm:w-96 bg-zinc-900 sm:border-l border-zinc-800 h-full overflow-y-auto p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] space-y-5 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">整理与拍摄参数</h3>
        <button
          type="button"
          onClick={onCloseDrawer}
          className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {detail ? (
        <>
          {/* Physical Folder-Album Move & Set Cover */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400 font-medium">
                所在相册文件夹
              </span>
              {!readOnly && detail.folderPath && onSetFolderCover && (
                <button
                  type="button"
                  onClick={() =>
                    void onSetFolderCover(
                      detail.libraryId,
                      detail.folderPath,
                      detail.id,
                    )
                  }
                  className="text-[11px] text-blue-400 hover:underline flex items-center gap-1"
                >
                  <ImagePlus className="w-3 h-3" />
                  设为该文件夹封面
                </button>
              )}
            </div>
            <div className="px-2.5 py-1.5 rounded-lg bg-zinc-800/80 border border-zinc-700/70 text-zinc-200 font-mono text-[11px] truncate">
              {detail.folderPath || '根目录'}
            </div>
            {!readOnly && flatFolders.length > 0 && onMoveToFolder && (
              <select
                value={`${detail.libraryId}::${detail.folderPath}`}
                onChange={async (e) => {
                  const raw = e.target.value;
                  const sep = raw.indexOf('::');
                  if (sep === -1) return;
                  const libId = Number(raw.slice(0, sep));
                  const fp = raw.slice(sep + 2);
                  if (
                    libId === detail.libraryId &&
                    fp === detail.folderPath
                  ) {
                    return;
                  }
                  await onMoveToFolder(detail.id, libId, fp);
                  const refreshed = await api.getMediaDetail(detail.id);
                  onDetailUpdated(refreshed);
                }}
                className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none"
              >
                {flatFolders.map((f) => (
                  <option
                    key={`${f.libraryId}::${f.folderPath}`}
                    value={`${f.libraryId}::${f.folderPath}`}
                    disabled={Boolean(f.isLockedSealed)}
                  >
                    移动到：{f.label}
                    {f.isLockedSealed ? '（🔒 需先解锁）' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Virtual Curated Albums */}
          {(detail.albums.length > 0 || (!readOnly && flatAlbums.length > 0)) && (
            <div className="space-y-2">
              <div className="text-zinc-400 font-medium">
                虚拟精选集（不移动原文件）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {detail.albums.map((a) => (
                  <span
                    key={a.id}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-indigo-500/20 text-indigo-300"
                  >
                    {a.name}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() =>
                          void onApplyBatch('removeFromAlbum', {
                            albumId: a.id,
                          })
                        }
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && flatAlbums.length > 0 && (
                <select
                  value=""
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (val) {
                      void onApplyBatch('addToAlbum', { albumId: val });
                    }
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none"
                >
                  <option value="">+ 加入虚拟精选集...</option>
                  {flatAlbums.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {/* Hierarchical Tags */}
          {(detail.tags.length > 0 || !readOnly) && (
            <div className="space-y-2">
              <div className="text-zinc-400 font-medium">标签</div>
              <div className="flex flex-wrap gap-1.5">
                {detail.tags.map((t) => (
                  <span
                    key={t.id}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300"
                  >
                    <Tag className="w-3 h-3" />
                    {t.path}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() =>
                          void onApplyBatch('removeTag', { tagPath: t.path })
                        }
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const clean = tagInput.trim();
                    if (!clean) return;
                    void onApplyBatch('addTag', { tagPath: clean });
                    setTagInput('');
                  }}
                  className="flex gap-1.5"
                >
                  <input
                    list="lumina-tag-suggestions"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    placeholder="添加标签 (如 旅行/京都)"
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none focus:border-emerald-500"
                  />
                  <datalist id="lumina-tag-suggestions">
                    {tags.map((t) => (
                      <option key={t.id} value={t.path} />
                    ))}
                  </datalist>
                  <button
                    type="submit"
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white flex items-center"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </form>
              )}
            </div>
          )}

          {/* Notes */}
          {(!readOnly || detail.notes) && (
            <div className="space-y-1.5">
              <div className="text-zinc-400 font-medium">备注说明</div>
              {readOnly ? (
                <div className="px-2.5 py-1.5 rounded-lg bg-zinc-800/80 border border-zinc-700/70 text-zinc-200 whitespace-pre-wrap">
                  {detail.notes}
                </div>
              ) : (
                <textarea
                  rows={2}
                  value={notesDraft}
                  onChange={(e) => setNotesDraft(e.target.value)}
                  onBlur={() => {
                    if ((detail.notes ?? '') !== notesDraft) {
                      void onApplySingleUpdate({ notes: notesDraft });
                    }
                  }}
                  placeholder="写点拍摄故事或关键词，方便日后搜索..."
                  className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none focus:border-blue-500 resize-none"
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
              onSave={onApplySingleUpdate}
            />
          )}

          {/* Fix Date */}
          {!readOnly && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400">
                <span className="font-medium">拍摄时间修正</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800">
                  来源: {detail.timeSource}
                </span>
              </div>
              <div className="flex gap-1.5">
                <input
                  type="datetime-local"
                  value={dateDraft}
                  onChange={(e) => setDateDraft(e.target.value)}
                  className="flex-1 px-2 py-1.5 rounded-lg bg-zinc-800 border border-zinc-700 outline-none"
                />
                <button
                  type="button"
                  disabled={savingMeta}
                  onClick={() => {
                    if (!dateDraft) return;
                    const parsedDate = new Date(dateDraft);
                    if (!Number.isFinite(parsedDate.getTime())) {
                      onNotify?.('请输入有效的日期与时间');
                      return;
                    }
                    void onApplySingleUpdate({
                      takenAt: parsedDate.toISOString(),
                    });
                  }}
                  className="px-2.5 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600"
                >
                  {detail.estimatedDate ? '改用精确时间' : '修正'}
                </button>
              </div>
            </div>
          )}

          {/* Technical EXIF */}
          <div className="pt-3 border-t border-zinc-800 space-y-2.5">
            <div className="text-zinc-400 font-medium">文件与相机信息</div>
            <div className="space-y-1.5 text-zinc-300">
              <div className="flex items-start gap-2">
                <FolderOpen className="w-3.5 h-3.5 text-zinc-500 mt-0.5 shrink-0" />
                <span className="break-all text-zinc-400">
                  {detail.relPath}
                </span>
              </div>
              {(detail.cameraModel || detail.cameraMake) && (
                <div className="flex items-start gap-2">
                  <Camera className="w-3.5 h-3.5 text-zinc-500 mt-0.5 shrink-0" />
                  <div>
                    <div>
                      {[detail.cameraMake, detail.cameraModel]
                        .filter(Boolean)
                        .join(' ')}
                    </div>
                    {detail.lensModel && (
                      <div className="text-zinc-400">{detail.lensModel}</div>
                    )}
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] text-zinc-400">
                <div>
                  尺寸: {detail.width} × {detail.height}
                </div>
                <div>大小: {formatBytes(detail.fileSize)}</div>
                {detail.focalLength && <div>焦距: {detail.focalLength}</div>}
                {detail.aperture && <div>光圈: {detail.aperture}</div>}
                {detail.shutterSpeed && (
                  <div>快门: {detail.shutterSpeed}</div>
                )}
                {detail.iso && <div>ISO: {detail.iso}</div>}
              </div>
              {(detail.locationName ||
                (detail.gpsLat !== null && detail.gpsLng !== null)) && (
                <div className="pt-1 space-y-1">
                  {detail.locationName && (
                    <div className="text-zinc-200 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span>{detail.locationName}</span>
                    </div>
                  )}
                  {detail.gpsLat !== null && detail.gpsLng !== null && (
                    <a
                      href={`https://www.openstreetmap.org/?mlat=${detail.gpsLat}&mlon=${detail.gpsLng}#map=15/${detail.gpsLat}/${detail.gpsLng}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 text-blue-400 hover:underline"
                    >
                      <MapPin className="w-3.5 h-3.5" />
                      地图定位 ({detail.gpsLat.toFixed(4)},{' '}
                      {detail.gpsLng.toFixed(4)})
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* AI People, OCR Text & Visual Similarity */}
          {(detail.faces && detail.faces.length > 0) ||
          detail.ocrText ||
          (detail.mediaType === 'photo' && onFindVisualSimilar) ? (
            <div className="pt-3 border-t border-zinc-800 space-y-3">
              {detail.faces && detail.faces.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-400 font-medium">
                      画面人物 ({detail.faces.length})
                    </span>
                    <button
                      type="button"
                      onClick={onToggleFaceBoxes}
                      className={`text-[11px] inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition-colors ${
                        showFaceBoxes
                          ? 'bg-sky-500/20 text-sky-300'
                          : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'
                      }`}
                    >
                      <ScanFace className="w-3 h-3" />
                      {showFaceBoxes ? '隐藏人脸框' : '显示人脸框'}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {detail.faces.map((face) => (
                      <div
                        key={face.id}
                        onMouseEnter={() => onHoverFace(face.id)}
                        onMouseLeave={() => onHoverFace(null)}
                        className={`inline-flex items-center rounded-full border transition-colors ${
                          editingFaceId === face.id ||
                          hoveredFaceId === face.id
                            ? 'bg-sky-600/25 border-sky-400'
                            : 'bg-zinc-800 border-zinc-700'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (face.personId && onJumpToPerson) {
                              onJumpToPerson(face.personId);
                              onCloseLightbox();
                            }
                          }}
                          className="flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-l-full hover:bg-zinc-700/80 transition-colors"
                          title="查看该人物相册"
                        >
                          <span className="w-6 h-6 rounded-full overflow-hidden bg-zinc-700 flex items-center justify-center shrink-0">
                            <img
                              src={faceThumbUrl(face.id)}
                              alt={face.personName ?? '人物'}
                              className="w-full h-full object-cover"
                            />
                          </span>
                          <span className="text-[11px] text-zinc-200 max-w-[90px] truncate">
                            {face.personName ||
                              (face.personId
                                ? `未命名 #${face.personId}`
                                : '人物')}
                          </span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              if (editingFaceId === face.id) {
                                onChangeEditingFaceId(null);
                                return;
                              }
                              onChangeEditingFaceId(face.id);
                              setReassignTargetId('__new__');
                              setReassignNewName('');
                              if (!peopleOptions) {
                                void api
                                  .getPeople(true)
                                  .then((res) =>
                                    setPeopleOptions(res.people),
                                  )
                                  .catch(() => {});
                              }
                            }}
                            className="pr-2.5 pl-1 py-1.5 text-zinc-400 hover:text-blue-400 rounded-r-full"
                            title="纠错：重新指定该人脸所属人物"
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
                        <button
                          type="button"
                          onClick={() => onChangeEditingFaceId(null)}
                          className="text-zinc-500 hover:text-zinc-300"
                        >
                          取消
                        </button>
                      </div>
                      <select
                        value={reassignTargetId}
                        onChange={(e) =>
                          setReassignTargetId(e.target.value)
                        }
                        className="w-full px-2 py-1.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs outline-none"
                      >
                        <option value="__new__">
                          + 拆分为独立新人物...
                        </option>
                        {(peopleOptions ?? [])
                          .filter((p) => {
                            const curFace = detail.faces?.find(
                              (f) => f.id === editingFaceId,
                            );
                            return p.id !== curFace?.personId;
                          })
                          .map((p) => (
                            <option key={p.id} value={String(p.id)}>
                              归入：{p.displayName}（{p.mediaCount} 张）
                            </option>
                          ))}
                      </select>
                      {reassignTargetId === '__new__' && (
                        <input
                          value={reassignNewName}
                          onChange={(e) =>
                            setReassignNewName(e.target.value)
                          }
                          placeholder="可选：直接输入新人物姓名"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs outline-none focus:border-blue-500"
                        />
                      )}
                      <button
                        type="button"
                        disabled={reassigning}
                        onClick={async () => {
                          setReassigning(true);
                          try {
                            const payload =
                              reassignTargetId === '__new__'
                                ? {
                                    newPersonName:
                                      reassignNewName.trim() || undefined,
                                  }
                                : { personId: Number(reassignTargetId) };
                            const res = await api.reassignFace(
                              editingFaceId,
                              payload,
                            );
                            setPeopleOptions(res.people);
                            const refreshed = await api.getMediaDetail(
                              detail.id,
                            );
                            onDetailUpdated(refreshed);
                            onChangeEditingFaceId(null);
                            setReassignNewName('');
                            onMutated({ change: 'people' });
                            onNotify?.('已更新该人脸的人物归属');
                          } catch (err) {
                            onNotify?.((err as Error).message);
                          } finally {
                            setReassigning(false);
                          }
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
                    <span className="text-zinc-400 font-medium flex items-center gap-1">
                      <ScanText className="w-3.5 h-3.5 text-emerald-400" />
                      图中文字 (OCR)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(detail.ocrText ?? '')
                          .then(() =>
                            onNotify?.('已复制图中识别文字'),
                          )
                          .catch(() => onNotify?.('复制失败，请手动选中复制'));
                      }}
                      className="text-[11px] text-emerald-400 hover:underline flex items-center gap-1"
                    >
                      <Copy className="w-3 h-3" />
                      复制文字
                    </button>
                  </div>
                  <pre className="p-2.5 rounded-xl bg-zinc-800/80 border border-zinc-700/80 text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-40 overflow-y-auto font-sans select-text leading-relaxed">
                    {detail.ocrText}
                  </pre>
                </div>
              )}

              {detail.mediaType === 'photo' && onFindVisualSimilar && (
                <button
                  type="button"
                  onClick={() => {
                    onFindVisualSimilar(detail);
                    onCloseLightbox();
                  }}
                  className="w-full py-2 px-3 rounded-xl bg-purple-600/20 hover:bg-purple-600/35 border border-purple-500/40 text-purple-200 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors"
                >
                  <ScanSearch className="w-3.5 h-3.5" />
                  AI 以图搜相似照片
                </button>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <div className="text-zinc-400 py-8 text-center">
          {detailFailed ? (
            <button type="button" onClick={onRetryDetail}>
              详情加载失败，点击重试
            </button>
          ) : (
            '加载详情中...'
          )}
        </div>
      )}
    </aside>
  );
};
