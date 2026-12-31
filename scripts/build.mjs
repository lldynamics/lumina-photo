import { debuglog } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runChild } from './run-child.mjs';
import { fileURLToPath } from 'node:url';
import { requireSupportedRuntime } from './check-runtime.mjs';

const debugFallback = debuglog('lumina');

const DatabaseSync = await requireSupportedRuntime();
if (process.argv.includes('--check-runtime')) process.exit(0);

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const stampName = '.lumina-build.json';
const projects = ['server', 'web'];
const inputs = [
  'package.json', 'scripts/build.mjs', 'scripts/check-runtime.mjs', 'scripts/run-child.mjs', 'server/package.json', 'server/package-lock.json',
  'index.ts', 'shared', 'mobile/nas/transferSigning.mjs', 'server/tsconfig.json', 'server/src', 'web/package.json', 'web/package-lock.json',
  'web/tsconfig.json', 'web/vite.config.ts', 'web/index.html', 'web/src', 'web/public',
];

function fingerprint(files, labels = files) {
  const hash = createHash('sha256').update(process.versions.node);
  function visit(file, label) {
    if (label === 'server/dist/' + stampName) return;
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (name === '.DS_Store' || name === 'Thumbs.db') continue;
        visit(path.join(file, name), label + '/' + name);
      }
    } else {
      const content = fs.readFileSync(file);
      hash.update(label + '\0' + content.length + '\0').update(content);
    }
  }
  files.forEach((file, i) => visit(file, labels[i]));
  return hash.digest('hex');
}

const journal = '.lumina-build/publish.json';
function savePhase(phase, stages, previous) {
  fs.writeFileSync(journal + '.tmp', JSON.stringify({ phase, names: stages.map(dir => path.basename(dir)), previous }));
  fs.renameSync(journal + '.tmp', journal);
}

function recoverBuild() {
  if (!fs.existsSync(journal)) return;
  const { phase, names, previous } = JSON.parse(fs.readFileSync(journal, 'utf8'));
  if (!['building', 'publishing', 'published'].includes(phase) || !Array.isArray(names) ||
      names.length > projects.length || !names.every(name => /^\.lumina-build-[a-zA-Z0-9]{6}$/.test(name))) {
    throw new Error('无法确认未完成构建的临时目录');
  }
  for (const [index, name] of names.entries()) {
    const stage = path.join(projects[index], name);
    const old = stage + '-previous', dest = path.join(projects[index], 'dist');
    if (phase === 'publishing') {
      if (fs.existsSync(old)) {
        if (fs.existsSync(dest)) fs.renameSync(dest, stage);
        fs.renameSync(old, dest);
      } else if (!previous[index] && !fs.existsSync(stage) && fs.existsSync(dest)) {
        fs.renameSync(dest, stage);
      }
    }
    fs.rmSync(stage, { recursive: true, force: true });
    if (phase === 'published') fs.rmSync(old, { recursive: true, force: true });
  }
  fs.unlinkSync(journal);
}

function resolveNpmCli() {
  if (process.env.npm_execpath) return process.env.npm_execpath;
  if (process.platform !== 'win32') return null;

  // Official Windows installs and global npm place the CLI next to their PATH shim.
  const directories = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)];
  for (const entry of directories) {
    const directory = entry.replace(/^"|"$/g, '');
    if (!directory) continue;
    const cli = path.resolve(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.statSync(cli, { throwIfNoEntry: false })?.isFile()) return cli;
  }
  throw new Error('未找到 npm CLI，请在已配置 npm 的终端运行 npm run build。');
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
process.stdout.on('error', cancel);
process.stderr.on('error', cancel);
async function build() {
  recoverBuild();
  const sources = fingerprint(inputs);
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  const revision = spawnSync('git', ['log', '-1', '--format=%H %cI'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const [commit = null, committedAt = null] = revision.status === 0 ? revision.stdout.trim().split(' ') : [];
  const destinations = projects.map(project => project + '/dist');
  if (process.argv.includes('--if-needed')) {
    try {
      const previous = JSON.parse(fs.readFileSync(path.join(destinations[0], stampName), 'utf8'));
      if (previous.commit === commit && previous.sources === sources && previous.outputs === fingerprint(destinations)) return;
    } catch { /* Missing or incomplete output needs a fresh build. */ debugFallback('build.readBuildOutputs'); }
  }
  const npmCli = resolveNpmCli();
  const stages = [];
  const previous = destinations.map(dest => fs.existsSync(dest));
  try {
    for (const project of projects) {
      // Keep source maps at the same depth as the published dist directory.
      const stage = fs.mkdtempSync(path.resolve(project, '.lumina-build-'));
      stages.push(stage);
      savePhase('building', stages, previous);
      if (process.platform !== 'win32') fs.chmodSync(stage, 0o755);
    }
    const compile = async (project, index) => {
      const args = ['--prefix', project, 'run', 'build', '--', '--outDir', stages[index]];
      try {
        await runChild(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args,
          { signal: controller.signal });
      } catch (error) {
        throw new Error(project + ' 构建失败', { cause: error });
      }
    };
    // The two compilers read the same sources but write to separate stages.
    // Keep peak memory down on small NAS hosts and limited containers.
    const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
    if (availableParallelism() >= 4 && memory >= 4 * 1024 ** 3) {
      const builds = projects.map(compile);
      try {
        await Promise.all(builds);
      } catch (error) {
        controller.abort(error);
        // recoverBuild must never race a compiler that is still writing.
        await Promise.allSettled(builds);
        throw error;
      }
    } else {
      for (const [index, project] of projects.entries()) await compile(project, index);
    }
    fs.accessSync(path.join(stages[0], 'index.js'));
    fs.accessSync(path.join(stages[1], 'index.html'));
    if (fingerprint(inputs) !== sources) throw new Error('源码在构建期间发生变化，请重新构建');
    const buildInfo = {
      version, commit, committedAt, sources,
      node: JSON.parse(fs.readFileSync('package.json', 'utf8')).engines.node,
      serverLockSha256: createHash('sha256').update(fs.readFileSync('server/package-lock.json')).digest('hex'),
      linuxMediaTools: ['ffmpeg', 'ffprobe', 'heif-convert', 'dcraw_emu'],
    };
    fs.writeFileSync(path.join(stages[0], 'build-info.json'), JSON.stringify(buildInfo, null, 2) + '\n');
    fs.writeFileSync(path.join(stages[0], stampName), JSON.stringify({ sources, commit, outputs: fingerprint(stages, destinations) }));
    savePhase('publishing', stages, previous);
    for (const [index, dest] of destinations.entries()) {
      if (previous[index]) fs.renameSync(dest, stages[index] + '-previous');
      fs.renameSync(stages[index], dest);
    }
    savePhase('published', stages, previous);
  } finally {
    recoverBuild();
  }
}

// SQLite releases this local interprocess lock even when a launcher exits unexpectedly.
fs.mkdirSync('.lumina-build', { recursive: true });
const lock = new DatabaseSync('.lumina-build/lock.db');
try {
  lock.exec('PRAGMA busy_timeout=180000; BEGIN IMMEDIATE');
  await build();
} finally { lock.close(); }
