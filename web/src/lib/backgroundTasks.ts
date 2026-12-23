import type { AiStatusResponse, ScanProgressEvent } from './types';

export function scanProgress(scan: Pick<ScanProgressEvent, 'status' | 'scannedFiles' | 'thumbnailsDone' | 'thumbnailsTotal'>) {
  if (scan.status === 'idle') return null;
  // The server also uses zero when counts must be withheld for privacy.
  if (scan.status === 'scanning') {
    return {
      label: scan.scannedFiles > 0 ? `正在扫描，已检查 ${scan.scannedFiles.toLocaleString()} 个文件` : '正在后台扫描',
      progress: undefined,
    };
  }
  const { thumbnailsDone: done, thumbnailsTotal: total } = scan;
  return {
    label: total > 0 ? `正在生成缩略图 · ${done} / ${total}` : '正在后台生成缩略图',
    progress: total > 0 ? { value: done, max: total } : undefined,
  };
}

export function aiProgress(status: AiStatusResponse | null) {
  if (!status) return null;
  const model = status.clipModel;
  if (model?.downloading) {
    return typeof model.downloadProgress === 'number' ? `AI 模型下载 ${model.downloadProgress}%` : '正在下载 AI 模型';
  }
  const active = Object.values(status.tasks).filter(task => task.running && !task.paused);
  if (!active.length) return null;
  const names = { clip: '语义索引', face: '人脸识别', ocr: '文字识别' };
  return 'AI ' + active.map(task => names[task.key] +
    (task.total > 0 ? ` ${task.processed}/${task.total}` : '')).join('、');
}
