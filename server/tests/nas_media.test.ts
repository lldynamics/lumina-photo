import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { renderJpegExportBuffer, renderPrivacyStrippedPhotoBuffer } from '../src/media/imagePipeline.js';
import { exiftool } from '../src/media/metadata.js';
import { renderTransformedPhotoCopyBuffer } from '../src/media/photoEditor.js';

// The HEIC is a solid colour. The DNG is an uncompressed Bayer gradient with no embedded JPEG.
after(() => exiftool.end());
for (const [ext, width, height] of [['heic', 96, 64], ['dng', 128, 96]] as const) {
  const tool = ext === 'heic' ? 'heif-convert' : 'dcraw_emu';
  const supported = process.platform === 'darwin' && ext === 'heic' ||
    process.platform === 'linux' && !spawnSync(tool, ['-h'], { timeout: 3000 }).error;
  test(`${ext} exports and edits at its original size before thumbnail generation`, {
    skip: supported ? false : 'Requires the platform HEIC or LibRaw decoder',
  }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-decoder-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const cfg = createConfig({ dataDir: path.join(root, 'data') });
    ensureDataDirs(cfg);
    const library = path.join(root, 'library');
    await fs.mkdir(library);
    const file = path.join(library, 'photo.' + ext);
    const input = await fs.readFile(new URL('./fixtures/synthetic.' + ext, import.meta.url));
    await fs.writeFile(file, input);

    const exported = await renderJpegExportBuffer(cfg, file, ext, 1800, 90, library, () => {});
    const meta = await sharp(exported).metadata();
    assert.deepEqual([meta.width, meta.height], [width, height]);
    const copy = await renderTransformedPhotoCopyBuffer(cfg, file, ext, { rotate: 90 },
      { libraryRoot: library, checkAccess: () => {} });
    assert.deepEqual([copy.width, copy.height], [height, width]);
    const share = await renderPrivacyStrippedPhotoBuffer(cfg, file, ext, library, () => {});
    assert.equal((await sharp(share.buffer).metadata()).exif, undefined);
    assert.deepEqual(await fs.readFile(file), input);
    assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
  });
}
