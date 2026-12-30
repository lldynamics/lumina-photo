import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('a failed isolated suite still runs the remaining server, web and roundtrip tests and fails the overall run', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-regression-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = fileURLToPath(new URL('../../', import.meta.url));
  for (const file of [
    'scripts/test-suites.mjs',
    'scripts/run-tests.mjs',
    'server/scripts/regression.mjs',
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(sources, file), path.join(root, file));
  }
  fs.symlinkSync(
    path.join(sources, 'server/node_modules'),
    path.join(root, 'server/node_modules'),
    'junction',
  );
  fs.mkdirSync(path.join(root, 'server/tests'));
  const record =
    "import fs from 'node:fs'; const mark = name => fs.appendFileSync(process.env.TRACE, name + '\\n');\n";
  for (const file of ['catalog_scale', 'desktop_tray', 'other']) {
    fs.writeFileSync(
      path.join(root, 'server/tests', file + '.test.ts'),
      record +
        "mark('" +
        file +
        "'); if (process.env.FAIL === '" +
        file +
        "') process.exitCode = 1;",
    );
  }
  const cli = path.join(root, 'fake-npm.mjs');
  fs.writeFileSync(
    cli,
    record +
      `const suite = process.argv[3];
    mark(suite);
    if (suite === 'test:server') { process.argv.length = 2; await import('./server/scripts/regression.mjs'); }
    else if (suite === process.env.FAIL) process.exitCode = 2;`,
  );
  const trace = path.join(root, 'trace');
  for (const fail of ['desktop_tray', 'test:web', '']) {
    fs.writeFileSync(trace, '');
    const result = spawnSync(process.execPath, ['scripts/run-tests.mjs'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        TRACE: trace,
        FAIL: fail,
        npm_execpath: cli,
      },
    });
    assert.equal(
      result.status,
      fail === 'desktop_tray' ? 1 : fail ? 2 : 0,
      result.stderr + result.stdout,
    );
    assert.deepEqual(fs.readFileSync(trace, 'utf8').trim().split('\n'), [
      'test:server',
      'catalog_scale',
      'desktop_tray',
      'other',
      'test:web',
      'test:roundtrip',
    ]);
    if (fail) assert.ok(result.stderr.includes(fail), result.stderr);
  }
  fs.writeFileSync(trace, '');
  const audit = spawnSync(process.execPath, ['scripts/run-tests.mjs', '--audit'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, TRACE: trace, FAIL: 'server', npm_execpath: cli },
  });
  assert.equal(audit.status, 2, audit.stderr + audit.stdout);
  assert.deepEqual(fs.readFileSync(trace, 'utf8').trim().split('\n'), ['server', 'web']);
  assert.match(audit.stderr, /server audit/);
});
