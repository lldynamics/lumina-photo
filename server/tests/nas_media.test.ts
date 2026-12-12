import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { decodeToSharpSource, generateSmallThumbAndHash, renderJpegExportBuffer, renderPrivacyStrippedPhotoBuffer } from '../src/media/imagePipeline.js';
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

test('a generic Sharp HEIC failure uses the system decoder on the first thumbnail request', {
  skip: process.platform !== 'darwin' && !!spawnSync('heif-convert', ['-h'], { timeout: 3000 }).error,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-heic-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const file = path.join(root, 'photo.heic');
  await fs.copyFile(new URL('./fixtures/synthetic.heic', import.meta.url), file);
  const input = await fs.readFile(file);
  const failure = t.mock.method(sharp.prototype, 'toBuffer', async () => {
    throw new Error('Unknown error');
  }, { times: 1 });
  const result = await generateSmallThumbAndHash(cfg, 7, file, 'heic', 'photo', null);
  assert.equal(failure.mock.callCount(), 1);
  const meta = await sharp(result.thumbPath).metadata();
  assert.deepEqual([meta.width, meta.height], [96, 64]);
  assert.ok(result.thumbhash);
  assert.deepEqual(await fs.readFile(file), input);
  assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
});

test('RAW preview extraction is reserved for thumbnails even when a tiny JPEG is available', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-raw-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const input = path.join(root, 'photo.dng');
  await fs.copyFile(new URL('./fixtures/synthetic.dng', import.meta.url), input);
  const preview = await sharp({ create: { width: 16, height: 12, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const extract = t.mock.method(exiftool, 'extractPreview', async (_source: string, output: string) => {
    await fs.writeFile(output, preview);
  });
  const thumb = await decodeToSharpSource(cfg, input, 'dng', 'photo', null, 400);
  try {
    assert.deepEqual(await fs.readFile(thumb.filePath), preview);
  } finally {
    await thumb.cleanup();
  }
  assert.equal(extract.mock.callCount(), 1);
  const exportResult = await renderJpegExportBuffer(cfg, input, 'dng', 1800, 90, root, () => {})
    .catch((err: unknown) => {
      // Unsupported synthetic DNG or missing native decoder must fail explicitly.
      assert.match(String(err), /sips|RAW|LibRaw|dcraw_emu/i);
      return null;
    });
  if (exportResult) {
    const meta = await sharp(exportResult).metadata();
    assert.deepEqual([meta.width, meta.height], [128, 96]);
  }
  assert.equal(extract.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
});
