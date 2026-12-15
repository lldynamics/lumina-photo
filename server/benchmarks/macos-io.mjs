// Optional Node preload for local measurements. Never loaded by the app itself.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.platform === 'darwin') {
  const dir = mkdtempSync(join(tmpdir(), 'lumina-io-'));
  const binary = join(dir, 'sampler');
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  execFileSync('clang', ['-O2', fileURLToPath(new URL('./macos-io.c', import.meta.url)), '-o', binary]);
  const sampler = spawn(binary, { stdio: ['ignore', 2, 2] });
  sampler.unref();
  process.once('exit', () => sampler.kill());
  sampler.once('exit', (code, signal) => console.warn('[lumina-io] sampler stopped', signal ?? code));
}
