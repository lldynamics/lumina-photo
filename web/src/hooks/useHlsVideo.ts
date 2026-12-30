import { useEffect, useRef } from 'react';
import { supportsNativeHls } from '../lib/format';

export interface UseHlsVideoOptions {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  url: string | null;
  enabled: boolean;
  attachKey?: string | number;
  onFatalError?: () => void;
}

/**
 * Attaches an HLS stream (.m3u8) to a <video> element across all browsers:
 * - Safari / iOS WebKit uses native HLS directly.
 * - Chrome / Edge / Firefox dynamically lazy-loads `hls.js` via MediaSource Extensions
 *   with `withCredentials = true` so authenticated Lumina sessions and per-segment
 *   `lumina_sig` signatures work without bloating the initial bundle.
 */
export function useHlsVideo({ videoRef, url, enabled, attachKey, onFatalError }: UseHlsVideoOptions): void {
  const onFatalRef = useRef(onFatalError);
  onFatalRef.current = onFatalError;

  useEffect(() => {
    if (!enabled || !url) return;
    const video = videoRef.current;
    if (!video) return;

    // Native HLS (Safari / iOS WebKit): <video src={url}> handles playback directly.
    if (supportsNativeHls(video)) return;

    let cancelled = false;
    let instance: { destroy: () => void } | null = null;
    let mediaRecoveryAttempts = 0;

    void import('hls.js')
      .then((mod) => {
        if (cancelled) return;
        const Hls = mod.default;
        if (!Hls || typeof Hls.isSupported !== 'function' || !Hls.isSupported()) {
          onFatalRef.current?.();
          return;
        }
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          xhrSetup(xhr) {
            xhr.withCredentials = true;
          },
        });
        instance = hls;
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled || !data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveryAttempts < 1) {
            mediaRecoveryAttempts++;
            hls.recoverMediaError();
            return;
          }
          hls.destroy();
          instance = null;
          onFatalRef.current?.();
        });
        hls.loadSource(url);
        hls.attachMedia(video);
      })
      .catch(() => {
        if (!cancelled) onFatalRef.current?.();
      });

    return () => {
      cancelled = true;
      if (instance) {
        instance.destroy();
        instance = null;
      }
    };
  }, [videoRef, url, enabled, attachKey]);
}
