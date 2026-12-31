import { debugFallback } from '../../lib/debug';
import { useCallback, useImperativeHandle, useMemo, useRef, useState, type RefObject } from 'react';
import { useHlsVideo } from '../../hooks/useHlsVideo';
import {
  formatDuration,
  mediaHlsUrl,
  mediaThumbLgUrl,
  mediaVideoUrl,
  supportsMseHls,
  supportsNativeHls,
  type VideoQualityTier,
} from '../../lib/format';
import type { MediaDetail, MediaItem } from '../../lib/types';
import type { LightboxCapabilities } from './capabilities';

export type VideoTransport = { handleKey(event: KeyboardEvent): void };

interface VideoProps {
  currentItem: MediaItem;
  detail: MediaDetail | null;
  effectiveMtime?: number;
  shareToken?: string;
  caps: LightboxCapabilities;
  originalHref: string;
  transport: RefObject<VideoTransport | null>;
  defaultVideoQuality: VideoQualityTier;
  onVideoQualityChange?: (quality: VideoQualityTier) => void;
  audio: RefObject<{ muted: boolean; rate: number }>;
  slideshowPlaying: boolean;
  advanceSlideshow(): void;
  showControls(): void;
}

// Playback time, seeks and fallback attempts are local to a single movie.
// Only playback speed and mute preference carry across items in this session.
export function LightboxVideo({
  currentItem,
  detail,
  effectiveMtime,
  shareToken,
  caps,
  originalHref,
  transport,
  audio,
  defaultVideoQuality,
  onVideoQualityChange,
  slideshowPlaying,
  advanceSlideshow,
  showControls,
}: VideoProps) {
  const [transcodeVideo, setTranscodeVideo] = useState(defaultVideoQuality !== 'original');
  const [videoQuality, setVideoQuality] = useState<VideoQualityTier>(defaultVideoQuality);
  const [transcodeStartSec, setTranscodeStartSec] = useState(0);
  const [playheadOffsetSec, setPlayheadOffsetSec] = useState(0);
  const [transcodeDraftSec, setTranscodeDraftSec] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(() => audio.current.muted);
  const [rate, setRate] = useState(() => audio.current.rate);
  const isTranscodingActive = transcodeVideo || videoQuality !== 'original';
  const togglePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPaused(true));
    else video.pause();
  }, []);
  const seekDraft = useRef<number | null>(null);
  const commitSeek = useCallback(() => {
    if (seekDraft.current === null) return;
    if (seekDraft.current === transcodeStartSec && videoRef.current) {
      // A transcoded stream is not natively seekable. Reload this segment.
      videoRef.current.load();
    }
    setTranscodeStartSec(seekDraft.current);
    setPlayheadOffsetSec(0);
    seekDraft.current = null;
    setTranscodeDraftSec(null);
  }, [transcodeStartSec]);
  const [videoError, setVideoError] = useState(false);
  const [videoRetryKey, setVideoRetryKey] = useState(0);
  const [hlsFallback, setHlsFallback] = useState(false);
  const nativeHlsSupported = useMemo(() => supportsNativeHls(), []);
  const mseHlsSupported = useMemo(
    () => !nativeHlsSupported && supportsMseHls(),
    [nativeHlsSupported],
  );
  const durationMs = detail?.durationMs ?? currentItem.durationMs ?? 0;
  const useHlsPlayback =
    isTranscodingActive &&
    (nativeHlsSupported || mseHlsSupported) &&
    !hlsFallback &&
    durationMs > 0;
  const hlsPlaylistUrl =
    useHlsPlayback && currentItem?.mediaType === 'video'
      ? mediaHlsUrl(currentItem.id, videoQuality, shareToken)
      : null;
  useHlsVideo({
    videoRef,
    url: hlsPlaylistUrl,
    enabled: Boolean(hlsPlaylistUrl && mseHlsSupported && !videoError),
    attachKey: `${currentItem?.id ?? 0}-${videoQuality}-${videoRetryKey}`,
    onFatalError: () => setHlsFallback(true),
  });
  const resetVideoState = (
    nextTranscode: boolean,
    nextQuality: VideoQualityTier = nextTranscode ? videoQuality : 'original',
    persistPref = false,
  ) => {
    setVideoError(false);
    setHlsFallback(false);
    setTranscodeStartSec(0);
    setPlayheadOffsetSec(0);
    seekDraft.current = null;
    setTranscodeDraftSec(null);
    setTranscodeVideo(nextTranscode || nextQuality !== 'original');
    setVideoQuality(nextQuality);
    if (persistPref) {
      onVideoQualityChange?.(nextQuality);
    }
  };

  useImperativeHandle(transport, () => ({
    handleKey(e) {
      const target = e.target as HTMLElement | null;
      const key = e.key.toLowerCase();
      if (!videoRef.current) return;
      if (key === ' ' && target?.closest?.('button:focus-visible, a:focus-visible')) return;
      e.preventDefault();
      const video = videoRef.current;
      // After a keyboard transport command, Space belongs to the player.
      if (target !== video) video.focus({ preventScroll: true });
      if (key === 'j' || key === 'l') {
        const duration = durationMs / 1000 || video.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;
        const progressive = isTranscodingActive && !useHlsPlayback;
        const offset = progressive ? transcodeStartSec : 0;
        const position = Math.max(
          0,
          Math.min(duration - 1, offset + video.currentTime + (key === 'j' ? -10 : 10)),
        );
        if (progressive) {
          seekDraft.current = Math.floor(position);
          commitSeek();
        } else video.currentTime = position;
      } else if (!e.repeat) {
        if (key === 'm') video.muted = !video.muted;
        else togglePlayback();
      }
    },
  }));

  return (
    <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 bg-black">
      {videoError ? (
        <div className="max-w-sm rounded-2xl bg-zinc-900/90 border border-white/10 px-6 py-5 text-center space-y-3">
          <div className="text-sm font-medium text-white">视频加载或转码播放失败</div>
          <p className="text-xs text-zinc-400">
            原视频文件可能已离线、格式不受当前浏览器支持，或服务器并发转码已达上限。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                resetVideoState(transcodeVideo);
                setVideoRetryKey((k) => k + 1);
              }}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs text-white font-medium"
            >
              重试播放
            </button>
            {caps.canDownload && (
              <a
                href={originalHref}
                className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200"
              >
                下载原视频
              </a>
            )}
          </div>
        </div>
      ) : (
        <video
          key={`${currentItem.id}-${isTranscodingActive}-${useHlsPlayback}-${videoQuality}-${useHlsPlayback ? 0 : transcodeStartSec}-${videoRetryKey}`}
          src={
            useHlsPlayback
              ? nativeHlsSupported
                ? mediaHlsUrl(currentItem.id, videoQuality, shareToken)
                : undefined
              : mediaVideoUrl(
                  currentItem.id,
                  isTranscodingActive,
                  shareToken,
                  isTranscodingActive ? transcodeStartSec : undefined,
                  videoQuality,
                )
          }
          poster={mediaThumbLgUrl(currentItem.id, shareToken, effectiveMtime)}
          ref={videoRef}
          tabIndex={0}
          autoFocus
          aria-label="视频播放器"
          controls={!isTranscodingActive || useHlsPlayback}
          autoPlay={!paused}
          playsInline
          muted={muted}
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
          onVolumeChange={(e) => {
            audio.current.muted = e.currentTarget.muted;
            setMuted(audio.current.muted);
          }}
          onRateChange={(e) => {
            audio.current.rate = e.currentTarget.playbackRate;
            setRate(audio.current.rate);
          }}
          onLoadedMetadata={(e) => {
            e.currentTarget.playbackRate = rate;
          }}
          onCanPlay={(e) => {
            const video = e.currentTarget;
            if (!paused && video.paused) void video.play().catch(() => setPaused(true));
          }}
          onClick={isTranscodingActive && !useHlsPlayback ? togglePlayback : undefined}
          controlsList={!caps.canDownload ? 'nodownload' : undefined}
          onTimeUpdate={(e) =>
            isTranscodingActive &&
            !useHlsPlayback &&
            setPlayheadOffsetSec(e.currentTarget.currentTime || 0)
          }
          onEnded={() => slideshowPlaying && advanceSlideshow()}
          onError={() => {
            if (!isTranscodingActive) resetVideoState(true, 'original');
            else if (useHlsPlayback) setHlsFallback(true);
            else {
              setVideoError(true);
              showControls();
            }
          }}
          className="min-h-0 max-w-full max-h-full rounded-lg shadow-2xl"
        />
      )}

      {isTranscodingActive &&
        !useHlsPlayback &&
        !videoError &&
        durationMs > 1000 &&
        (() => {
          const maxSeekSec = Math.max(0, Math.floor((durationMs - 1000) / 1000));
          const currentDisplaySec =
            transcodeDraftSec ??
            Math.min(maxSeekSec, Math.floor(transcodeStartSec + playheadOffsetSec));
          return (
            <div className="w-full max-w-md flex items-center gap-2.5 px-3 py-1.5 rounded-full bg-white/10 text-[11px] text-zinc-200">
              <span className="tabular-nums shrink-0">
                {formatDuration(currentDisplaySec * 1000)}
              </span>
              <input
                type="range"
                min={0}
                max={maxSeekSec}
                step={1}
                value={currentDisplaySec}
                onPointerDown={(e) => e.currentTarget.setPointerCapture?.(e.pointerId)}
                onChange={(e) => {
                  seekDraft.current = e.currentTarget.valueAsNumber;
                  setTranscodeDraftSec(seekDraft.current);
                  if (e.nativeEvent.type === 'change') commitSeek();
                }}
                onPointerUp={commitSeek}
                onPointerCancel={commitSeek}
                onLostPointerCapture={commitSeek}
                onBlur={commitSeek}
                onKeyUp={commitSeek}
                aria-label="转码流定位进度"
                className="flex-1 min-w-0 accent-blue-500 cursor-pointer"
              />
              <span className="tabular-nums shrink-0 text-zinc-400">
                {formatDuration(durationMs)}
              </span>
            </div>
          );
        })()}

      {!videoError && (
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
          {isTranscodingActive && !useHlsPlayback && (
            <>
              <button
                type="button"
                className="px-3 min-h-10 rounded-full bg-white/10"
                onClick={togglePlayback}
              >
                {paused ? '播放' : '暂停'}
              </button>
              <button
                type="button"
                className="px-3 min-h-10 rounded-full bg-white/10"
                onClick={() => {
                  audio.current.muted = !muted;
                  setMuted(!muted);
                }}
              >
                {muted ? '取消静音' : '静音'}
              </button>
              <button
                type="button"
                className="px-3 min-h-10 rounded-full bg-white/10"
                onClick={() => {
                  const stage = videoRef.current?.parentElement;
                  if (document.fullscreenElement) void document.exitFullscreen();
                  else
                    void stage
                      ?.requestFullscreen?.()
                      .catch(() => debugFallback('LightboxVideo.enterFullscreen'));
                }}
              >
                全屏
              </button>
            </>
          )}
          <select
            aria-label="播放倍速"
            className="rounded-xl bg-zinc-800 p-2"
            value={rate}
            onChange={(e) => {
              if (videoRef.current) videoRef.current.playbackRate = Number(e.target.value);
            }}
          >
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((speed) => (
              <option key={speed} value={speed}>
                {speed}×
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
        {(
          [
            {
              id: 'native',
              label: '原画直播',
              active: !isTranscodingActive,
              onClick: () => resetVideoState(false, 'original', true),
            },
            {
              id: 'compat',
              label: '兼容原画',
              active: isTranscodingActive && videoQuality === 'original',
              onClick: () => resetVideoState(true, 'original', true),
            },
            {
              id: '1080',
              label: '1080p',
              active: videoQuality === '1080',
              onClick: () => resetVideoState(true, '1080', true),
            },
            {
              id: '720',
              label: '720p 省流',
              active: videoQuality === '720',
              onClick: () => resetVideoState(true, '720', true),
            },
          ] as const
        ).map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={opt.onClick}
            className={`px-3 py-1 rounded-full transition-colors ${
              opt.active
                ? 'bg-blue-600 text-white font-medium'
                : 'bg-white/10 hover:bg-white/20 text-zinc-300'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}
