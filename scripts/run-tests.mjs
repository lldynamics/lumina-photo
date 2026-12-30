import { fileURLToPath } from 'node:url';
import { runSuites } from './test-suites.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('请通过 npm test 或 npm run audit 运行检查');
const suites = process.argv.includes('--audit')
  ? ['server', 'web'].map((name) => ({
      name: name + ' audit',
      cwd,
      args: [npm, '--prefix', name, 'audit', '--audit-level=low'],
    }))
  : ['test:server', 'test:web', 'test:roundtrip'].map((name) => ({
      name,
      cwd,
      args: [npm, 'run', name],
    }));
process.exitCode = runSuites(suites);
