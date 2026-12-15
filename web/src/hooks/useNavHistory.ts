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
  overlayOpen: boolean;
}

interface UseNavHistoryParams {
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagPath: string | null;
  overlayOpen: boolean;
  onEntryChange?: (entryId: number, isPopRestore: boolean) => void;
  onRestoreState: (state: {
    entryId?: number;
    section?: NavSection;
    activeFolder: ActiveFolderSelection | null;
    activeAlbumId: number | null;
    activeSmartAlbumId: number | null;
    activePersonId: number | null;
    activeTagPath: string | null;
    closeOverlays: boolean;
  }) => void;
}

export function useNavHistory({
  section,
  activeFolder,
  activeAlbumId,
  activeSmartAlbumId,
  activePersonId,
  activeTagPath,
  overlayOpen,
  onEntryChange,
  onRestoreState,
}: UseNavHistoryParams): void {
  const suppressPushRef = useRef(false);
  const closingOverlayBackRef = useRef(false);
  // True only when this session pushed an overlay sentinel directly above the current base nav entry.
  const pushedOverlaySentinelRef = useRef(false);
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
        overlayOpen,
      };
      return;
    }

    if (!cur?.luminaNav) {
      const entryId = nextEntryIdRef.current++;
      currentEntryIdRef.current = entryId;
      const baseState: NavHistoryState = {
        luminaNav: true,
        entryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        overlayOpen: false,
      };
      window.history.replaceState(baseState, '');
      if (overlayOpen) {
        const overlayState: NavHistoryState = { ...baseState, overlayOpen: true };
        window.history.pushState(overlayState, '');
        pushedOverlaySentinelRef.current = true;
        lastStateRef.current = overlayState;
      } else {
        pushedOverlaySentinelRef.current = false;
        lastStateRef.current = baseState;
      }
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    const baseEntryId =
      typeof cur.entryId === 'number' ? cur.entryId : currentEntryIdRef.current;
    const curOverlayOpen = Boolean(cur.overlayOpen);

    if (sameNavContext && curOverlayOpen === overlayOpen) {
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
        overlayOpen,
      };
      return;
    }

    // Closing overlay via UI pops the sentinel history entry ONLY when this session pushed one.
    if (sameNavContext && curOverlayOpen && !overlayOpen) {
      const nextState: NavHistoryState = {
        luminaNav: true,
        entryId: baseEntryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagPath,
        overlayOpen,
      };
      currentEntryIdRef.current = baseEntryId;
      lastStateRef.current = nextState;
      const canPopSentinel = pushedOverlaySentinelRef.current;
      pushedOverlaySentinelRef.current = false;
      if (canPopSentinel && window.history.length > 1) {
        closingOverlayBackRef.current = true;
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
      overlayOpen,
    };

    // Navigating to a new destination while closing an overlay (e.g., picking a section from mobile drawer)
    // replaces the overlay sentinel in place instead of leaving a stale duplicate Back entry behind.
    if (!sameNavContext && curOverlayOpen && !overlayOpen) {
      pushedOverlaySentinelRef.current = false;
      lastStateRef.current = nextState;
      window.history.replaceState(nextState, '');
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    // Navigating to a new destination AND opening an overlay simultaneously (e.g., PWA shortcut "triage"):
    // push the base destination entry first, then push the overlay sentinel above it so closing/Back lands on the destination.
    if (!sameNavContext && overlayOpen) {
      const baseState: NavHistoryState = { ...nextState, overlayOpen: false };
      if (curOverlayOpen) {
        window.history.replaceState(baseState, '');
      } else {
        window.history.pushState(baseState, '');
      }
      window.history.pushState(nextState, '');
      pushedOverlaySentinelRef.current = true;
      lastStateRef.current = nextState;
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    lastStateRef.current = nextState;
    window.history.pushState(nextState, '');
    pushedOverlaySentinelRef.current = sameNavContext && overlayOpen;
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
    overlayOpen,
  ]);

  useEffect(() => {
    const onPopState = (ev: PopStateEvent) => {
      pushedOverlaySentinelRef.current = false;
      if (closingOverlayBackRef.current) {
        closingOverlayBackRef.current = false;
        const stAfterBack = ev.state as Partial<NavHistoryState> | null;
        if (stAfterBack?.luminaNav) {
          lastStateRef.current = {
            ...(stAfterBack as NavHistoryState),
            overlayOpen: false,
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
      const targetOverlayOpen = Boolean(st.overlayOpen);

      // Forward onto a stale overlayOpen entry when overlays are closed cannot re-open a closed overlay
      if (targetOverlayOpen && !prev?.overlayOpen) {
        const cleaned: NavHistoryState = {
          luminaNav: true,
          entryId: typeof st.entryId === 'number' ? st.entryId : currentEntryIdRef.current,
          section: targetSection,
          activeFolder: targetFolder,
          activeAlbumId: targetAlbumId,
          activeSmartAlbumId: targetSmartAlbumId,
          activePersonId: targetPersonId,
          activeTagPath: targetTagPath,
          overlayOpen: false,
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
        (prev.overlayOpen && !targetOverlayOpen);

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
        closeOverlays: !targetOverlayOpen,
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
}
