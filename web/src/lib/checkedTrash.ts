import { api, ApiHttpError } from './api';
import { reviewedVersions, REVIEW_LIMIT, type ReviewedVersion } from './trashReview';
import type { BatchActionResult, MediaFilterParams, MediaItem, TrashRestoreIssue, TrashUndo } from './types';

export type CheckedResult = BatchActionResult & { receipts?: TrashUndo[]; warning?: string };

type Request = {
  action: 'trash' | 'restore';
  ids: number[];
  shown: ReadonlyMap<number, MediaItem>;
  filter: MediaFilterParams;
  current: () => boolean;
  selectionRevision?: number;
};

function assertReceipt(expected: ReviewedVersion[], completed: number[] | undefined, issues: TrashRestoreIssue[] = []) {
  const reasons = ['offline', 'missing', 'system-trash', 'changed', 'unreadable'];
  const pending = new Set(expected.map(row => row.id));
  if (!Array.isArray(completed) || !Array.isArray(issues) ||
      !completed.every(id => pending.delete(id)) ||
      !issues.every(issue => issue && reasons.includes(issue.reason) && pending.delete(issue.mediaId)) ||
      pending.size) {
    throw new Error('服务端未确认操作结果，请刷新后核对');
  }
}

// Resolve only the selected IDs. Compare every previously displayed version
// before writing the first page, including when the selection spans many pages.
export async function checkedTrash({ action, ids, shown, filter, current, selectionRevision }: Request): Promise<CheckedResult> {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('请重新选择要核对的项目');
  const assertCurrent = () => {
    if (!current()) throw new Error('选择或访问范围已变化，请重新核对');
  };
  const restore = action === 'restore';
  const scope = restore ? { ...filter, trashedOnly: true } : filter;
  const pages: ReviewedVersion[][] = [];
  let unverified = 0;
  for (let offset = 0; offset < ids.length; offset += REVIEW_LIMIT) {
    assertCurrent();
    const page = ids.slice(offset, offset + REVIEW_LIMIT);
    const { items } = await api.getTimelineItemsByIds(page, scope, undefined, '1', selectionRevision);
    assertCurrent();
    const byId = new Map(items.map(item => [item.id, item]));
    const expected: ReviewedVersion[] = [];
    for (const id of page) {
      const indexed = byId.get(id);
      if (!indexed) throw new Error('项目或访问范围已变化，请刷新后重新选择');
      const item = shown.get(id) ?? indexed;
      if (restore && (!indexed.contentKey || indexed.isMissing)) {
        // A legacy trash record cannot acquire a trusted hash by reading
        // whatever happens to occupy the original path today.
        unverified++;
        continue;
      }
      let [version] = reviewedVersions([item], [indexed], restore);
      if (!version.contentKey) {
        const verified = await api.getTimelineItemsByIds([id], scope, undefined, 'verify', selectionRevision);
        assertCurrent();
        [version] = reviewedVersions([indexed], verified.items);
        if (!version.contentKey) throw new Error(`无法核验「${item.filename}」，请检查原件后再试`);
      }
      expected.push(version);
    }
    if (expected.length) pages.push(expected);
  }
  const warnings = unverified ? [`${unverified} 项缺少原件核验信息，已保留在回收站`] : [];
  if (!pages.length) throw new Error(warnings.join('，'));
  return performPages(pages, current, async expected => {
    let result: BatchActionResult;
    try {
      result = await (restore ? api.restoreChecked(expected) : api.trashChecked(expected));
    } catch (error) {
      if (!restore || !(error instanceof ApiHttpError) || error.status !== 409 || !error.restoreIssues) throw error;
      assertReceipt(expected, [], error.restoreIssues);
      return { failure: error, restoreIssues: error.restoreIssues };
    }
    const completed = restore ? result.restoredIds : result.trashUndo?.mediaIds;
    if (result.ok !== true || !completed || result.affected !== completed.length ||
        (!restore && result.restoreIssues?.length)) {
      throw new Error('服务端未确认操作结果，请刷新后核对');
    }
    assertReceipt(expected, completed, result.restoreIssues);
    return result;
  }, warnings);
}

export function undoCheckedTrash(receipts: TrashUndo[], current: () => boolean) {
  return performPages(receipts, current, receipt => api.undoTrash(receipt));
}

// Each server transaction has its own undo ticket. Even a later page failing
// must leave earlier successes visible and undoable.
type FailedRestorePage = { failure: ApiHttpError; restoreIssues: TrashRestoreIssue[] };
async function performPages<T>(pages: T[], current: () => boolean,
  send: (page: T) => Promise<BatchActionResult | FailedRestorePage>, warnings: string[] = []): Promise<CheckedResult> {
  const receipts: TrashUndo[] = [];
  const restoredIds: number[] = [];
  const restoreIssues: TrashRestoreIssue[] = [];
  let last: BatchActionResult | undefined;
  let failure: ApiHttpError | undefined;
  let affected = 0;
  for (const page of pages) {
    try {
      if (!current()) throw new Error('选择或访问范围已变化，请重新核对');
      const result = await send(page);
      if ('failure' in result) {
        restoreIssues.push(...result.restoreIssues);
        failure = result.failure;
        continue;
      }
      last = result;
      affected += result.affected;
      if (result.trashUndo) receipts.push(result.trashUndo);
      if (result.restoredIds) restoredIds.push(...result.restoredIds);
      if (result.restoreIssues) restoreIssues.push(...result.restoreIssues);
    } catch (error) {
      if (!last) throw error;
      warnings.push('后续批次已停止，' + (error as Error).message);
      break;
    }
  }
  if (!last && failure) {
    const message = pages.length === 1 ? failure.message : `未能恢复 ${restoreIssues.length} 项，仍保留在回收站`;
    const error = new ApiHttpError([message, ...warnings].join('，'), 409);
    error.restoreIssues = restoreIssues;
    throw error;
  }
  if (!last) throw new Error('未收到操作结果，请刷新后核对');
  return { ...last, affected, receipts, restoredIds, restoreIssues, warning: warnings.join('，') };
}
