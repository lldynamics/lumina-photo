import { useEffect, useRef } from 'react';
import type { ActiveFolderSelection, NavSection } from '../lib/types';

interface NavHistoryState {
  luminaNav: true;
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagPath: string | null;
  lightboxOpen: boolean;
}

interface UseNavHistoryParams {
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagPath: string | null;
  lightboxOpen: boolean;
  onRestoreState: (state: {
    section?: NavSection;
    activeFolder: ActiveFolderSelection | null;
    activeAlbumId: number | null;
    activeSmartAlbumId: number | null;
    activePersonId: number | null;
    activeTagPath: string | null;
    closeLightbox: boolean;
  }) => void;
}

export function useNavHistory({
  section,
  activeFolder,
  activeAlbumId,
  activeSmartAlbumId,
  activePersonId,
  activeTagPath,
  lightboxOpen,
  onRestoreState,
}: UseNavHistoryParams): void {
  const suppressPushRef = useRef(false);
  const lastStateRef = useRef<NavHistoryState | null>(null);
  const onRestoreRef = useRef(onRestoreState);
  onRestoreRef.current = onRestoreState;

  useEffect(() => {
    const nextState: NavHistoryState = {
      luminaNav: true,
      section,
      activeFolder,
      activeAlbumId,
      activeSmartAlbumId,
      activePersonId,
      activeTagPath,
      lightboxOpen,
    };
    lastStateRef.current = nextState;

    if (suppressPushRef.current) {
      suppressPushRef.current = false;
      return;
    }

    const cur = window.history.state as Partial<NavHistoryState> | null;
    if (!cur?.luminaNav) {
      window.history.replaceState(nextState, '');
      return;
    }
    const sameNavContext =
      cur.section === nextState.section &&
      (cur.activeFolder?.libraryId ?? null) ===
        (nextState.activeFolder?.libraryId ?? null) &&
      (cur.activeFolder?.folderPath ?? null) ===
        (nextState.activeFolder?.folderPath ?? null) &&
      (cur.activeAlbumId ?? null) === nextState.activeAlbumId &&
      (cur.activeSmartAlbumId ?? null) === nextState.activeSmartAlbumId &&
      (cur.activePersonId ?? null) === nextState.activePersonId &&
      (cur.activeTagPath ?? null) === nextState.activeTagPath;

    if (sameNavContext && cur.lightboxOpen === nextState.lightboxOpen) {
      return;
    }
    // Closing Lightbox via UI on the same view replaces the open entry so Back won't re-open a closed Lightbox
    if (sameNavContext && cur.lightboxOpen && !nextState.lightboxOpen) {
      window.history.replaceState(nextState, '');
      return;
    }
    window.history.pushState(nextState, '');
  }, [
    section,
    activeFolder,
    activeAlbumId,
    activeSmartAlbumId,
    activePersonId,
    activeTagPath,
    lightboxOpen,
  ]);

  useEffect(() => {
    const onPopState = (ev: PopStateEvent) => {
      const st = ev.state as Partial<NavHistoryState> | null;
      if (!st?.luminaNav) return;
      const prev = lastStateRef.current;
      const targetSection = st.section ?? prev?.section ?? 'all';
      const targetFolder = st.activeFolder ?? null;
      const targetAlbumId = st.activeAlbumId ?? null;
      const targetSmartAlbumId = st.activeSmartAlbumId ?? null;
      const targetPersonId = st.activePersonId ?? null;
      const targetTagPath = st.activeTagPath ?? null;
      const targetLightboxOpen = Boolean(st.lightboxOpen);

      const willChangeReactState =
        !prev ||
        prev.section !== targetSection ||
        (prev.activeFolder?.libraryId ?? null) !==
          (targetFolder?.libraryId ?? null) ||
        (prev.activeFolder?.folderPath ?? null) !==
          (targetFolder?.folderPath ?? null) ||
        prev.activeAlbumId !== targetAlbumId ||
        prev.activeSmartAlbumId !== targetSmartAlbumId ||
        prev.activePersonId !== targetPersonId ||
        prev.activeTagPath !== targetTagPath ||
        (prev.lightboxOpen && !targetLightboxOpen);

      if (willChangeReactState) {
        suppressPushRef.current = true;
      }
      onRestoreRef.current({
        section: st.section,
        activeFolder: targetFolder,
        activeAlbumId: targetAlbumId,
        activeSmartAlbumId: targetSmartAlbumId,
        activePersonId: targetPersonId,
        activeTagPath: targetTagPath,
        closeLightbox: !targetLightboxOpen,
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
}
