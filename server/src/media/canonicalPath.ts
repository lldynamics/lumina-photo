import fs from 'node:fs';
import path from 'node:path';

// Include the not-yet-created suffix, resolving every existing ancestor and rejecting dangling links.
export function canonicalTarget(target: string): string {
  const absolute = path.resolve(target);
  let probe = absolute;
  for (;;) {
    try {
      fs.lstatSync(probe);
    } catch (err) {
      const parent = path.dirname(probe);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && parent !== probe) {
        probe = parent;
        continue;
      }
      throw err;
    }
    return path.resolve(fs.realpathSync.native(probe), path.relative(probe, absolute));
  }
}

export function canonicalTargetBestEffort(target: string): string {
  try {
    return canonicalTarget(target);
  } catch {
    return path.resolve(target);
  }
}
