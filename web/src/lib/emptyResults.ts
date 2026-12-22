import type { NavSection } from './types';

export function emptyResults(input: {
  section: NavSection; sectionTitle: string; search: string; hasFilters: boolean; videoOnly: boolean;
  includeSubfolders: boolean; folderCount?: number; inboxCount?: number; trashCount?: number;
  missingRule: boolean; savedQuery?: string;
}) {
  const { section, sectionTitle, search, hasFilters, videoOnly, includeSubfolders, folderCount, inboxCount, trashCount, missingRule, savedQuery } = input;
  const smart = section === 'smartAlbum';
  const query = search || savedQuery || '';
  const canSearchAll = section !== 'all' && section !== 'trash' && !missingRule && Boolean(query || hasFilters);
  let title = '当前视图暂无照片或视频';
  let detail = '';
  let clear = smart ? '清除临时筛选' : '清除条件';
  if (missingRule) {
    title = '当前智能相册不可用';
    detail = '请确认访问权限，或重新选择智能相册。';
  } else if (hasFilters) {
    title = search ? `在「${sectionTitle}」中未找到“${search}”` : `「${sectionTitle}」中没有符合条件的项目`;
    if (section === 'inbox') {
      if (videoOnly) title = '没有待整理的视频';
      if (inboxCount) {
        detail = videoOnly ? `另有 ${inboxCount.toLocaleString()} 张照片待整理。` : `还有 ${inboxCount.toLocaleString()} 项待整理。`;
        clear = `查看全部 ${inboxCount.toLocaleString()} 项`;
      }
    } else if (section === 'folderAlbum' && folderCount !== undefined) {
      detail = `查找范围为${includeSubfolders ? '当前目录及子相册' : '仅当前目录'}，共 ${folderCount.toLocaleString()} 项。`;
    } else if (smart) {
      detail = '清除临时筛选后仍保留已保存的相册规则。';
    } else if (section === 'trash' && trashCount) {
      detail = `回收站共有 ${trashCount.toLocaleString()} 项。`;
    }
  } else if (section === 'inbox') {
    title = inboxCount === 0 ? '待整理已清空' : '当前没有可挑选的项目';
    detail = '新照片入库后，尚未整理的项目会出现在这里。';
  } else if (section === 'folderAlbum') {
    title = includeSubfolders ? '此目录及子相册暂无照片' : '此目录暂无直属照片';
  } else if (section === 'album') {
    title = '此精选集暂无照片';
    detail = '选中照片后使用「加入精选集」，原件留在原目录。';
  } else if (smart) {
    title = '目前没有符合已保存规则的项目';
    detail = '符合规则的新照片会自动出现在这里。';
  } else if (section === 'trash') {
    title = '回收站是空的';
    detail = '移入回收站的项目可以在这里恢复。';
  }
  return { title, detail, clear, canSearchAll, query };
}
