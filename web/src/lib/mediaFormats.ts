import { sourceKey } from './fileDrop';

export const PHOTO_EXTS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif',
]);

export const RAW_EXTS = new Set([
  'dng', 'arw', 'cr2', 'cr3', 'nef', 'raf', 'orf', 'rw2', 'pef',
]);

export const VIDEO_EXTS = new Set([
  'mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', '3gp', 'mts', 'm2ts',
]);

const PREVIEWABLE_IMAGE_EXTS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp',
]);

const IGNORED_NAMES = new Set([
  '.ds_store', 'thumbs.db', 'desktop.ini', '@eadir', '.trash', '.trashes', '$recycle.bin', 'node_modules',
]);

export const IMPORT_FILE_ACCEPT =
  'image/*,video/*,.heic,.heif,.dng,.arw,.cr2,.cr3,.nef,.raf,.orf,.rw2,.pef,.mp4,.mov,.m4v,.mkv,.webm,.avi,.3gp,.mts,.m2ts';

export function fileExtension(filename: string): string {
  const clean = filename.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).toLowerCase();
}

export function isIgnoredUploadName(filename: string): boolean {
  const base = (filename.replace(/\\/g, '/').split('/').pop() ?? '').trim();
  if (!base) return true;
  if (base.startsWith('.') || base.startsWith('._')) return true;
  return IGNORED_NAMES.has(base.toLowerCase());
}

export function classifyClientMedia(filename: string): 'photo' | 'video' | null {
  if (isIgnoredUploadName(filename)) return null;
  const ext = fileExtension(filename);
  if (!ext) return null;
  if (PHOTO_EXTS.has(ext) || RAW_EXTS.has(ext)) return 'photo';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return null;
}

export function isPreviewableImageFile(file: File): boolean {
  const ext = fileExtension(file.name);
  if (PREVIEWABLE_IMAGE_EXTS.has(ext)) return true;
  return file.type.startsWith('image/') && !/heic|heif|tiff|dng|raw|x-/i.test(file.type);
}

export function extractRelativeDir(rawSourceKey: string): string {
  const normalized = rawSourceKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const split = normalized.lastIndexOf('/');
  if (split <= 0) return '';
  const dirPart = normalized.slice(0, split);
  const parts = dirPart.split('/').filter(Boolean);
  if (parts.length === 0 || parts.length > 16) return '';
  const safe: string[] = [];
  for (const part of parts) {
    const seg = part.trim();
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || /[\0-\x1f\x7f:]/.test(seg)) {
      return '';
    }
    safe.push(seg);
  }
  return safe.join('/');
}

export function fileIdentitySignature(file: File, keyFn: (f: File) => string = sourceKey): string {
  return `${keyFn(file)}\0${file.size}\0${file.lastModified}`;
}

export function filterAndDedupeFiles(
  existing: readonly File[],
  incoming: readonly File[],
  keyFn: (f: File) => string = sourceKey,
): { files: File[]; skippedUnsupported: string[]; skippedDuplicatesInSelection: number } {
  const seen = new Set(existing.map((f) => fileIdentitySignature(f, keyFn)));
  const files = [...existing];
  const skippedUnsupported: string[] = [];
  let skippedDuplicatesInSelection = 0;

  for (const file of incoming) {
    const mediaType = classifyClientMedia(file.name);
    if (!mediaType) {
      if (!isIgnoredUploadName(file.name)) {
        skippedUnsupported.push(keyFn(file) || file.name);
      }
      continue;
    }
    const sig = fileIdentitySignature(file, keyFn);
    if (seen.has(sig)) {
      skippedDuplicatesInSelection++;
      continue;
    }
    seen.add(sig);
    files.push(file);
  }

  return { files, skippedUnsupported, skippedDuplicatesInSelection };
}
