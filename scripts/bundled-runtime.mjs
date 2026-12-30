import { debuglog } from 'node:util';
import { runChild } from './run-child.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const debugFallback = debuglog('lumina');

async function isInstalled(directory) {
  try {
    const entry = await fs.lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('运行时目录不安全');
    if (!(await fs.lstat(path.join(directory, '.ready'))).isFile()) return false;
    await fs.access(path.join(directory, 'server', 'dist', 'index.js'));
    await fs.access(path.join(directory, 'server', 'node_modules', 'fastify', 'package.json'));
    await fs.access(path.join(directory, 'web', 'dist', 'index.html'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function regularEntry(file) {
  const st = await fs.lstat(file);
  if (!st.isFile() && !st.isDirectory()) throw new Error('安装包内含有链接或特殊文件，请重新下载。');
  return true;
}

function installDependencies(npmCli, serverDir, cacheDir, signal, onOutput) {
  const env = {
    HOME: cacheDir, TMPDIR: cacheDir,
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    LANG: 'en_US.UTF-8',
  };
  const args = [npmCli, 'ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-progress',
    '--registry=https://registry.npmjs.org', '--userconfig', path.join(cacheDir, 'user-config'),
    '--globalconfig', path.join(cacheDir, 'global-config'),
    '--cache', cacheDir];
  return runChild(process.execPath, args, { cwd: serverDir, env, signal, onOutput }).catch(error => {
    signal.throwIfAborted();
    throw new Error('首次启动的依赖安装失败，请检查网络，再从菜单栏重启相册。', { cause: error });
  });
}

const readyMarker = 'lumina-runtime-v1';
async function trimVersions(root, installed) {
  const releases = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{40}-v[0-9.]+-[a-z0-9_]+$/.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (dir === installed || !(await isInstalled(dir))) continue;
    const ready = path.join(dir, '.ready');
    if (await fs.readFile(ready, 'utf8') !== readyMarker) continue;
    if ((await fs.readdir(dir)).some(name => !['.ready','server','web'].includes(name))) continue;
    releases.push({ dir, time: (await fs.stat(ready)).mtimeMs });
  }
  releases.sort((a,b) => b.time - a.time);
  // Keep the previous version for rollback, plus all recent installs. Never
  // prune unmarked, incomplete, legacy or user-modified runtime roots.
  for (const { dir, time } of releases.slice(1)) {
    if (Date.now() - time > 7 * 86400_000) await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function prepareBundledRuntime(projectDir, dataDir, { signal, onOutput }) {
  const commit = (await fs.readFile(path.join(projectDir, 'BUILD_COMMIT'), 'utf8')).trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('下载包的版本记录无效，请重新解压。');

  const runtimeRoot = path.join(dataDir, 'runtime');
  const installDir = path.join(runtimeRoot, `${commit}-${process.version}-${process.arch}`);
  await fs.mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(runtimeRoot)).isDirectory()) throw new Error('运行时目录不安全');
  if (await isInstalled(installDir)) {
    await trimVersions(runtimeRoot, installDir).catch(() => debugFallback('bundled-runtime.trimRuntime'));
    return installDir;
  }
  const stage = await fs.mkdtemp(path.join(runtimeRoot, '.install-'));
  try {
    await fs.cp(path.join(projectDir, 'server'), path.join(stage, 'server'), { recursive: true, filter: regularEntry });
    await fs.cp(path.join(projectDir, 'web'), path.join(stage, 'web'), { recursive: true, filter: regularEntry });
    signal.throwIfAborted();
    const cacheDir = path.join(stage, '.npm-cache');
    await fs.mkdir(cacheDir, {mode:0o700});
    const npmCli = path.resolve(projectDir, '..', 'npm', 'bin', 'npm-cli.js');
    const server = path.join(stage, 'server');
    await installDependencies(npmCli, server, cacheDir, signal, onOutput);
    // npm lifecycle scripts are disabled. Supply the signed build's local binary.
    const modules = path.join(server, 'node_modules');
    if (await fs.stat(path.join(modules, 'ffmpeg-static')).then(() => true, e => {
      if (e.code !== 'ENOENT') throw e;
      return false;
    })) {
      const binary = path.join(modules, 'ffmpeg-static', 'ffmpeg');
      await fs.copyFile(path.resolve(projectDir, '..', '..', 'Helpers', 'ffmpeg'), binary, fs.constants.COPYFILE_EXCL);
      await fs.chmod(binary, 0o755);
      await fs.chmod(path.join(modules, '@ffprobe-installer', 'darwin-arm64', 'ffprobe'), 0o755);
    }
    signal.throwIfAborted();
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.writeFile(path.join(stage, '.ready'), readyMarker, { flag: 'wx' });
    if (!(await isInstalled(stage))) throw new Error('首次启动的安装文件不完整');
    try {
      await fs.rename(stage, installDir);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      if (await isInstalled(installDir)) {
        await trimVersions(runtimeRoot, installDir).catch(() => debugFallback('bundled-runtime.trimRuntime'));
        return installDir;
      }
      const saved = path.join(runtimeRoot, '.incomplete-' + randomUUID());
      await fs.rename(installDir, saved);
      try { await fs.rename(stage, installDir); }
      catch (publishError) {
        await fs.rename(saved, installDir).catch(() => debugFallback('bundled-runtime.rollBackRuntime'));
        throw publishError;
      }
    }
    await trimVersions(runtimeRoot, installDir).catch(() => debugFallback('bundled-runtime.trimRuntime'));
    return installDir;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
