export type FileDrop = (File | FileSystemEntry)[];

export function isFileDrag(dt: Pick<DataTransfer, 'types'>): boolean {
  return dt.types.includes('Files') && !dt.types.includes('application/x-lumina-media-ids') &&
    !dt.types.includes('application/x-lumina-folder');
}

// A browser only grants access during drop. Capture every handle before the
// lazy import dialog opens or the first directory read yields to the browser.
export function captureFileDrop(dt: DataTransfer): FileDrop {
  const roots: FileDrop = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.() ?? item.getAsFile();
    if (entry) roots.push(entry);
  }
  return roots.length ? roots : Array.from(dt.files);
}

const droppedPaths = new WeakMap<File, string>();
export const sourceKey = (file: File) => droppedPaths.get(file) || file.webkitRelativePath || file.name;

export async function readFileDrop(roots: FileDrop, signal: AbortSignal) {
  const files: File[] = [];
  const skipped: string[] = [];

  async function walk(entry: File | FileSystemEntry, prefix = ''): Promise<void> {
    signal.throwIfAborted();
    const path = prefix + entry.name;
    if (entry.name.startsWith('.')) {
      if (!entry.name.startsWith('._') && entry.name.toLowerCase() !== '.ds_store') {
        skipped.push(path + ('isDirectory' in entry && entry.isDirectory ? '/' : ''));
      }
    } else if (!('isDirectory' in entry)) {
      files.push(entry);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      while (true) {
        signal.throwIfAborted();
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, () => reject(new Error(`无法读取目录 ${path}`))));
        if (!batch.length) break;
        for (const child of batch) await walk(child, path + '/');
      }
    } else if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, () => reject(new Error(`无法读取文件 ${path}`))));
      droppedPaths.set(file, path);
      files.push(file);
    }
  }

  for (const entry of roots) await walk(entry);
  return { files, skipped };
}
