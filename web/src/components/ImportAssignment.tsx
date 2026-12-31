import { Album, Cpu, Tag, X } from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useUploadQueue } from '../context/UploadQueueContext';
import type { flattenAlbumOptions } from '../lib/folderTree';
import type { TagItem } from '../lib/types';
import { Field, INPUT_CLS } from './shared/ui';

export function ImportAssignment({
  disabled,
  flatAlbums,
  tags,
  tagDraft,
  setTagDraft,
  isAdmin,
}: {
  disabled: boolean;
  flatAlbums: ReturnType<typeof flattenAlbumOptions>;
  tags: TagItem[];
  tagDraft: string;
  setTagDraft: (draft: string) => void;
  isAdmin: boolean;
}) {
  const q = useUploadQueue();
  const { tagSpacesSupported } = useCatalog();
  // Imports bind paths, never a personal or protected tag ID. The server
  // chooses the destination's label scope after resolving the target folder.
  const suggested = tags.filter(tag => (tag.space ?? 'shared') === 'shared' && !q.assignTagPaths.includes(tag.path)).slice(0, 8);
  const commitTagDraft = (rawInput: string) => {
    const parts = rawInput
      .split(/[,，\n]+/)
      .map((s) => s.trim().replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
    if (!parts.length) return;
    q.setAssignTagPaths((prev) => Array.from(new Set([...prev, ...parts])).slice(0, 20));
    setTagDraft('');
  };

  return (
    <details className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/40 px-3 py-2 text-xs">
      <summary className="cursor-pointer select-none font-medium text-zinc-700 dark:text-zinc-300 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5">
          <Tag className="w-3.5 h-3.5 text-indigo-500" />
          导入后自动归档与 AI 联动（可选）
          {(q.assignAlbumId || q.assignTagPaths.length > 0 || (isAdmin && q.autoIndexAi)) && (
            <span className="px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 text-[10px]">
              已配置
            </span>
          )}
        </span>
      </summary>
      <div className="mt-3 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="同时加入虚拟精选集">
            <div className="flex items-center gap-1.5">
              <Album className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <select
                value={q.assignAlbumId ?? ''}
                disabled={disabled}
                onChange={(e) => q.setAssignAlbumId(e.target.value ? Number(e.target.value) : null)}
                className={INPUT_CLS}
              >
                <option value="">不加入精选集</option>
                {flatAlbums.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </div>
          </Field>
          <Field label="同时打标签（回车或逗号添加）">
            <div className="flex gap-1.5">
              <input
                autoComplete="off"
                value={tagDraft}
                disabled={disabled}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    commitTagDraft(tagDraft);
                  }
                }}
                onBlur={() => {
                  if (tagDraft.trim()) commitTagDraft(tagDraft);
                }}
                placeholder="如 旅行/京都、家庭"
                className={INPUT_CLS}
              />
              {tagDraft.trim() && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => commitTagDraft(tagDraft)}
                  className="px-2.5 rounded-xl bg-indigo-600 text-white text-[11px] font-medium shrink-0"
                >
                  添加
                </button>
              )}
            </div>
          </Field>
        </div>

        {tagSpacesSupported && <p className="text-zinc-500">导入标签按目标文件夹归入共享或受保护范围。个人标签可在导入后添加。</p>}
        {(q.assignTagPaths.length > 0 || suggested.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {q.assignTagPaths.map((tp) => (
              <span
                key={tp}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-200 text-[11px]"
              >
                #{tp}
                {!disabled && (
                  <button
                    type="button"
                    aria-label={`移除标签 ${tp}`}
                    onClick={() => q.setAssignTagPaths((prev) => prev.filter((x) => x !== tp))}
                    className="hover:text-rose-600"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </span>
            ))}
            {!disabled &&
              suggested.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() =>
                      q.setAssignTagPaths((prev) =>
                        prev.includes(t.path) ? prev : [...prev, t.path].slice(0, 20),
                      )
                    }
                    className="px-2 py-0.5 rounded-full border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-300 text-[11px]"
                  >
                    + {t.path}
                  </button>
                ))}
          </div>
        )}

        {isAdmin && (
          <label className="flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
            <input
              type="checkbox"
              disabled={disabled}
              checked={q.autoIndexAi}
              onChange={(e) => q.setAutoIndexAi(e.target.checked)}
              className="accent-indigo-600"
            />
            <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            <span>导入完成后自动触发离线 AI 索引（OCR / 人脸 / 已缓存语义模型，遵循静默时段）</span>
          </label>
        )}
      </div>
    </details>
  );
}
