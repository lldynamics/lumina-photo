import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeBackupVerification,
  describeIngestPhase,
  formatCleanupResult,
  formatIngestResult,
  hasSelectedCleanupWork,
  inboxPathConflict,
  summarizeCleanupPreview,
} from '../src/lib/backupCleanup';
import type { SourceCleanupPreview } from '../src/lib/types';

test('inbox selection reports overlapping absolute directories without prefix false positives', () => {
  const libraries = [{ rootPath: '/mount/photos', libraryName: '旅行' }];
  const watchers = [{ sourcePath: '/mount/inbox', name: '手机' }];
  const conflict = (path: string) => inboxPathConflict(path, libraries, watchers);
  for (const path of ['/mount/photos/', '/mount/photos/2020', '/mount', '/']) assert.match(conflict(path)!, /旅行/);
  assert.match(conflict('/mount/inbox/sub')!, /手机/);
  for (const path of ['/mount/photos-2', '/mount/inbox2', '', '/mount/photos/../legal']) assert.equal(conflict(path), null);
  assert.match(inboxPathConflict('C:\\photos\\inbox', [{rootPath:'C:/photos', libraryName:'测试'}], [])!, /测试/);
  assert.equal(inboxPathConflict('/any', [{rootPath:'', libraryName:'隐藏'}], []), null);
});

test('immediate ingest distinguishes failures, partial work, cancellation and actual duplicate disposal', () => {
  const base = {totalScanned:2,importedCount:0,duplicateCount:0,trashedDuplicateCount:0,skippedUnsupported:0,errorCount:0,importedBytes:0,errors:[]};
  const failed = formatIngestResult({...base,errorCount:2});
  assert.match(failed,/2 项异常/);
  assert.doesNotMatch(failed,/没有待入库/);
  assert.match(formatIngestResult({...base,importedCount:3,errorCount:2}),/部分.*新增 3 项.*2 项异常/);
  assert.match(formatIngestResult({...base,duplicateCount:5,trashedDuplicateCount:2}),/重复 5 项.*2 项已移入废纸篓.*保留 3 项/);
  assert.match(formatIngestResult({...base,cancelled:true,importedCount:1,errorCount:1}),/停止.*新增 1 项.*1 项异常/);
  assert.match(formatIngestResult({...base,skippedUnsupported:2}),/跳过 2 项/);
});

function makePreview(overrides: Partial<SourceCleanupPreview> = {}): SourceCleanupPreview {
  return {
    sourcePath: '/tmp/inbox',
    blockedByActiveTransfer: false,
    activeTransferReason: null,
    pendingTransferRequests: 0,
    youngFileCount: 0,
    verifiedDuplicateCount: 3,
    verifiedDuplicateBytes: 1024 * 1024 * 6,
    verifiedDuplicates: [],
    unbackedMediaCount: 2,
    unbackedMediaBytes: 1024 * 1024 * 4,
    verifiedRetainedCount: 1,
    verifiedRetainedBytes: 1024 * 1024 * 2,
    unverifiedRetainedCount: 0,
    unverifiedRetainedBytes: 0,
    emptyDirCount: 2,
    otherFileCount: 1,
    errors: [],
    ...overrides,
  };
}

test('summarizeCleanupPreview computes cleanable totals, defaults, and active-transfer blocking', () => {
  const normal = summarizeCleanupPreview(makePreview());
  assert.equal(normal.totalCleanableItems, 6);
  assert.equal(normal.totalCleanableBytes, 8 * 1024 * 1024);
  assert.equal(normal.hasAnythingToClean, true);
  assert.equal(normal.canExecute, true);
  assert.deepEqual(normal.defaultOptions, {
    cleanDuplicates: true,
    cleanRetained: true,
    pruneEmptyDirs: true,
  });

  const blocked = summarizeCleanupPreview(makePreview({
    blockedByActiveTransfer: true,
    activeTransferReason: '传输中',
  }));
  assert.equal(blocked.canExecute, false);
  assert.equal(hasSelectedCleanupWork(makePreview({ blockedByActiveTransfer: true }), normal.defaultOptions), false);

  const partial = makePreview({ verifiedDuplicateCount: 0, verifiedRetainedCount: 0, emptyDirCount: 1 });
  assert.deepEqual(summarizeCleanupPreview(partial).defaultOptions, {
    cleanDuplicates: false,
    cleanRetained: false,
    pruneEmptyDirs: true,
  });
  assert.equal(hasSelectedCleanupWork(partial, { cleanDuplicates: true, cleanRetained: false, pruneEmptyDirs: false }), false);
  assert.equal(hasSelectedCleanupWork(partial, { cleanDuplicates: false, cleanRetained: false, pruneEmptyDirs: true }), true);
});

test('formatCleanupResult summarizes trashed duplicates, retained cleanup, empty dirs, and skipped items', () => {
  const text = formatCleanupResult({
    trashedDuplicateCount: 4,
    trashedDuplicateBytes: 5 * 1024 * 1024,
    skippedDuplicateCount: 1,
    cleanedRetainedCount: 2,
    cleanedRetainedBytes: 1024 * 1024,
    unverifiedRetainedCount: 1,
    removedEmptyDirCount: 3,
    errorCount: 1,
    errors: ['disk busy'],
  });
  assert.match(text, /4 项已核验原片移入系统废纸篓/);
  assert.match(text, /清理 2 项已核验留底/);
  assert.match(text, /移除 3 个空子目录/);
  assert.match(text, /保留 1 项未通过复核的文件/);
  assert.match(text, /保留 1 项待核验留底/);
  assert.match(text, /存在 1 项异常/);

  const empty = formatCleanupResult({
    trashedDuplicateCount: 0,
    trashedDuplicateBytes: 0,
    skippedDuplicateCount: 0,
    cleanedRetainedCount: 0,
    cleanedRetainedBytes: 0,
    unverifiedRetainedCount: 0,
    removedEmptyDirCount: 0,
    errorCount: 0,
    errors: [],
  });
  assert.equal(empty, '本次未清理任何文件');
});

test('describeIngestPhase and describeBackupVerification map states accurately', () => {
  assert.equal(describeIngestPhase('inspecting'), '检查传输状态');
  assert.equal(describeIngestPhase('discovering'), '扫描目录文件');
  assert.equal(describeIngestPhase('importing'), '查重并入库');
  assert.equal(describeIngestPhase('handoff'), '同步手机回执');
  assert.equal(describeIngestPhase('cleaning'), '清理留底与空目录');

  assert.equal(describeBackupVerification({ source: 'iphone', status: 'success', backupVerified: 1 }), 'verified');
  assert.equal(describeBackupVerification({ source: 'iphone', status: 'success', backupVerified: true }), 'verified');
  assert.equal(describeBackupVerification({ source: 'iphone', status: 'success', backupVerified: 0 }), 'unverified');
  assert.equal(describeBackupVerification({ source: 'iphone', status: 'failed', backupVerified: 0 }), 'none');
  assert.equal(describeBackupVerification({ source: 'web', status: 'success', backupVerified: null }), 'none');
  assert.equal(describeBackupVerification({ source: 'iphone', status: 'failed', backupVerified: 1 }), 'none');
  assert.equal(describeBackupVerification({ source: 'web', status: 'success', backupVerified: true }), 'none');
});
