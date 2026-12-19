import { formatBytes } from './format';
import type {
  IngestWatcherProgress,
  IngestRunResult,
  SourceCleanupPreview,
  SourceCleanupResult,
} from './types';

export function formatIngestResult(result: Omit<IngestRunResult,'watcher'> & {watcher?: Pick<IngestRunResult['watcher'],'lastStatus'>}): string {
  const parts: string[] = [];
  if (result.cancelled) parts.push('已停止入库');
  if (result.importedCount) parts.push(`新增 ${result.importedCount} 项（${formatBytes(result.importedBytes)}）`);
  if (result.duplicateCount) {
    parts.push(`重复 ${result.duplicateCount} 项`);
    if (result.trashedDuplicateCount) parts.push(`其中 ${result.trashedDuplicateCount} 项已移入废纸篓`);
    const remaining = result.duplicateCount - result.trashedDuplicateCount;
    if (remaining > 0) parts.push(`保留 ${remaining} 项重复文件`);
  }
  if (result.cleanedRetainedCount) parts.push(`清理留底 ${result.cleanedRetainedCount} 项`);
  if (result.removedEmptyDirCount) parts.push(`移除 ${result.removedEmptyDirCount} 个空目录`);
  if (result.skippedUnsupported) parts.push(`跳过 ${result.skippedUnsupported} 项不支持的文件`);
  if (result.deferredReason) parts.push(result.deferredReason);
  else if (result.deferred) parts.push('检测到文件仍在传输，已延后入库');
  if (result.errorCount) {
    if (!result.cancelled) parts.unshift(result.importedCount || result.duplicateCount ? '部分入库未完成' : '入库未完成');
    parts.push(`${result.errorCount} 项异常，请查看入库记录`);
  }
  return parts.join('，') || result.watcher?.lastStatus || '收件箱当前没有待入库的新照片或视频';
}

export interface CleanupSelection {
  cleanDuplicates: boolean;
  cleanRetained: boolean;
  pruneEmptyDirs: boolean;
}

export function summarizeCleanupPreview(preview: SourceCleanupPreview) {
  const totalCleanableItems =
    preview.verifiedDuplicateCount + preview.verifiedRetainedCount + preview.emptyDirCount;
  const totalCleanableBytes =
    preview.verifiedDuplicateBytes + preview.verifiedRetainedBytes;
  const hasAnythingToClean = totalCleanableItems > 0;
  const canExecute = !preview.blockedByActiveTransfer && hasAnythingToClean;
  const defaultOptions: CleanupSelection = {
    cleanDuplicates: preview.verifiedDuplicateCount > 0,
    cleanRetained: preview.verifiedRetainedCount > 0,
    pruneEmptyDirs: preview.emptyDirCount > 0,
  };
  return {
    totalCleanableItems,
    totalCleanableBytes,
    hasAnythingToClean,
    canExecute,
    defaultOptions,
  };
}

export function hasSelectedCleanupWork(preview: SourceCleanupPreview, opts: CleanupSelection): boolean {
  if (preview.blockedByActiveTransfer) return false;
  return (
    (opts.cleanDuplicates && preview.verifiedDuplicateCount > 0) ||
    (opts.cleanRetained && preview.verifiedRetainedCount > 0) ||
    (opts.pruneEmptyDirs && preview.emptyDirCount > 0)
  );
}

export function formatCleanupResult(result: SourceCleanupResult): string {
  const parts: string[] = [];
  if (result.trashedDuplicateCount > 0) {
    parts.push(`已将 ${result.trashedDuplicateCount} 项已核验原片移入系统废纸篓（${formatBytes(result.trashedDuplicateBytes)}）`);
  }
  if (result.cleanedRetainedCount > 0) {
    parts.push(`清理 ${result.cleanedRetainedCount} 项已核验留底（${formatBytes(result.cleanedRetainedBytes)}）`);
  }
  if (result.removedEmptyDirCount > 0) {
    parts.push(`移除 ${result.removedEmptyDirCount} 个空子目录`);
  }
  if (parts.length === 0) {
    parts.push('本次未清理任何文件');
  }
  if (result.skippedDuplicateCount > 0) {
    parts.push(`保留 ${result.skippedDuplicateCount} 项未通过复核的文件`);
  }
  if (result.unverifiedRetainedCount > 0) {
    parts.push(`保留 ${result.unverifiedRetainedCount} 项待核验留底`);
  }
  if (result.errorCount > 0) {
    parts.push(`存在 ${result.errorCount} 项异常`);
  }
  return parts.join('，');
}

export function describeIngestPhase(phase: IngestWatcherProgress['phase']): string {
  switch (phase) {
    case 'inspecting':
      return '检查传输状态';
    case 'discovering':
      return '扫描目录文件';
    case 'importing':
      return '查重并入库';
    case 'handoff':
      return '同步手机回执';
    case 'cleaning':
      return '清理留底与空目录';
  }
}

export function describeBackupVerification(row: {
  source: string;
  status: string;
  backupVerified?: number | boolean | null;
}): 'verified' | 'unverified' | 'none' {
  if (row.backupVerified === 1 || row.backupVerified === true) return 'verified';
  if (row.source === 'iphone' && row.status === 'success') return 'unverified';
  return 'none';
}
