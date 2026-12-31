import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { periodKey } from '../dateEstimate.js';
import { getMediaItemsByIds } from '../db/queries.js';
import { editPageVersion } from '../db/timelineQueries.js';
import { fileRevision } from '../media/hash.js';
import { formatBucketsFromDate } from '../media/metadata.js';
import type { BatchActionRequest, DuplicateReview, HistoricalDatePatch, TrashRestoreIssue } from '../types.js';

export type SelectionVersion = {
  id: number; libraryId: number; filename: string; mediaType: string; fileSize: number; mtimeMs: number;
  contentKey: string; sourceVersion?: string; deletedAt?: string | null; expectedFavorite?: boolean;
};
export type MediaBatch = Omit<BatchActionRequest, 'action'> & {
  action: BatchActionRequest['action'] | 'trashChecked' | 'trashCompared' | 'restoreChecked' | 'undoTrash' | 'trashDuplicates';
  groups?: DuplicateReview[];
  operationId?: string;
  expected?: SelectionVersion[];
  keeper?: SelectionVersion;
};

export function validSelection(ids: number[] | 'all_trashed', versions: SelectionVersion[] | undefined, restore: boolean): versions is SelectionVersion[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > 128 || !Array.isArray(versions) ||
      versions.length !== ids.length || new Set(ids).size !== ids.length) return false;
  return versions.every((row, i) => row && row.id === ids[i] && Number.isSafeInteger(row.id) && row.id > 0 &&
    Number.isSafeInteger(row.libraryId) && row.libraryId > 0 && Number.isSafeInteger(row.fileSize) && row.fileSize > 0 &&
    Number.isFinite(row.mtimeMs) && typeof row.filename === 'string' && typeof row.mediaType === 'string' &&
    typeof row.contentKey === 'string' && /^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(row.contentKey) &&
    (row.sourceVersion === undefined || (typeof row.sourceVersion === 'string' && /^[a-f0-9]{64}$/.test(row.sourceVersion))) &&
    (row.expectedFavorite === undefined || typeof row.expectedFavorite === 'boolean') &&
    (restore ? typeof row.deletedAt === 'string' && !!row.deletedAt : row.deletedAt == null));
}

export function historicalDateUpdate(body: HistoricalDatePatch, useExactDate: boolean) {
  const sets: string[] = [];
  const params: Array<string | null> = [];
  if (body.estimatedDate !== undefined || useExactDate) {
    sets.push('estimated_period=?', 'estimate_basis=?');
    params.push(body.estimatedDate ? periodKey(body.estimatedDate) : null, body.estimatedDate?.basis?.trim() || null);
  }
  if (body.scanDate !== undefined) {
    sets.push('scan_date=?');
    params.push(body.scanDate);
  }
  return { sets, params };
}

export const restoreIssueMessages: Record<TrashRestoreIssue['reason'], string> = {
  offline: '图库原磁盘离线',
  missing: '原文件缺失',
  'system-trash': '请先从系统废纸篓将原文件放回原处',
  changed: '原位置的文件或整理记录已变化',
  unreadable: '原文件无法读取',
};

export function rememberEditedOriginal(
  db: DatabaseSync,
  id: number,
  libraryId: number,
  root: string,
  relPath: string,
  edit: { originalBackup: string; inputHash: string; outputHash: string },
) {
  const backup = path.posix.join(path.posix.dirname(relPath), edit.originalBackup.split(path.sep).join('/'));
  const master = db.prepare(
    `INSERT INTO edit_originals (media_id, backup_library_id, backup_rel_path, original_sha256, edited_sha256) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(media_id) DO UPDATE SET
       backup_library_id = CASE WHEN edited_sha256 = ? THEN backup_library_id ELSE excluded.backup_library_id END,
       backup_rel_path = CASE WHEN edited_sha256 = ? THEN backup_rel_path ELSE excluded.backup_rel_path END,
       original_sha256 = CASE WHEN edited_sha256 = ? THEN original_sha256 ELSE excluded.original_sha256 END,
       edited_sha256 = excluded.edited_sha256 RETURNING backup_rel_path, backup_library_id`,
  ).get(id, libraryId, backup, edit.inputHash, edit.outputHash, edit.inputHash, edit.inputHash, edit.inputHash);
  // Only a successful subsequent edit can prove that its own snapshot is intermediate.
  if (master && (master.backup_rel_path !== backup || master.backup_library_id !== libraryId)) {
    const dir = path.posix.dirname(backup);
    const stat = fs.lstatSync(path.join(root, dir), { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      db.prepare('INSERT OR REPLACE INTO superseded_edits VALUES (?, ?, ?)').run(libraryId, dir, fileRevision(stat));
    }
  } else {
    db.prepare('DELETE FROM edit_geometry WHERE media_id=?').run(id);
    db.prepare("INSERT INTO edit_geometry(media_id,transforms) VALUES (?, '[]')").run(id);
  }
}

// Older clients omit the zone and historically edit in the server's zone.
// One formatter per request handles all dates, including daylight transitions.
export function editDateFormatter(timeZone: unknown) {
  try {
    if (timeZone !== undefined && (typeof timeZone !== 'string' || timeZone.length > 100)) throw new RangeError();
    return new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', era: 'short',
    });
  } catch {
    throw Object.assign(new Error('请检查拍摄时间的时区'), { statusCode: 400 });
  }
}

