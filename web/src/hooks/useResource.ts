import { useCallback, useEffect, useRef, useState } from 'react';

// Keep a refresh of the same resource in place. A new key or a failed read
// must not keep displaying data from a previous account, filter or album.
export function useResource<T>(key: string | null, read: (signal: AbortSignal) => Promise<T>) {
  const reader = useRef(read);
  reader.current = read;
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  const [state, setState] = useState<{ key: string; data?: T; error?: string; loading: boolean }>();
  useEffect(() => {
    if (key === null) { setState(undefined); return; }
    const request = new AbortController();
    setState(last => ({ key, loading: true, data: last?.key === key ? last.data : undefined }));
    reader.current(request.signal).then(data => {
      if (!request.signal.aborted) setState({ key, data, loading: false });
    }, err => {
      if (!request.signal.aborted) setState({ key, error: err.message || '读取失败', loading: false });
    });
    return () => request.abort();
  }, [key, version]);
  const current = key === state?.key ? state : undefined;
  return { data: current?.data, error: current?.error, loading: current?.loading ?? key !== null, reload };
}

export function useRefreshOnReturn(reload: () => void, interval?: number) {
  const current = useRef(reload);
  current.current = reload;
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') current.current(); };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    const timer = interval ? window.setInterval(refresh, interval) : undefined;
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.clearInterval(timer);
    };
  }, [interval]);
}
