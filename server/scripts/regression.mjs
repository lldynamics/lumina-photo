import { runSuites } from '../../scripts/test-suites.mjs';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testsDir = path.join(root, 'tests');
const flags = [];
const files = new Set();
const args = process.argv.slice(2);
const takesValue = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-timeout',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-coverage-include',
  '--test-coverage-exclude',
]);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--') continue;
  if (arg.startsWith('-')) {
    flags.push(arg);
    if (takesValue.has(arg) && i + 1 < args.length) flags.push(args[++i]);
  } else {
    const candidates = [path.resolve(arg), path.resolve(root, arg), path.resolve(testsDir, arg)];
    files.add(candidates.find((file) => existsSync(file)) ?? path.resolve(root, arg));
  }
}
if (!flags.some((flag) => /^--test-concurrency(?:=|$)/.test(flag)))
  flags.push('--test-concurrency=4');

// Keep the existing wall-clock thresholds, but don't time SQLite against
// concurrent decoder, upload and application startup tests.
const isolated = ['catalog_scale.test.ts', 'desktop_tray.test.ts'].map((name) =>
  path.join(testsDir, name),
);
const selected = files.size
  ? [...files]
  : readdirSync(testsDir)
      .filter((name) => name.endsWith('.test.ts'))
      .sort()
      .map((name) => path.join(testsDir, name));
const suites = isolated.filter((file) => selected.includes(file)).map((file) => [file]);
suites.push(selected.filter((file) => !isolated.includes(file)));
process.exitCode = runSuites(
  suites
    .filter((suite) => suite.length)
    .map((suite) => ({
      name: suite.length === 1 ? path.basename(suite[0]) : `server (${suite.length} files)`,
      cwd: root,
      args: ['--import', 'tsx', '--test', ...flags, ...suite],
    })),
);