export function manualDateBuckets(date: Date, formatter = editDateFormatter(undefined)) {
  const parts = Number.isFinite(date.getTime()) ? formatter.formatToParts(date) : [];
  const value = (name: string) => parts.find(part => part.type === name)?.value;
  const year = value('year');
  if (value('era') !== 'AD' || !year || Number(year) > 9999) {
    throw Object.assign(new Error('拍摄时间必须在 0001 至 9999 年之间'), { statusCode: 400 });
  }
  const monthBucket = year.padStart(4, '0') + '-' + value('month');
  return formatBucketsFromDate(date, { monthBucket, dayBucket: monthBucket + '-' + value('day') });
}

export function editSelectionChanged() {
  return Object.assign(new Error('原件、整理信息或选择范围已变化，请刷新后重新核对'), { statusCode: 409 });
}

export function editSelectionFilter(allowed: number[] | null, unlocked: ReadonlySet<string>) {
  return { allowedLibraryIds: allowed ?? undefined, unlockedFolderKeys: [...unlocked],
    includeUnlockedForSync: true as const, includeExcludedForVerify: true as const };
}

export function* editPages(db: DatabaseSync, ids: number[], allowed: number[] | null, unlocked: ReadonlySet<string>) {
  const filter = editSelectionFilter(allowed, unlocked);
  for (let start = 0; start < ids.length; start += 256) {
    const page = ids.slice(start, start + 256);
    const rows = getMediaItemsByIds(db, page, filter, true);
    if (rows.length !== page.length || rows.some(row => row.isMissing || row.deletedAt)) throw editSelectionChanged();
    yield { rows, index: start / 256 };
  }
}

// Called inside the write transaction. Check every page in the original
// selection order before touching even the first photo.
export function assertEditSelection(db: DatabaseSync, ids: number[], scoped: number[],
  body: Pick<BatchActionRequest, 'requireAll' | 'expectedEditPages' | 'expectedSourceVersions'> & { action?: string },
  allowed: number[] | null, unlocked: ReadonlySet<string>) {
  const { expectedEditPages: pages, expectedSourceVersions: sources } = body;
  if (body.requireAll !== true && pages === undefined && sources === undefined) return;
  if (body.requireAll !== true || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      (pages !== undefined && (!Array.isArray(pages) || pages.length !== Math.ceil(ids.length / 256) ||
        pages.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))) ||
      (sources !== undefined && (!sources || typeof sources !== 'object' || Array.isArray(sources) ||
        !['favorite','unfavorite','markOrganized','unmarkOrganized','rate'].includes(body.action ?? '') ||
        Object.keys(sources).length !== ids.length))) {
    throw Object.assign(new Error('请核对全部所选项目的版本'), { statusCode: 400 });
  }
  if (ids.length !== scoped.length) throw editSelectionChanged();
  if (!pages && !sources) {
    const count = db.prepare(`SELECT count(*) n FROM media WHERE deleted_at IS NULL AND missing_since IS NULL
      AND id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(ids));
    if (count?.n !== ids.length) throw editSelectionChanged();
    return;
  }
  for (const { rows, index } of editPages(db, ids, allowed, unlocked)) {
    if ((sources && rows.some(row => !row.sourceVersion || row.sourceVersion !== sources[row.id])) ||
        (pages && editPageVersion(rows) !== pages[index])) throw editSelectionChanged();
  }
}

export function normalizeTagPath(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}
