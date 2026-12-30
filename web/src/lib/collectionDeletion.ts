export type CollectionKind = 'albums' | 'tags';

export interface CollectionDeletionPreview {
  id: number;
  title: string;
  childCount: number;
  mediaCount: number;
  shareCount: number;
  version: string;
}

export async function confirmCollectionDeletion(
  kind: CollectionKind, id: number, title: string | undefined, preview: CollectionDeletionPreview,
  ask: (message: string, label: string) => Promise<boolean>,
): Promise<string | null> {
  const album = kind === 'albums';
  if (!title || !preview || preview.id !== id || preview.title !== title ||
    typeof preview.version !== 'string' || !/^[0-9a-f]{64}$/.test(preview.version) ||
    ![preview.childCount, preview.mediaCount, preview.shareCount].every(n => Number.isSafeInteger(n) && n >= 0) ||
    (!album && preview.shareCount !== 0)) {
    throw new Error('无法核对删除范围，请刷新后重试');
  }
  const { childCount, mediaCount, shareCount, version } = preview;
  const target = (album ? '精选集' : '标签') + '「' + title + '」';
  const children = album ? '子精选集' : '子标签';
  const impact = [
    `将删除${target}及其下所有 ${childCount} 个${children}。`,
    `将移除与 ${mediaCount} 项照片或视频的关联（含回收站）。原始文件会保留。`,
  ];
  if (album) impact.push(`将同时删除 ${shareCount} 条关联分享链接（含已过期的链接）。`);
  if (!await ask(impact.join('\n'), '继续')) return null;
  const confirm = `确定删除${target}吗？\n删除后无法恢复。`;
  return await ask(confirm, '确认删除') ? version : null;
}
