export const INVALID_UPLOAD_DIRECTORY = '无法保留原目录，请检查文件夹名称或将目录缩短至 16 层以内';

/** Empty means the root. Null means a directory was supplied but cannot be preserved. */
export function parseUploadDirectory(value: unknown): string | null {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') return null;
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.length > 16 || parts.some(part => !part || part !== part.trim() ||
    part.startsWith('.') || /[\0-\x1f\x7f:]/.test(part))) return null;
  return parts.join('/');
}

export function uploadSourceDirectory(source: string): string | null {
  const normalized = source.replace(/\\/g, '/');
  const split = normalized.lastIndexOf('/');
  if (split < 0) return '';
  if (split === 0 || split === normalized.length - 1) return null;
  return parseUploadDirectory(normalized.slice(0, split));
}
