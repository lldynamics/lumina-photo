import {
  useEffect,
  useEffectEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { MediaDetail, MediaItem } from '../../lib/types';
import type { LightboxCapabilities, LightboxProps } from './capabilities';
import type { VideoTransport } from './LightboxVideo';
import type { useLightboxEdits } from './useLightboxEdits';

type Toggle = Dispatch<SetStateAction<boolean>>;
type KeyboardOptions = Pick<LightboxProps, 'onClose' | 'items'> &
  Pick<
    ReturnType<typeof useLightboxEdits>,
    'transformBusy' | 'editBusy' | 'isFav' | 'applySingleUpdate' | 'applyBatch' | 'handleRotate'
  > & {
    cropModeOpen: boolean;
    infoOpen: boolean;
    liveDownloadOpen: boolean;
    shortcutsOpen: boolean;
    goPrev: () => void;
    goNext: () => void;
    caps: LightboxCapabilities;
    openCropEditor: () => void;
    adjustZoom: (delta: number) => void;
    resetZoom: () => void;
    detail: MediaDetail | null;
    currentItem?: MediaItem;
    videoTransport: RefObject<VideoTransport | null>;
    scaleRef: RefObject<number>;
    setCropModeOpen: Toggle;
    setLiveDownloadOpen: Toggle;
    setShortcutsOpen: Toggle;
    setInfoOpen: Toggle;
    setSlideshowPlaying: Toggle;
    setShowFaceBoxes: Toggle;
    setScale: (scale: number) => void;
  };

export function useLightboxKeyboard({
  cropModeOpen,
  infoOpen,
  transformBusy,
  editBusy,
  liveDownloadOpen,
  shortcutsOpen,
  onClose,
  goPrev,
  goNext,
  items,
  caps,
  applySingleUpdate,
  applyBatch,
  handleRotate,
  openCropEditor,
  adjustZoom,
  resetZoom,
  isFav,
  detail,
  currentItem,
  videoTransport,
  scaleRef,
  setCropModeOpen,
  setLiveDownloadOpen,
  setShortcutsOpen,
  setInfoOpen,
  setSlideshowPlaying,
  setShowFaceBoxes,
  setScale,
}: KeyboardOptions) {
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (
      e.isComposing ||
      e.defaultPrevented ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      document.querySelector('[data-confirmation]')
    )
      return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
    )
      return;

    if (cropModeOpen) {
      if (e.key === 'Escape' && !transformBusy) {
        e.preventDefault();
        setCropModeOpen(false);
      }
      return;
    }
    if (liveDownloadOpen && e.key === 'Escape') {
      e.preventDefault();
      return setLiveDownloadOpen(false);
    }
    if (shortcutsOpen) {
      if (e.key === 'Escape' || e.key === '?' || (e.key === '/' && e.shiftKey)) {
        e.preventDefault();
        setShortcutsOpen(false);
      }
      return;
    }

    const key = e.key.toLowerCase();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (infoOpen && !window.matchMedia('(min-width: 48rem)').matches) return setInfoOpen(false);
      onClose();
    } else if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
      e.preventDefault();
      setShortcutsOpen((v) => !v);
    } else if (currentItem?.mediaType === 'video' && [' ', 'k', 'j', 'l', 'm'].includes(key)) {
      videoTransport.current?.handleKey(e);
    } else if (e.key === ' ' && currentItem?.mediaType !== 'video') {
      if (target?.closest?.('button, a, video, [role="button"]')) return;
      e.preventDefault();
      if (items.length > 1) setSlideshowPlaying((v) => !v);
    } else if (e.key === 'ArrowLeft') {
      if (target?.tagName === 'VIDEO') return;
      e.preventDefault();
      goPrev();
    } else if (e.key === 'ArrowRight') {
      if (target?.tagName === 'VIDEO') return;
      e.preventDefault();
      goNext();
    } else if (currentItem?.mediaType === 'photo' && (e.key === '+' || e.key === '=')) {
      e.preventDefault();
      adjustZoom(0.5);
    } else if (currentItem?.mediaType === 'photo' && (e.key === '-' || e.key === '_')) {
      e.preventDefault();
      adjustZoom(-0.5);
    } else if (currentItem?.mediaType === 'photo' && key === 'z') {
      e.preventDefault();
      if (scaleRef.current > 1) resetZoom();
      else setScale(2);
    } else if (
      caps.canInspect &&
      currentItem?.mediaType === 'photo' &&
      key === 'b' &&
      detail?.faces?.length
    ) {
      e.preventDefault();
      setShowFaceBoxes((v) => !v);
    } else if (caps.canEdit && e.key >= '0' && e.key <= '5') {
      e.preventDefault();
      void applySingleUpdate({ rating: Number(e.key) });
    } else if (caps.canEdit && key === 'f') {
      e.preventDefault();
      void applySingleUpdate({ isFavorite: !isFav });
    } else if (caps.canEdit && (key === 'x' || e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      if (!e.repeat) void applyBatch('trash');
    } else if (caps.canInspect && key === 'i') {
      e.preventDefault();
      setInfoOpen((v) => !v);
    } else if (caps.canEdit && key === 'r') {
      e.preventDefault();
      void handleRotate(e.shiftKey ? 270 : 90);
    } else if (caps.canEdit && !editBusy && currentItem?.mediaType === 'photo' && key === 'c') {
      e.preventDefault();
      openCropEditor();
    }
  });

  useEffect(() => {
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
