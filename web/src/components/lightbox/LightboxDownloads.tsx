import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  ChevronDown,
  Download,
  Film,
  FolderArchive,
  Image as ImageIcon,
  Share2,
} from 'lucide-react';
import { mediaLiveBundleUrl, mediaLiveVideoUrl, mediaOriginalUrl } from '../../lib/format';
import { boundedShareBlob, SHARE_FILE_LIMIT } from '../../lib/shareFile';
import { supportsWebFileShare } from '../../lib/mobileOrganize';
import type { MediaItem } from '../../lib/types';
import type { LightboxCapabilities } from './capabilities';

interface DownloadProps {
  caps: LightboxCapabilities;
  currentItem: MediaItem;
  effectiveMtime?: number;
  originalHref: string;
  shareToken?: string;
  liveDownloadOpen: boolean;
  setLiveDownloadOpen: Dispatch<SetStateAction<boolean>>;
  onNotify?: (message: string) => void;
}

const ICON_BTN =
  'p-2 rounded-full bg-white/10 backdrop-blur-md border border-white/12 hover:bg-white/20 transition-colors';

export function LightboxDownloads({
  caps,
  currentItem,
  effectiveMtime,
  originalHref,
  shareToken,
  liveDownloadOpen,
  setLiveDownloadOpen,
  onNotify,
}: DownloadProps) {
  const [nativeSharing, setNativeSharing] = useState(false);
  const liveDownloadRef = useRef<HTMLDivElement | null>(null);
  const canWebShare = useMemo(() => supportsWebFileShare(), []);
  useEffect(() => {
    if (!liveDownloadOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (liveDownloadRef.current && !liveDownloadRef.current.contains(ev.target as Node))
        setLiveDownloadOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [liveDownloadOpen, setLiveDownloadOpen]);

  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [currentItem.id, effectiveMtime, shareToken]);
  if (!caps.canDownload) return null;
  const handleNativeShare = async () => {
    if (pending.current || !canWebShare) return;
    const request = new AbortController();
    pending.current = request;
    setNativeSharing(true);
    try {
      if (currentItem.fileSize > SHARE_FILE_LIMIT) {
        onNotify?.('原文件超过系统分享的 64 MiB 上限，请改用下载');
        return;
      }
      const fetchUrl = mediaOriginalUrl(currentItem.id, false, shareToken, effectiveMtime);
      const res = await fetch(fetchUrl, { credentials: 'same-origin', signal: request.signal });
      if (!res.ok) throw new Error('读取文件失败');
      const blob = await boundedShareBlob(res);
      request.signal.throwIfAborted();
      const mime = blob.type || (currentItem.mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
      const file = new File([blob], currentItem.filename, { type: mime });
      if (!navigator.canShare?.({ files: [file] })) {
        onNotify?.('当前系统不支持直接分享此文件格式，请改用下载');
        return;
      }
      await navigator.share({ files: [file], title: currentItem.filename });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        onNotify?.((err as Error)?.message || '系统分享失败，请改用下载');
      }
    } finally {
      pending.current = null;
      setNativeSharing(false);
    }
  };

  return (
    <>
      {canWebShare && (
        <button
          type="button"
          disabled={nativeSharing}
          onClick={() => void handleNativeShare()}
          className="px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 bg-white/10 hover:bg-white/20 text-white transition-colors disabled:opacity-50"
          aria-label="调用系统分享面板"
          title="调用系统分享面板（存到手机相册 / 发送给好友）"
        >
          <Share2 className="w-3.5 h-3.5" />
          <span>{nativeSharing ? '准备中…' : '存相册/分享'}</span>
        </button>
      )}

      {currentItem.hasLivePhoto ? (
        <div ref={liveDownloadRef} className="max-lg:contents lg:relative">
          <button
            type="button"
            onClick={() => setLiveDownloadOpen((v) => !v)}
            className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors text-white ${
              liveDownloadOpen ? 'bg-white/25' : 'bg-white/10 hover:bg-white/20'
            }`}
            aria-expanded={liveDownloadOpen}
            aria-label="下载实况照片"
            title="下载实况照片（支持打包原图+视频套装）"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">下载实况</span>
            <ChevronDown className="w-3 h-3 opacity-80" />
          </button>
          {liveDownloadOpen && (
            <div className="max-lg:order-last max-lg:basis-full max-lg:[&_a]:min-h-11 lg:absolute lg:right-0 lg:mt-2 lg:w-64 rounded-2xl bg-zinc-900/95 border border-zinc-700/80 shadow-2xl p-2 z-40 text-xs text-zinc-200">
              <a
                href={mediaLiveBundleUrl(currentItem.id, shareToken)}
                onClick={() => setLiveDownloadOpen(false)}
                className="flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
              >
                <FolderArchive className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                <div>
                  <div className="font-medium text-white">打包下载实况套装 (.zip)</div>
                  <div className="text-[11px] text-zinc-400">
                    含同名原图 + 视频，导入相册自动识别实况
                  </div>
                </div>
              </a>
              <a
                href={originalHref}
                {...(caps.canInspect ? { download: currentItem.filename } : {})}
                onClick={() => setLiveDownloadOpen(false)}
                className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
              >
                <ImageIcon className="w-4 h-4 text-sky-400 shrink-0" />
                <span>仅下载静态原图</span>
              </a>
              <a
                href={mediaLiveVideoUrl(currentItem.id, shareToken, {
                  download: true,
                  versionMs: effectiveMtime,
                })}
                onClick={() => setLiveDownloadOpen(false)}
                className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
              >
                <Film className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>仅下载实况视频 (.mov)</span>
              </a>
            </div>
          )}
        </div>
      ) : (
        <a
          href={originalHref}
          {...(caps.canInspect ? { download: currentItem.filename } : {})}
          className={ICON_BTN}
          aria-label="下载原文件"
          title="下载原文件"
        >
          <Download className="w-4 h-4" />
        </a>
      )}
    </>
  );
}
