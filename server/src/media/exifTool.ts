import os from 'node:os';
import { ExifTool } from 'exiftool-vendored';

export const exiftool = new ExifTool({
  taskTimeoutMillis: 15000,
  maxProcs: Math.min(6, Math.max(2, Math.floor(os.cpus().length / 2))),
});

// ExifTool's persistent process uses one argument per line. Paths are not
// shell arguments there: a newline would introduce a new ExifTool command.
export function safeExifToolPath(filePath: string): string {
  if (/[\r\n\0]/.test(filePath)) throw new Error('ExifTool 无法安全处理包含换行或空字符的路径');
  return filePath;
}
