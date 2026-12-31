import { useEffect, useReducer, useRef } from 'react';
import { encodeNavToUrl } from '../lib/navUrl';
import type { ActiveFolderSelection, NavSection } from '../lib/types';

interface NavHistoryState {
  luminaNav: true;
  authScope: string;
  entryId: number;
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagId: number | null;
  activeTagPath: string | null;
  overlayOpen: boolean;
}

interface UseNavHistoryParams {
  authScope: string;
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagId: number | null;
  activeTagPath: string | null;
  overlayOpen: boolean;
  redactFolderUrl?: boolean;
  onEntryChange?: (entryId: number, isPopRestore: boolean) => void;
  onOverlayBack?: () => boolean;
  onRestoreState: (state: {
    entryId?: number;
    section?: NavSection;
    activeFolder: ActiveFolderSelection | null;
    activeAlbumId: number | null;
    activeSmartAlbumId: number | null;
    activePersonId: number | null;
    activeTagId: number | null;
    activeTagPath: string | null;
    closeOverlays: boolean;
  }) => void;
}

export function useNavHistory({
  authScope,
  section,
  activeFolder,
  activeAlbumId,
  activeSmartAlbumId,
  activePersonId,
  activeTagId,
  activeTagPath,
  overlayOpen,
  redactFolderUrl = false,
  onEntryChange,
  onOverlayBack,
  onRestoreState,
}: UseNavHistoryParams): void {
  const suppressPushRef = useRef(false);
  const closingOverlayBackRef = useRef<number | null>(null);
  const [historyRevision, syncHistory] = useReducer((value: number) => value + 1, 0);
  // True only when this session pushed an overlay sentinel directly above the current base nav entry.
  const pushedOverlaySentinelRef = useRef(false);
  const initialEntryId = (() => {
    const st = window.history.state as Partial<NavHistoryState> | null;
    return typeof st?.entryId === 'number' && Number.isFinite(st.entryId) ? st.entryId : 0;
  })();
  const nextEntryIdRef = useRef(Math.max(1, initialEntryId + 1));
  const currentEntryIdRef = useRef(Math.max(1, initialEntryId));
  const lastStateRef = useRef<NavHistoryState | null>(null);
  const onOverlayBackRef = useRef(onOverlayBack);
  onOverlayBackRef.current = onOverlayBack;
  const onRestoreRef = useRef(onRestoreState);
  onRestoreRef.current = onRestoreState;
  const onEntryChangeRef = useRef(onEntryChange);
  onEntryChangeRef.current = onEntryChange;

  useEffect(() => {
    const preserveLaunchQuery = () => {
      try {
        const qs = new URLSearchParams(window.location.search);
        return qs.has('action') || qs.has('handoff') ||
          (qs.get('section') === 'folderAlbum' && qs.has('libraryId'));
      } catch {
        return false;
      }
    };
    const targetUrlFor = (st: Pick<NavHistoryState, 'section' | 'activeFolder' | 'activeAlbumId' | 'activeSmartAlbumId' | 'activePersonId' | 'activeTagId' | 'activeTagPath'>): string | undefined => {
      if (preserveLaunchQuery()) return undefined;
      return encodeNavToUrl(st, { redactFolder: redactFolderUrl, currentPathname: window.location.pathname });
    };
    const reconcileUrl = (state: NavHistoryState) => {
      const url = targetUrlFor(state);
      if (url !== undefined && url !== window.location.pathname + window.location.search) {
        window.history.replaceState(state, '', url);
      }
    };
    // history.back() is asynchronous. Reconcile the latest destination only
    // after the overlay's base entry has actually become current.
    if (closingOverlayBackRef.current !== null) return;
    const cur = window.history.state as Partial<NavHistoryState> | null;
    const sameNavContext = Boolean(
      cur?.luminaNav &&
        cur.section === section &&
        (cur.activeFolder?.libraryId ?? null) === (activeFolder?.libraryId ?? null) &&
        (cur.activeFolder?.folderPath ?? null) === (activeFolder?.folderPath ?? null) &&
        (cur.activeAlbumId ?? null) === activeAlbumId &&
        (cur.activeSmartAlbumId ?? null) === activeSmartAlbumId &&
        (cur.activePersonId ?? null) === activePersonId &&
        (cur.activeTagId ?? null) === activeTagId &&
        (cur.activeTagPath ?? null) === activeTagPath,
    );

    if (suppressPushRef.current) {
      suppressPushRef.current = false;
      const activeId =
        typeof cur?.entryId === 'number' ? cur.entryId : currentEntryIdRef.current;
      currentEntryIdRef.current = activeId;
      lastStateRef.current = {
        luminaNav: true,
        authScope,
        entryId: activeId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagId,
        activeTagPath,
        overlayOpen,
      };
      reconcileUrl(lastStateRef.current);
      return;
    }

    if (!cur?.luminaNav || cur.authScope !== authScope) {
      const entryId = nextEntryIdRef.current++;
      currentEntryIdRef.current = entryId;
      const baseState: NavHistoryState = {
        luminaNav: true,
        authScope,
        entryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagId,
        activeTagPath,
        overlayOpen: false,
      };
      const baseUrl = targetUrlFor(baseState);
      window.history.replaceState(baseState, '', baseUrl);
      if (overlayOpen) {
        const overlayState: NavHistoryState = { ...baseState, overlayOpen: true };
        window.history.pushState(overlayState, '', baseUrl);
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
    if (sameNavContext && !lastStateRef.current) onEntryChangeRef.current?.(baseEntryId, false);

    if (sameNavContext && curOverlayOpen === overlayOpen) {
      currentEntryIdRef.current = baseEntryId;
      lastStateRef.current = {
        luminaNav: true,
        authScope,
        entryId: baseEntryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagId,
        activeTagPath,
        overlayOpen,
      };
      reconcileUrl(lastStateRef.current);
      return;
    }

    // Closing overlay via UI pops the sentinel history entry ONLY when this session pushed one.
    if (sameNavContext && curOverlayOpen && !overlayOpen) {
      const nextState: NavHistoryState = {
        luminaNav: true,
        authScope,
        entryId: baseEntryId,
        section,
        activeFolder,
        activeAlbumId,
        activeSmartAlbumId,
        activePersonId,
        activeTagId,
        activeTagPath,
        overlayOpen,
      };
      currentEntryIdRef.current = baseEntryId;
      lastStateRef.current = nextState;
      const canPopSentinel = pushedOverlaySentinelRef.current;
      pushedOverlaySentinelRef.current = false;
      if (canPopSentinel && window.history.length > 1) {
        closingOverlayBackRef.current = baseEntryId;
        window.history.back();
      } else {
        window.history.replaceState(nextState, '', targetUrlFor(nextState));
      }
      return;
    }

    const entryId = sameNavContext ? baseEntryId : nextEntryIdRef.current++;
    currentEntryIdRef.current = entryId;
    const nextState: NavHistoryState = {
      luminaNav: true,
      authScope,
      entryId,
      section,
      activeFolder,
      activeAlbumId,
      activeSmartAlbumId,
      activePersonId,
      activeTagId,
      activeTagPath,
      overlayOpen,
    };

    // Navigating to a new destination while closing an overlay (e.g., picking a section from mobile drawer)
    // replaces the overlay sentinel in place instead of leaving a stale duplicate Back entry behind.
    if (!sameNavContext && curOverlayOpen && !overlayOpen) {
      pushedOverlaySentinelRef.current = false;
      lastStateRef.current = nextState;
      window.history.replaceState(nextState, '', targetUrlFor(nextState));
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    // Navigating to a new destination AND opening an overlay simultaneously (e.g., PWA shortcut "triage"):
    // push the base destination entry first, then push the overlay sentinel above it so closing/Back lands on the destination.
    if (!sameNavContext && overlayOpen) {
      const baseState: NavHistoryState = { ...nextState, overlayOpen: false };
      const destUrl = targetUrlFor(baseState);
      if (curOverlayOpen) {
        window.history.replaceState(baseState, '', destUrl);
      } else {
        window.history.pushState(baseState, '', destUrl);
      }
      window.history.pushState(nextState, '', destUrl);
      pushedOverlaySentinelRef.current = true;
      lastStateRef.current = nextState;
      onEntryChangeRef.current?.(entryId, false);
      return;
    }

    lastStateRef.current = nextState;
    window.history.pushState(nextState, '', targetUrlFor(nextState));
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
    activeTagId,
    activeTagPath,
    overlayOpen,
    authScope,
    redactFolderUrl,
    historyRevision,
  ]);

  useEffect(() => {
    const onPopState = (ev: PopStateEvent) => {
      pushedOverlaySentinelRef.current = false;
      const closingEntry = closingOverlayBackRef.current;
      closingOverlayBackRef.current = null;
      const st = ev.state as Partial<NavHistoryState> | null;
      if (!st?.luminaNav) return;
      if (st.authScope !== authScope) {
        const current = lastStateRef.current;
        window.history.replaceState(current, '', current
          ? encodeNavToUrl(current, { redactFolder: true }) : '/');
        return;
      }
      if (closingEntry !== null && st.entryId === closingEntry && !st.overlayOpen) {
        lastStateRef.current = st as NavHistoryState;
        currentEntryIdRef.current = closingEntry;
        syncHistory();
        return;
      }
      const prev = lastStateRef.current;
      // A nested review or pending triage gets first refusal on the back gesture.
      // Restore the consumed sentinel until the user explicitly exits.
      if (prev?.overlayOpen && !st.overlayOpen && st.entryId === prev.entryId && onOverlayBackRef.current?.()) {
        window.history.pushState(prev, '');
        pushedOverlaySentinelRef.current = true;
        return;
      }
      const targetSection = st.section ?? prev?.section ?? 'all';
      const targetFolder = st.activeFolder ?? null;
      const targetAlbumId = st.activeAlbumId ?? null;
      const targetSmartAlbumId = st.activeSmartAlbumId ?? null;
      const targetPersonId = st.activePersonId ?? null;
      const targetTagId = st.activeTagId ?? null;
      const targetTagPath = st.activeTagPath ?? null;
      const targetOverlayOpen = Boolean(st.overlayOpen);

      // Forward onto a stale overlayOpen entry when overlays are closed cannot re-open a closed overlay
      if (targetOverlayOpen && !prev?.overlayOpen) {
        const cleaned: NavHistoryState = {
          luminaNav: true,
          authScope,
          entryId: typeof st.entryId === 'number' ? st.entryId : currentEntryIdRef.current,
          section: targetSection,
          activeFolder: targetFolder,
          activeAlbumId: targetAlbumId,
          activeSmartAlbumId: targetSmartAlbumId,
          activePersonId: targetPersonId,
          activeTagId: targetTagId,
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
        (prev.activeTagId ?? null) !== targetTagId ||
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
        activeTagId: targetTagId,
        activeTagPath: targetTagPath,
        closeOverlays: !targetOverlayOpen,
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [authScope]);
}
