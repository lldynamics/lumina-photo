import React from 'react';
import { Keyboard, X } from 'lucide-react';

interface LightboxShortcutsOverlayProps {
  open: boolean;
  shareToken?: string;
  readOnly?: boolean;
  onClose: () => void;
}

export const LightboxShortcutsOverlay: React.FC<LightboxShortcutsOverlayProps> = ({
  open,
  shareToken,
  readOnly = false,
  onClose,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-zinc-900/95 border border-zinc-700/80 shadow-2xl overflow-hidden text-xs text-zinc-200">
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <div className="flex items-center gap-2 font-semibold text-sm text-white">
            <Keyboard className="w-4 h-4 text-sky-400" />
            灯箱快捷键速查
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-3">
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-zinc-400">
              浏览与幻灯片
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {[
                ['← / →', '上一张 / 下一张'],
                ['Space', '幻灯片播放 / 暂停'],
                ['+ / -', '放大 / 缩小照片'],
                ['Z / 双击', '2× 缩放 / 还原'],
                ['Esc', '关闭面板 / 退出灯箱'],
                ['?', '打开 / 关闭本速查'],
              ].map(([k, desc]) => (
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

          {!shareToken && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-zinc-400">
                挑片与标注
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  ...(!readOnly
                    ? [
                        ['1 – 5 / 0', '打星 / 清除星级'],
                        ['F', '收藏 / 取消收藏'],
                        ['R / Shift+R', '顺 / 逆时针旋转 90°'],
                        ['C', '裁剪、翻转与比例调整'],
                        ['X / Del', '移入软件回收站'],
                      ]
                    : []),
                  ['I', '开关右侧详情面板'],
                  ['B', '开关原图人脸框'],
                ].map(([k, desc]) => (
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
          )}
        </div>
      </div>
    </div>
  );
};
