import type { BackupSummaryResponse } from './types';
import { formatFullDateTime } from './format';

type Archive = BackupSummaryResponse['backups'][number];

export function describeCoverage(backup: Pick<Archive, 'indexedCount' | 'identityCoverage'>) {
  if (!backup.identityCoverage) return null;
  const { identified, unverified } = backup.identityCoverage;
  const total = backup.indexedCount == null ? '本次备份未提供索引总数' : `本次备份共 ${backup.indexedCount} 条索引`;
  const checked = identified + unverified;
  if (!checked) return `${total}。没有需要单独核验指纹的记录。`;
  return `${total}。单独核验指纹的记录共 ${checked} 条，已确认 ${identified} 条，无法确认 ${unverified} 条。其余索引不计入指纹统计。`;
}

export function deletionMessage(archive: Archive, backups: Archive[]) {
  // The server lists archives newest first, including manual backups.
  const recent = backups.find(item => item.filename.startsWith('pre-restore-')) === archive;
  return `永久删除备份「${archive.filename}」？\n${formatFullDateTime(archive.createdAt)}${recent ? ' · 这是最近的合并前快照' : ''}\n删除后无法撤销。`;
}

export function confirmRemoval(
  review: { archive: Archive; session: string | null; ready: boolean },
  backups: Archive[], currentSession: () => string | null, confirm: (message: string) => boolean,
) {
  return review.ready && backups.includes(review.archive) && review.session === currentSession()
    && confirm(deletionMessage(review.archive, backups)) && review.session === currentSession();
}
