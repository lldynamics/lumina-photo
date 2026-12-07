import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ImportSource } from '../src/media/importSource.js';

test('a later import step accepts the selected folder and rejects its replacement', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-inbox-binding-'));
  const folder = path.join(tmp, 'day');
  try {
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'photo.jpg'), 'selected');
    await using source = new ImportSource(tmp);
    source.rememberDirectory('day', await fs.lstat(folder, { bigint: true }));
    await source.withDirectory('day', async pinned => {
      const file = path.join(pinned, 'photo.jpg');
      const handle = await source.pin(file, await fs.lstat(file, { bigint: true }));
      try { assert.equal(await fs.readFile(handle.path, 'utf8'), 'selected'); }
      finally { await handle.close(); }
    });
    await fs.rename(folder, path.join(tmp, 'previous'));
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'photo.jpg'), 'replacement');
    await assert.rejects(source.openDirectory('day'), /来源已变化/);
    assert.equal(await fs.readFile(path.join(folder, 'photo.jpg'), 'utf8'), 'replacement');
    assert.equal(await fs.readFile(path.join(tmp, 'previous', 'photo.jpg'), 'utf8'), 'selected');
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
