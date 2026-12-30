import { galleryReadUrl } from './gallerySession';
import { describePeriod, parsePeriodKey } from '../../../shared/dateEstimate';
import type { BatchActionResult, MediaItem, TrashRestoreIssue } from './types';

export function formatTrashRestoreResult({ affected, restoreIssues }: BatchActionResult): string {
  if (!restoreIssues?.length) return affected ? `已恢复 ${affected} 项` : '没有待恢复的项目';
  const reasons: Record<TrashRestoreIssue['reason'], string> = {
    offline: '磁盘离线',
    missing: '原文件缺失',
    'system-trash': '需从系统废纸篓放回',
    changed: '原位置文件或记录已变化',
    unreadable: '文件无法读取',
  };
  const counts = new Map<TrashRestoreIssue['reason'], number>();
  for (const { reason } of restoreIssues) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const details = Array.from(counts, ([reason, count]) => `${count} 项${reasons[reason]}`);
  return `已恢复 ${affected} 项，${details.join('、')}，待处理项仍在回收站`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '0:00';
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

const CN_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function formatMonthLabel(bucket: string): string {
  const period = parsePeriodKey(bucket);
  if (period) return describePeriod(period);
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bucket);
  if (dayMatch) {
    const y = Number(dayMatch[1]);
    const m = Number(dayMatch[2]);
    const d = Number(dayMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const wd = Number.isNaN(dt.getTime()) ? '' : ` ${CN_WEEKDAYS[dt.getUTCDay()]}`;
    return `${dayMatch[1]}年${m}月${d}日${wd}`;
  }
  const [y, m] = bucket.split('-');
  if (!y || !m) return bucket;
  return `${y}年${Number(m)}月`;
}

export function formatCaptureDate(item: Pick<MediaItem, 'takenAt' | 'estimatedDate'>): string {
  return item.estimatedDate ? describePeriod(item.estimatedDate) : formatFullDateTime(item.takenAt);
}

export function formatFullDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function toDatetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function mediaThumbSmUrl(
  id: number,
  shareToken?: string,
  versionMs?: number,
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/thumb/sm`
    : `/api/media/${id}/thumb/sm`;
  if (!shareToken) return galleryReadUrl(`${base}?access=2${versionMs ? '&v=' + versionMs : ''}`);
  return galleryReadUrl(versionMs ? `${base}?v=${versionMs}` : base);
}

export function mediaThumbLgUrl(
  id: number,
  shareToken?: string,
  versionMs?: number,
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/thumb/lg`
    : `/api/media/${id}/thumb/lg`;
  if (!shareToken) return galleryReadUrl(`${base}?access=2${versionMs ? '&v=' + versionMs : ''}`);
  return galleryReadUrl(versionMs ? `${base}?v=${versionMs}` : base);
}

export function mediaOriginalUrl(
  id: number,
  download = false,
  shareToken?: string,
  versionMs?: number,
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/original`
    : `/api/media/${id}/original`;
  const params = new URLSearchParams();
  if (download) params.set('download', '1');
  if (versionMs && !shareToken) params.set('v', String(versionMs));
  if (!shareToken) params.set('access', '2');
  const qs = params.toString();
  return galleryReadUrl(qs ? `${base}?${qs}` : base);
}

export type VideoQualityTier = 'original' | '1080' | '720';

export function mediaVideoUrl(
  id: number,
  transcode = false,
  shareToken?: string,
  startSec?: number,
  quality: VideoQualityTier = 'original',
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/video`
    : `/api/media/${id}/video`;
  const effectiveTranscode = transcode || quality !== 'original';
  if (!effectiveTranscode) return galleryReadUrl(shareToken ? base : `${base}?access=2`);
  const qs = new URLSearchParams({ transcode: '1' });
  if (quality !== 'original') {
    qs.set('quality', quality);
  }
  if (typeof startSec === 'number' && startSec > 0) {
    qs.set('start', startSec.toFixed(1));
  }
  if (!shareToken) qs.set('access', '2');
  return galleryReadUrl(`${base}?${qs.toString()}`);
}

export function supportsNativeHls(
  video?: Pick<HTMLVideoElement, 'canPlayType'> | null,
): boolean {
  const probe = video ?? (typeof document !== 'undefined' ? document.createElement('video') : null);
  if (!probe || typeof probe.canPlayType !== 'function') return false;
  return Boolean(
    probe.canPlayType('application/vnd.apple.mpegurl') ||
    probe.canPlayType('application/x-mpegURL'),
  );
}

export function supportsMseHls(): boolean {
  if (typeof globalThis === 'undefined') return false;
  const mse = (globalThis as { MediaSource?: { isTypeSupported?: (mime: string) => boolean }; ManagedMediaSource?: { isTypeSupported?: (mime: string) => boolean } }).MediaSource
    ?? (globalThis as { ManagedMediaSource?: { isTypeSupported?: (mime: string) => boolean } }).ManagedMediaSource;
  if (!mse || typeof mse.isTypeSupported !== 'function') return false;
  try {
    return mse.isTypeSupported('video/mp4; codecs="avc1.42E01E,mp4a.40.2"');
  } catch {
    return false;
  }
}

export function mediaHlsUrl(
  id: number,
  quality: VideoQualityTier = '1080',
  shareToken?: string,
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/hls/index.m3u8`
    : `/api/media/${id}/hls/index.m3u8`;
  const qs = new URLSearchParams({ quality });
  if (!shareToken) qs.set('access', '2');
  return galleryReadUrl(`${base}?${qs.toString()}`);
}

export function mediaHlsMasterUrl(id: number, shareToken?: string): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/hls/master.m3u8`
    : `/api/media/${id}/hls/master.m3u8`;
  return galleryReadUrl(shareToken ? base : `${base}?access=2`);
}

export function mediaLiveVideoUrl(
  id: number,
  shareToken?: string,
  opts?: { download?: boolean; transcode?: boolean; versionMs?: number },
): string {
  const base = shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/live-video`
    : `/api/media/${id}/live-video`;
  if (!opts) return galleryReadUrl(shareToken ? base : `${base}?access=2`);
  const params = new URLSearchParams();
  if (opts.download) params.set('download', '1');
  if (opts.transcode) params.set('transcode', '1');
  if (opts.versionMs && !shareToken) params.set('v', String(opts.versionMs));
  if (!shareToken) params.set('access', '2');
  const qs = params.toString();
  return galleryReadUrl(qs ? `${base}?${qs}` : base);
}

export function mediaLiveBundleUrl(id: number, shareToken?: string): string {
  return galleryReadUrl(shareToken
    ? `/api/public/shares/${encodeURIComponent(shareToken)}/media/${id}/live-bundle`
    : `/api/media/${id}/live-bundle`);
}

export function faceThumbUrl(faceId: number): string {
  return galleryReadUrl(`/api/faces/${faceId}/thumb?access=2`);
}

export function mediaVideoPreviewUrl(id: number, versionMs?: number): string {
  const base = `/api/media/${id}/video-preview`;
  return galleryReadUrl(`${base}?access=2${versionMs ? '&v=' + versionMs : ''}`);
}

export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
