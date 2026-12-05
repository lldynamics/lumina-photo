import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('direct server starts enforce one process per data directory across ports and recover after a crash', {
  timeout: 25_000,
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-data-lock-'));
  const dataDir = path.join(root, 'first');
  const alias = path.join(root, 'alias');
  await fs.mkdir(dataDir, { mode: 0o700 });
  await fs.symlink(dataDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const children: Array<{
    child: ReturnType<typeof fork>;
    closed: Promise<{ code: number | null; stderr: string }>;
  }> = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function start(dir: string, port: number) {
    const child = fork(entry, [], {
      cwd: path.dirname(path.dirname(entry)),
      execArgv: ['--import', 'tsx'],
      silent: true,
      env: {
        ...process.env,
        LUMINA_DATA_DIR: dir,
        LUMINA_TLS_CERT: '',
        LUMINA_TLS_KEY: '',
        LUMINA_PUBLIC_ORIGIN: '',
        LUMINA_ADMIN_PASSCODE: '',
        LUMINA_ALLOW_INSECURE_LAN: '',
        HOST: '127.0.0.1',
        PORT: String(port),
        NODE_ENV: 'test',
      },
    });
    let stderr = '';
    child.stderr!.on('data', data => { stderr += String(data); });
    const closed = once(child, 'close').then(([code]) => ({ code: code as number | null, stderr }));
    const ready = new Promise<{ port: number }>(resolve => {
      child.on('message', (message: { type?: string; port?: number }) => {
        if (message.type === 'ready' && message.port) resolve({ port: message.port });
      });
    });
    const result = { child, closed, started: Promise.race([ready, closed]) };
    children.push(result);
    return result;
  }

  const first = start(dataDir, 0);
  const started = await first.started;
  if ('stderr' in started && /listen EPERM/.test(started.stderr)) {
    t.skip('sandbox does not permit a local listening socket');
    return;
  }
  assert.ok('port' in started, 'stderr' in started ? started.stderr : undefined);

  const otherPort = started.port === 65535 ? 65534 : started.port + 1;
  const second = await start(alias, otherPort).started;
  assert.ok('stderr' in second, 'a second process opened the same library');
  assert.equal(second.code, 1);
  assert.match(second.stderr, /此数据目录已被另一个相册服务使用/);

  const independent = await start(path.join(root, 'independent'), 0).started;
  assert.ok('port' in independent, 'stderr' in independent ? independent.stderr : undefined);

  first.child.kill('SIGKILL');
  await first.closed;
  const restarted = await start(alias, 0).started;
  assert.ok('port' in restarted, 'stderr' in restarted ? restarted.stderr : undefined);
});
