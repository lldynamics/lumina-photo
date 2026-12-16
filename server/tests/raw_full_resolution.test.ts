import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { decodeToSharpSource, renderPrivacyStrippedPhotoBuffer } from '../src/media/imagePipeline.js';
import { exiftool } from '../src/media/metadata.js';
import { renderTransformedPhotoCopyBuffer } from '../src/media/photoEditor.js';

after(() => exiftool.end());

test('RAW thumbnails ignore corrupt preview data and remove partial files before the next extractor', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-raw-fallback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const input = path.join(root, 'photo.dng');
  const original = await fs.readFile(new URL('./fixtures/synthetic.dng', import.meta.url));
  await fs.writeFile(input, original);
  const valid = await sharp({ create: { width: 24, height: 16, channels: 3, background: 'green' } }).jpeg().toBuffer();
  for (const failure of ['malformed', 'truncated', 'partial write']) {
    await t.test(failure, async t => {
      t.mock.method(exiftool, 'extractPreview', async (_: string, output: string) => {
        await fs.writeFile(output, failure === 'truncated' ? valid.subarray(0, -8) : Buffer.from('bad preview'));
        if (failure === 'partial write') throw new Error('extract failed');
      });
      const second = t.mock.method(exiftool, 'extractJpgFromRaw', async (_: string, output: string) =>
        fs.writeFile(output, valid, { flag: 'wx' }));
      const thumb = await decodeToSharpSource(cfg, input, 'dng', 'photo', null, 400);
      try {
        assert.equal(second.mock.callCount(), 1);
        assert.deepEqual(await fs.readFile(thumb.filePath), valid);
      } finally {
        await thumb.cleanup();
      }
      assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
      assert.deepEqual(await fs.readFile(input), original);
    });
  }
});

test('a RAW fallback thumbnail never becomes the source for rotated copies or stripped downloads', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-raw-copy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const input = path.join(root, 'photo.dng');
  const original = await fs.readFile(new URL('./fixtures/synthetic.dng', import.meta.url));
  await fs.writeFile(input, original);
  const tiny = await sharp({ create: { width: 8, height: 6, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const first = t.mock.method(exiftool, 'extractPreview', async () => { throw new Error('No preview'); });
  const second = t.mock.method(exiftool, 'extractJpgFromRaw', async (_: string, output: string) => fs.writeFile(output, tiny));
  const access = { libraryRoot: root, checkAccess: () => {} };
  const thumb = await decodeToSharpSource(cfg, input, 'dng', 'photo', null, 400, false, access);
  try {
    assert.deepEqual(await fs.readFile(thumb.filePath), tiny);
  } finally {
    await thumb.cleanup();
  }
  // Hosts without a Bayer decoder must report failure instead of silently substituting the JPEG.
  const unavailable = (err: unknown) => {
    assert.match(String(err), /sips|RAW|LibRaw|dcraw_emu/i);
    return null;
  };
  const copy = await renderTransformedPhotoCopyBuffer(cfg, input, 'dng', { rotate: 90 }, access).catch(unavailable);
  if (copy) assert.deepEqual([copy.width, copy.height], [96, 128]);
  const download = await renderPrivacyStrippedPhotoBuffer(cfg, input, 'dng', root, access.checkAccess).catch(unavailable);
  if (download) {
    const meta = await sharp(download.buffer).metadata();
    assert.deepEqual([meta.width, meta.height], [128, 96]);
  }
  assert.equal(first.mock.callCount(), 1);
  assert.equal(second.mock.callCount(), 1);
  assert.deepEqual(await fs.readFile(input), original);
  assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
});
