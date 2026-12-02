import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createConfig, ensureDataDirs } from '../src/config.js';

test('an abandoned shared video conversion is stopped only after its final viewer disconnects', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-conversion-security-'));
  const previous = process.env.FFMPEG_PATH;
  const fake = path.join(root, 'fake-ffmpeg');
  const marker = path.join(root, 'started');
  // The child pretends to be a long conversion; no actual media or network is used.
  fs.writeFileSync(fake, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started'); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
  process.env.FFMPEG_PATH = fake;
  const { ensurePrivateVideo } = await import('../src/media/videoPipeline.js');
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  ensureDataDirs(cfg);
  const source = path.join(root, 'source.mov');
  fs.writeFileSync(source, 'test video');
  const response = () => Object.assign(new EventEmitter(), { destroyed: false });
  const a = response(), b = response();
  const first = ensurePrivateVideo(cfg, source, { raw: a } as never);
  const second = ensurePrivateVideo(cfg, source, { raw: b } as never);
  const settled = Promise.allSettled([first, second]);
  try {
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      const stopped = await Promise.race([settled, new Promise<null>(resolve => setTimeout(() => resolve(null), 20))]);
      if (stopped) assert.fail(`conversion exited before startup: ${stopped.map(item => item.status === 'rejected' ? String(item.reason) : item.status).join(', ')}`);
    }
    assert.ok(fs.existsSync(marker), 'conversion did not start');
    a.destroyed = true; a.emit('close');
    const early = await Promise.race([settled.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50))]);
    assert.equal(early, false, 'the remaining viewer still needs the conversion');
    b.destroyed = true; b.emit('close');
    const result = await Promise.race([settled, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('conversion did not stop')), 3000))]);
    assert.deepEqual(result.map(item => item.status), ['rejected', 'rejected']);
  } finally {
    if (!a.destroyed) { a.destroyed = true; a.emit('close'); }
    if (!b.destroyed) { b.destroyed = true; b.emit('close'); }
    if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
