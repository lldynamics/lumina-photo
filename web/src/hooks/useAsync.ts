import { debugFallback } from '../lib/debug';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { DirBrowseResponse } from '../lib/types';

export function useAsyncAction(defaultFallback = '操作失败') {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // State reaches the DOM on the next render. Reject a duplicate submit in this event too.
  const inFlight = useRef(false);
  const fallbackRef = useRef(defaultFallback);
  fallbackRef.current = defaultFallback;

  const clearError = useCallback(() => setError(null), []);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>, fallback?: string): Promise<T | undefined> => {
      if (inFlight.current) return undefined;
      inFlight.current = true;
      setBusy(true);
      setError(null);
      try {
        return await fn();
      } catch (err) {
        setError((err as Error)?.message || fallback || fallbackRef.current);
        return undefined;
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [],
  );

  return { busy, error, setError, clearError, run };
}

export function useCopyText(timeoutMs = 1800) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copy = useCallback(async (text: string, key = text): Promise<boolean> => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch { /* fallback to textarea copy on non-HTTPS LAN origins */ debugFallback('useAsync.copyToClipboard'); }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand('copy'); }
        finally { ta.remove(); }
      } catch { ok = false; }
    }
    if (ok) {
      setCopiedKey(key);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopiedKey(null), timeoutMs);
    }
    return ok;
  }, [timeoutMs]);

  return { copiedKey, copy };
}

export function useHostDirBrowser(onError?: (msg: string) => void) {
  const [browse, setBrowse] = useState<DirBrowseResponse | null>(null);
  const [path, setPathState] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const request = useRef<AbortController | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => () => request.current?.abort(), []);

  const setPath = useCallback((value: string) => {
    // An older directory listing must never overwrite a path typed by the user.
    request.current?.abort();
    setBrowsing(false);
    setPathState(value);
  }, []);

  const loadDir = useCallback(async (dirPath?: string, fallback = '无法读取目录') => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBrowsing(true);
    try {
      const res = await api.browseDirs(dirPath, controller.signal);
      if (controller.signal.aborted) return;
      setBrowse(res);
      if (res.currentPath) setPathState(res.currentPath);
      return res;
    } catch (err) {
      if (!controller.signal.aborted) {
        if (dirPath) setPathState('');
        onErrorRef.current?.((err as Error)?.message || fallback);
      }
      return undefined;
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBrowsing(false);
      }
    }
  }, []);

  return { browse, setBrowse, path, setPath, loadDir, browsing };
}
