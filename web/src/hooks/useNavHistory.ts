import { useEffect, useRef } from 'react';
import type { ActiveFolderSelection, NavSection } from '../lib/types';

interface NavHistoryState {
  luminaNav: true;
  entryId: number;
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
  onEntryChange?: (entryId: number, isPopRestore: boolean) => void;
  onRestoreState: (state: {
    entryId?: number;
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
  onEntryChange,
  onRestoreState,
}: UseNavHistoryParams): void {
  const suppressPushRef = useRef(false);
  const closingLightboxBackRef = useRef(false);
  const initialEntryId = (() => {
    const st = window.history.state as Partial<NavHistoryState> | null;
    return typeof st?.entryId === 'number' && Number.isFinite(st.entryId) ? st.entryId : 0;
  })();
  const nextEntryIdRef = useRef(Math.max(1, initialEntryId + 1));
  const currentEntryIdRef = useRef(Math.max(1, initialEntryId));
  const lastStateRef = useRef<NavHistoryState | null>(null);
  const onRestoreRef = useRef(onRestoreState);
  onRestoreRef.current = onRestoreState;
  const onEntryChangeRef = useRef(onEntryChange);
  onEntryChangeRef.current = onEntryChange;

  useEffect(() => {
    const cur = window.history.state as Partial<NavHistoryState> | null;
    const sameNavContext = Boolean(
      cur?.luminaNav &&
        cur.section === section &&
        (cur.activeFolder?.libraryId ?? null) === (activeFolder?.libraryId ?? null) &&
        (cur.activeFolder?.folderPath ?? null) === (activeFolder?.folderPath ?? null) &&
        (cur.activeAlbumId ?? null) === activeAlbumId &&
        (cur.activeSmartAlbumId ?? null) === activeSmartAlbumId &&
        (cur.activePersonId ?? null) === activePersonId &&
        (cur.activeTagPath ?? null) === activeTagPath,
    );

    if (suppressPushRef.current) {
      suppressPushRef.current = false;
      const activeId =
        typeof cur?.entryId === 'number' ? cur.entryId : currentEntryIdRef.current;
      currentEntryIdRef.current = activeId;
      lastStateRef.current = {
        luminaNav: true,
        entryId: activeId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        lightboxOpen,
      };
      return;
    }

    if (!cur?.luminaNav) {
      const entryId = nextEntryIdRef.current++;
      currentEntryIdRef.current = entryId;
      const nextState: NavHistoryState = {
        luminaNav: true,
        entryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        lightboxOpen,
      };
      lastStateRef.current = nextState;
      window.history.replaceState(nextState, '');
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    const baseEntryId =
      typeof cur.entryId === 'number' ? cur.entryId : currentEntryIdRef.current;

    if (sameNavContext && cur.lightboxOpen === lightboxOpen) {
      currentEntryIdRef.current = baseEntryId;
      lastStateRef.current = {
        luminaNav: true,
        entryId: baseEntryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        lightboxOpen,
      };
      return;
    }

    // Closing Lightbox via UI pops the Lightbox history entry so no duplicate Back step accumulates
    if (sameNavContext && cur.lightboxOpen && !lightboxOpen) {
      const nextState: NavHistoryState = {
        luminaNav: true,
        entryId: baseEntryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        lightboxOpen,
      };
      currentEntryIdRef.current = baseEntryId;
      lastStateRef.current = nextState;
      if (window.history.length > 1) {
        closingLightboxBackRef.current = true;
        window.history.back();
      } else {
        window.history.replaceState(nextState, '');
      }
      return;
    }

    const entryId = sameNavContext ? baseEntryId : nextEntryIdRef.current++;
    currentEntryIdRef.current = entryId;
    const nextState: NavHistoryState = {
      luminaNav: true,
      entryId,
      section,
      activeFolder,
      activeAlbumId,
      activeSmartAlbumId,
      activePersonId,
      activeTagPath,
      lightboxOpen,
    };
    lastStateRef.current = nextState;
    window.history.pushState(nextState, '');
    if (!sameNavContext) {
      onEntryChangeRef.current?.(entryId, false);
    }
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
      if (closingLightboxBackRef.current) {
        closingLightboxBackRef.current = false;
        const stAfterBack = ev.state as Partial<NavHistoryState> | null;
        if (stAfterBack?.luminaNav) {
          lastStateRef.current = {
            ...(stAfterBack as NavHistoryState),
            lightboxOpen: false,
          };
          if (typeof stAfterBack.entryId === 'number') {
            currentEntryIdRef.current = stAfterBack.entryId;
          }
        }
        return;
      }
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

      // Forward onto a stale lightboxOpen entry when Lightbox is closed cannot re-open a closed Lightbox
      if (targetLightboxOpen && !prev?.lightboxOpen) {
        const cleaned: NavHistoryState = {
          luminaNav: true,
          entryId: typeof st.entryId === 'number' ? st.entryId : currentEntryIdRef.current,
          section: targetSection,
          activeFolder: targetFolder,
          activeAlbumId: targetAlbumId,
          activeSmartAlbumId: targetSmartAlbumId,
          activePersonId: targetPersonId,
          activeTagPath: targetTagPath,
          lightboxOpen: false,
        };
        window.history.replaceState(cleaned, '');
        lastStateRef.current = cleaned;
      }

      const willChangeReactState =
        !prev ||
        prev.section !== targetSection ||
        (prev.activeFolder?.libraryId ?? null) !==
          (targetFolder?.libraryId ?? null) ||
        (prev.activeFolder?.folderPath ?? null) !==
          (targetFolder?.folderPath ?? null) ||
        (prev.activeAlbumId ?? null) !== targetAlbumId ||
        (prev.activeSmartAlbumId ?? null) !== targetSmartAlbumId ||
        (prev.activePersonId ?? null) !== targetPersonId ||
        (prev.activeTagPath ?? null) !== targetTagPath ||
        (prev.lightboxOpen && !targetLightboxOpen);

      if (willChangeReactState) {
        suppressPushRef.current = true;
      }
      if (typeof st.entryId === 'number') {
        currentEntryIdRef.current = st.entryId;
        onEntryChangeRef.current?.(st.entryId, true);
      }
      onRestoreRef.current({
        entryId: st.entryId,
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
