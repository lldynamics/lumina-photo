import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { DirBrowseResponse } from '../lib/types';

export function useAsyncAction(defaultFallback = '操作失败') {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fallbackRef = useRef(defaultFallback);
  fallbackRef.current = defaultFallback;

  const clearError = useCallback(() => setError(null), []);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>, fallback?: string): Promise<T | undefined> => {
      setBusy(true);
      setError(null);
      try {
        return await fn();
      } catch (err) {
        setError((err as Error)?.message || fallback || fallbackRef.current);
        return undefined;
      } finally {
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
    } catch { /* fallback to textarea copy on non-HTTPS LAN origins */ }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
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
  const [path, setPath] = useState('');
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const loadDir = useCallback(async (dirPath?: string, fallback = '无法读取目录') => {
    try {
      const res = await api.browseDirs(dirPath);
      setBrowse(res);
      if (res.currentPath) setPath(res.currentPath);
      return res;
    } catch (err) {
      onErrorRef.current?.((err as Error)?.message || fallback);
      return undefined;
    }
  }, []);

  return { browse, setBrowse, path, setPath, loadDir };
}
