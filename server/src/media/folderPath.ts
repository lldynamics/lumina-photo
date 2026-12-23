export class FolderOperationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function normalizeFolderPath(raw: string): string {
  if (raw.includes('\0')) throw new FolderOperationError('文件夹路径包含空字符', 400);
  const clean = (process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw)
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!clean) return '';
  const parts = clean.split('/');
  for (const p of parts) {
    if (process.platform === 'win32' && (/[<>:"|?*\x00-\x1f]|[. ]$/.test(p) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p))) {
      throw new FolderOperationError('文件夹名称不适用于 Windows', 400);
    }
    if (!p || p === '.' || p === '..' || p.startsWith('.')) {
      throw new FolderOperationError(`文件夹路径包含非法段: ${p}`, 400);
    }
  }
  return parts.join('/');
}
