import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export async function createTrashTestRoot(t: TestContext, prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const oldTrash = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = path.join(root, 'os-trash');
  t.after(async () => {
    if (oldTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = oldTrash;
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}
