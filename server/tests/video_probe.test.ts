import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { exiftool, extractMediaMetadata } from '../src/media/metadata.js';
import { extractVideoPoster, FFMPEG_BIN, FFPROBE_BIN, probeMediaTools, probeVideo, selectFfprobe } from '../src/media/videoPipeline.js';

after(() => exiftool.end());

test('probe selection skips missing or incompatible tools even if a different program can run', () => {
  assert.equal(selectFfprobe([process.execPath, FFMPEG_BIN, null]),null);
  assert.ok(FFPROBE_BIN);
  assert.equal(selectFfprobe([path.resolve('missing-ffprobe'), FFMPEG_BIN, FFPROBE_BIN]),FFPROBE_BIN);
});

test('the Apple Silicon probe runs natively and diagnostics agree', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async () => {
  assert.ok(FFPROBE_BIN);
  const version = execFileSync('/usr/bin/arch', ['-arm64', FFPROBE_BIN, '-version'], { encoding: 'utf8' });
  assert.match(version, /^ffprobe version /);
  assert.equal((await probeMediaTools(true)).ffprobe, true);
});

const formats = [
  ['mp4', 'libx264', 'h264'], ['mov', 'libx264', 'h264'], ['mkv', 'libx264', 'h264'],
  ['webm', 'libvpx', 'vp8'], ['avi', 'mpeg4', 'mpeg4'], ['m2ts', 'libx264', 'h264'],
] as const;
for (const [ext, encoder, codec] of formats) test('video metadata and rendered poster agree for ' + ext, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-video-probe-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const file = path.join(root, 'video.' + ext);
  const jpg = path.join(root, 'poster.jpg');
  const raw = ext === 'mov' ? path.join(root, 'source.mov') : file;
  execFileSync(FFMPEG_BIN, ['-v','error','-f','lavfi','-i','color=teal:s=160x120:r=10:d=1',
    '-c:v',encoder,'-pix_fmt','yuv420p',raw]);
  if (ext === 'mov') {
    // FFmpeg 7 accepts the legacy metadata flag but no longer writes a display
    // matrix for it. Prefer the input option on builds that advertise it.
    const help = execFileSync(FFMPEG_BIN, ['-hide_banner', '-h', 'full'], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    });
    const args = /(^|\s)-display_rotation\b/m.test(help)
      ? ['-display_rotation', '90', '-i', raw, '-c', 'copy']
      : ['-i', raw, '-c', 'copy', '-metadata:s:v:0', 'rotate=90'];
    execFileSync(FFMPEG_BIN, ['-v', 'error', ...args, file]);
  }
  const info = await probeVideo(file);
  assert.equal(info.videoCodec,codec);
  assert.equal(Math.abs(info.rotation), ext === 'mov' ? 90 : 0);
  assert.ok(info.durationMs && Math.abs(info.durationMs - 1000) <= 100, 'duration ' + info.durationMs);
  const size = ext === 'mov' ? [120,160] : [160,120];
  assert.deepEqual([info.width,info.height],size);
  const meta = await extractMediaMetadata(file,ext,'video',await fs.stat(file));
  assert.deepEqual([meta.width,meta.height,meta.videoCodec,meta.durationMs],[...size,codec,info.durationMs]);
  await extractVideoPoster(file,jpg,info.durationMs,{libraryRoot:root,tmpDir:root});
  const poster = await sharp(jpg).metadata();
  assert.deepEqual([poster.width,poster.height],size);
});
