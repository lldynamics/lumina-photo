import React from 'react';
import type { MediaDetail } from '../../lib/types';

interface LightboxFaceOverlayProps {
  imgBox: { left: number; top: number; width: number; height: number } | null;
  faces: MediaDetail['faces'];
  showFaceBoxes: boolean;
  hoveredFaceId: number | null;
  editingFaceId: number | null;
  onHoverFace: (id: number | null) => void;
  onSelectFace: (id: number) => void;
  onJumpToPerson?: (personId: number) => void;
  onOpenInfo: () => void;
  onCloseLightbox: () => void;
}

export const LightboxFaceOverlay: React.FC<LightboxFaceOverlayProps> = ({
  imgBox,
  faces,
  showFaceBoxes,
  hoveredFaceId,
  editingFaceId,
  onHoverFace,
  onSelectFace,
  onJumpToPerson,
  onOpenInfo,
  onCloseLightbox,
}) => {
  if (
    !imgBox ||
    !faces ||
    faces.length === 0 ||
    (!showFaceBoxes && hoveredFaceId === null && editingFaceId === null)
  ) {
    return null;
  }

  return (
    <div
      className="absolute pointer-events-none z-10"
      style={{
        left: `${imgBox.left}px`,
        top: `${imgBox.top}px`,
        width: `${imgBox.width}px`,
        height: `${imgBox.height}px`,
      }}
    >
      {faces
        .filter(
          (f) =>
            showFaceBoxes ||
            f.id === hoveredFaceId ||
            f.id === editingFaceId,
        )
        .map((face) => {
          const isActive =
            face.id === hoveredFaceId || face.id === editingFaceId;
          const label =
            face.personName ||
            (face.personId ? `未命名 #${face.personId}` : '人物');
          const leftPct = Math.max(0, Math.min(100, face.boxX * 100));
          const topPct = Math.max(0, Math.min(100, face.boxY * 100));
          const widthPct = Math.max(2, Math.min(100 - leftPct, face.boxW * 100));
          const heightPct = Math.max(2, Math.min(100 - topPct, face.boxH * 100));
          return (
            <div
              key={face.id}
              style={{
                left: `${leftPct}%`,
                top: `${topPct}%`,
                width: `${widthPct}%`,
                height: `${heightPct}%`,
              }}
              onMouseEnter={() => onHoverFace(face.id)}
              onMouseLeave={() => onHoverFace(null)}
              onClick={(e) => {
                e.stopPropagation();
                onSelectFace(face.id);
              }}
              className={`pointer-events-auto absolute rounded-lg border-2 transition-all cursor-pointer ${
                isActive
                  ? 'border-sky-400 bg-sky-400/15 shadow-[0_0_0_2px_rgba(56,189,248,0.35)]'
                  : 'border-white/75 hover:border-sky-300 bg-black/5'
              }`}
              title={`${label} · 点击定位至人物面板`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (face.personId && onJumpToPerson) {
                    onJumpToPerson(face.personId);
                    onCloseLightbox();
                  } else {
                    onOpenInfo();
                  }
                }}
                className={`absolute left-1/2 -translate-x-1/2 -bottom-6 px-2 py-0.5 rounded-full text-[10px] font-medium whitespace-nowrap shadow-md transition-colors ${
                  isActive
                    ? 'bg-sky-500 text-white'
                    : 'bg-black/75 text-zinc-100 hover:bg-sky-600'
                }`}
              >
                {label}
              </button>
            </div>
          );
        })}
    </div>
  );
};
