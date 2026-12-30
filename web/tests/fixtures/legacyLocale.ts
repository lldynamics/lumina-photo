// Legacy label conversions only. Both the library and public viewer use zh-CN.
export type LocaleChoice = 'auto' | 'zh-CN' | 'en';
export type ResolvedLocale = 'zh-CN' | 'en';

const EN_DICTIONARY: Readonly<Record<string, string>> = {
  // Navigation & shell
  全部照片: 'All Photos',
  待整理: 'Inbox',
  我的收藏: 'Favorites',
  足迹地图: 'Map',
  人物相册: 'People',
  家庭共享: 'Family',
  空间与大文件: 'Storage',
  查重与连拍: 'Duplicates',
  回收站: 'Trash',
  年度与洞察: 'Insights',
  'AI 语义搜图': 'AI Search',
  设置中心: 'Settings',
  相册目录: 'Folders',
  精选集: 'Albums',
  智能相册: 'Smart Albums',
  标签: 'Tags',
  // Top bar & actions
  '搜索照片、地点、文字或人物…': 'Search photos, places, text, or people…',
  上传: 'Upload',
  筛选: 'Filter',
  显示: 'Display',
  更多操作: 'More',
  全部: 'All',
  照片: 'Photos',
  视频: 'Videos',
  退出沉浸: 'Exit Immersive',
  退出沉浸浏览: 'Exit Immersive View',
  '正在连接 Lumina 相册...': 'Connecting to Lumina Photo...',
  暂时无法连接到相册服务: 'Unable to reach Lumina server',
  重新连接: 'Reconnect',
  // Auth & Security
  'Lumina 相册 · 登录': 'Lumina Photo · Sign In',
  解锁进入相册: 'Unlock Gallery',
  '验证中...': 'Verifying...',
  管理员口令: 'Admin Passcode',
  家庭成员账号: 'Family Account',
  退出登录: 'Sign Out',
  活跃会话: 'Active Sessions',
  审计日志: 'Audit Log',
  当前设备: 'This Device',
  注销其他设备: 'Sign Out Other Devices',
  注销此设备: 'Revoke',
  暂无其他活跃会话: 'No active sessions recorded yet',
  暂无安全审计记录: 'No security audit records yet',
  刷新: 'Refresh',
  // Backup & Snapshots
  完整数据库快照: 'Full Database Snapshots',
  创建完整快照: 'Create Full Snapshot',
  '创建中...': 'Creating...',
  暂无完整数据库快照: 'No full database snapshots yet',
  已校验: 'Verified',
  自动: 'Auto',
  手动: 'Manual',
  删除: 'Delete',
  // Settings & Appearance
  外观与显示: 'Appearance & Display',
  '语言 / Language': 'Language / 语言',
  跟随浏览器: 'System Default',
  简体中文: '简体中文',
  English: 'English',
  外观主题与相册密度: 'Theme & Grid Density',
  跟随系统: 'System',
  浅色模式: 'Light',
  暖纸画廊: 'Warm Paper',
  深色模式: 'Dark',
  '纯黑 OLED': 'Pure OLED',
  缩略图边角风格: 'Thumbnail Corners',
  微圆角: 'Rounded',
  直角拼接: 'Sharp',
  灯箱背景启用柔和环境氛围光: 'Soft ambient glow behind photos in lightbox',
  时间轴默认网格密度: 'Default Timeline Grid Density',
  '偏好仅保存在当前浏览器本地，实时生效':
    'Preferences are stored locally in this browser and take effect immediately',
  '导出 OpenAPI 3.1 契约 (JSON)': 'View OpenAPI 3.1 Contract (JSON)',
  // Playback
  原画直播: 'Original',
  兼容原画: 'Compat Original',
  '720p 省流': '720p Data Saver',
  重试播放: 'Retry Playback',
  下载原视频: 'Download Original Video',
};

export function resolveLocale(choice: LocaleChoice, navigatorLang?: string): ResolvedLocale {
  if (choice === 'zh-CN' || choice === 'en') return choice;
  const raw = (
    navigatorLang ?? (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
  ).toLowerCase();
  if (raw.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function translate(locale: ResolvedLocale, zhText: string): string {
  if (locale === 'zh-CN') return zhText;
  return EN_DICTIONARY[zhText] ?? zhText;
}
