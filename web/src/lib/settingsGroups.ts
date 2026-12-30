export const SETTINGS_GROUPS = [
  { title: '外观与浏览', ids: ['appearance'] },
  { title: '图库管理', ids: ['libraries', 'privacy'] },
  { title: '设备与备份', ids: ['mobileBackup', 'backup'] },
  { title: '智能功能', ids: ['ai'] },
  { title: '家庭与共享', ids: ['security', 'shares', 'lan'] },
  { title: '系统管理', ids: ['diagnostics', 'updates'] },
] as const;
export type SettingsTab = typeof SETTINGS_GROUPS[number]['ids'][number];

const KEYWORDS: Record<SettingsTab, string> = {
  appearance: '照片墙 外观 偏好 密度 排列 紧凑 暗色 浅色 深色 OLED 纯黑 暖纸 画廊 圆角 直角 氛围光 播放 画质 视频 主题 地图 底图 幻灯片 人脸框',
  libraries: '添加 硬盘 文件夹 索引 扫描 挂载 NAS 目录',
  privacy: '隐私 排除 全部照片 隐藏 密码 访问锁 加密 解锁',
  mobileBackup: 'iPhone iOS 手机 自动入库 上传助手 配对 二维码 收件箱 核验 回执 上传历史 独立备份 PhotoSync 接收端 高级配置 环境变量 .env',
  backup: '恢复 自动备份 还原 导出 导入 快照 合并 数据库',
  ai: '智能 本地 离线 语义搜索 人脸识别 人物 文字识别 OCR SigLIP2 下载 模型',
  security: '密码 安全 家庭成员 权限 账号 登录 口令 退出',
  shares: '外链 分享链接 共享 二维码 撤销 访客',
  lan: '浏览 扫码 手机 局域网 二维码 远程 Tailscale HTTPS 网络',
  diagnostics: '清理 缓存 空间 硬件 转码 FFmpeg 服务 容器 系统诊断 主相册 高级配置 环境变量 .env',
  updates: '软件更新 版本 升级 下载 安装',
};

export function settingsGroups<T extends { id: SettingsTab; label: string; subtitle: string }>(visible: T[], query = '') {
  const byId = new Map(visible.map(item => [item.id, item]));
  const terms = query.toLowerCase().trim().split(/\s+/);
  return SETTINGS_GROUPS.map(group => ({
    title: group.title,
    items: group.ids.map(id => byId.get(id)).filter((item): item is T => {
      if (!item) return false;
      const text = [group.title, item.label, item.subtitle, KEYWORDS[item.id]].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    }),
  })).filter(group => group.items.length > 0);
}
