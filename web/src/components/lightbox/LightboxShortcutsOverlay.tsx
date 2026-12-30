import type { LightboxCapabilities } from './capabilities';
import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { useModalFocus } from '../../hooks/useModalFocus';

const BROWSE_SHORTCUTS: Array<[string, string]> = [
  ['← / →', '上一张 / 下一张'],
  ['Space', '视频或幻灯片播放 / 暂停'],
  ['J / L', '视频后退 / 前进 10 秒'],
  ['K / M', '视频播放暂停 / 静音开关'],
  ['+ / -', '放大 / 缩小照片'],
  ['Z / 双击', '2× 缩放 / 还原'],
  ['Esc', '关闭面板 / 退出灯箱'],
  ['?', '打开 / 关闭本速查'],
];

const EDIT_SHORTCUTS: Array<[string, string]> = [
  ['1 – 5 / 0', '打星 / 清除星级'],
  ['F', '收藏 / 取消收藏'],
  ['R / Shift+R', '顺 / 逆时针旋转 90°'],
  ['C', '裁剪、翻转与比例调整'],
  ['X / Del', '移入软件回收站'],
  ['⌘ / Ctrl + Z', '撤销最近一次移入回收站'],
];

export const LightboxShortcutsOverlay: React.FC<{
  open: boolean;
  caps: LightboxCapabilities;
  onClose: () => void;
}> = ({ open, caps, onClose }) => {
  const dialogRef = useModalFocus(open, onClose);
  if (!open) return null;

  const sections: Array<{ title: string; items: Array<[string, string]> }> = [
    { title: '浏览与幻灯片', items: BROWSE_SHORTCUTS },
    ...(!caps.canInspect
      ? []
      : [
          {
            title: '挑片与标注',
            items: [
              ...(caps.canEdit ? EDIT_SHORTCUTS : []),
              ['I', '开关右侧详情面板'],
              ['B', '开关原图人脸框'],
            ] as Array<[string, string]>,
          },
        ]),
  ];

  return (
    <div
      className="fixed inset-0 z-40 safe-card flex items-center justify-center bg-black/65 backdrop-blur-xs"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="灯箱快捷键速查"
        tabIndex={-1}
        className="w-full max-w-md max-h-full rounded-2xl bg-zinc-900/95 border border-zinc-700/80 shadow-2xl overflow-y-auto text-xs text-zinc-200 outline-none"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <div className="flex items-center gap-2 font-semibold text-sm text-white">
            <Keyboard className="w-4 h-4 text-sky-400" />
            灯箱快捷键速查
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-3">
          {sections.map((sec) => (
            <div key={sec.title} className="space-y-1.5">
              <div className="text-[11px] font-semibold text-zinc-400">{sec.title}</div>
              <div className="grid grid-cols-1 min-[29rem]:grid-cols-2 gap-1.5">
                {sec.items.map(([k, desc]) => (
                  <div
                    key={k}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-zinc-800/80"
                  >
                    <span className="text-zinc-300">{desc}</span>
                    <kbd className="px-1.5 py-0.5 rounded bg-zinc-700 text-white font-mono text-[10px] shrink-0">
                      {k}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
