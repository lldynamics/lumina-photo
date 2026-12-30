import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import type { MediaDetail } from '../../lib/types';

export function useLightboxDetail(currentId: number, canRead: boolean) {
  const [loadedDetail, setLoadedDetail] = useState<MediaDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);
  const activeDetailId = useRef(currentId);
  activeDetailId.current = currentId;
  const detailRequest = useRef<AbortController | null>(null);
  const detail = loadedDetail?.id === currentId ? loadedDetail : null;
  const setDetail = useCallback((value: MediaDetail | null) => {
    if (value && value.id !== activeDetailId.current) return;
    // A completed mutation supersedes any initial read still in flight.
    detailRequest.current?.abort();
    setDetailFailed(false);
    setLoadedDetail(value);
  }, []);
  useEffect(() => {
    setDetailFailed(false);
    if (!canRead) return setDetail(null);
    const controller = new AbortController();
    detailRequest.current = controller;
    api
      .getMediaDetail(currentId, controller.signal)
      .then(
        (d) => !controller.signal.aborted && d.id === activeDetailId.current && setLoadedDetail(d),
      )
      .catch(() => !controller.signal.aborted && setDetailFailed(true));
    return () => controller.abort();
  }, [currentId, canRead, detailRetry, setDetail]);

  return {
    detail,
    detailFailed,
    activeDetailId,
    setDetail,
    retryDetail: () => setDetailRetry((n) => n + 1),
  };
}
