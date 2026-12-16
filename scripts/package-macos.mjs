import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDesktop } from './build-desktop.mjs';
import { MACOS_RELEASE_APP_BUNDLE_NAME as MACOS_APP_BUNDLE_NAME } from './desktop-paths.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const [nodeDistribution, destination = path.join(project, 'dist')] = process.argv.slice(2);
const minimumMacOS = '14.0';
const signIdentity = process.env.LUMINA_MACOS_SIGN_IDENTITY?.trim() || '-';
const notaryProfile = process.env.LUMINA_MACOS_NOTARY_PROFILE?.trim();

if (process.platform !== 'darwin' || process.arch !== 'arm64' || !nodeDistribution || process.argv.length > 4) {
  throw new Error('在 Apple Silicon Mac 上运行 npm run package:macos -- <Node.js 官方发行目录> [输出目录]');
}

const git = (args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
if (git(['status', '--porcelain'])) throw new Error('请从干净的 Git 提交构建发布包。');
const commit = git(['rev-parse', 'HEAD']);
const { version } = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('发布版本号无效。');
for (const component of ['server', 'web']) {
  const { version: componentVersion } = JSON.parse(fs.readFileSync(path.join(project, component, 'package.json'), 'utf8'));
  if (componentVersion !== version) throw new Error(`${component} 与桌面应用的版本号不一致。`);
}
if (notaryProfile && signIdentity === '-') throw new Error('Apple 公证需要 Developer ID Application 签名身份。');

const node = path.resolve(nodeDistribution, 'bin', 'node');
const npmCli = path.resolve(nodeDistribution, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const nodeVersion = execFileSync(node, ['--version'], { encoding: 'utf8' }).trim();
const nodeArch = execFileSync(node, ['-p', 'process.arch'], { encoding: 'utf8' }).trim();
if (!/^v24\.\d+\.\d+$/.test(nodeVersion) || nodeArch !== 'arm64') {
  throw new Error('请提供 Apple Silicon 版 Node.js 24 官方发行包。');
}
fs.accessSync(npmCli);

function copyFiles(paths, source, target) {
  for (const relative of paths) {
    const dest = path.join(target, relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(source, relative), dest);
  }
}

function keepRuntimeArchitecture(directory, platform, architecture) {
  for (const entry of fs.readdirSync(directory)) {
    if (entry !== platform) fs.rmSync(path.join(directory, entry), { recursive: true });
  }
  const platformDir = path.join(directory, platform);
  for (const entry of fs.readdirSync(platformDir)) {
    if (entry !== architecture) fs.rmSync(path.join(platformDir, entry), { recursive: true });
  }
}

function buildMediaTools() {
  const script = path.join(project, 'scripts', 'build-macos-media.sh');
  const key = createHash('sha256').update(fs.readFileSync(script)).digest('hex');
  const build = path.join(project, '.lumina-build');
  const output = path.join(build, `macos-media-${key}`);
  if (!fs.existsSync(output)) {
    fs.mkdirSync(build, { recursive: true });
    const stage = fs.mkdtempSync(path.join(build, 'media-stage-'));
    try {
      execFileSync('/bin/bash', [script, stage, path.join(build, 'macos-media-sources')], { stdio: 'inherit' });
      fs.renameSync(stage, output);
    } catch (error) {
      fs.rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  }
  return output;
}

function sign(target, { runtime = true, entitlements } = {}) {
  const args = ['--force', '--sign', signIdentity];
  args.push(signIdentity === '-' ? '--timestamp=none' : '--timestamp');
  if (runtime && signIdentity !== '-') args.push('--options', 'runtime');
  if (entitlements && signIdentity !== '-') args.push('--entitlements', entitlements);
  execFileSync('/usr/bin/codesign', [...args, target], { stdio: 'inherit' });
}

const machOMagic = new Set([0xcafebabe, 0xcafebabf, 0xcffaedfe, 0xcefaedfe, 0xfeedface, 0xfeedfacf]);

function signNativeDependencies(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      signNativeDependencies(filename);
    } else if (entry.isFile()) {
      const header = Buffer.alloc(4);
      const fd = fs.openSync(filename, 'r');
      try {
        if (fs.readSync(fd, header) !== 4 || !machOMagic.has(header.readUInt32BE())) continue;
      } finally {
        fs.closeSync(fd);
      }
      const architectures = execFileSync('/usr/bin/lipo', ['-archs', filename], { encoding: 'utf8' }).trim().split(/\s+/);
      if (!architectures.includes('arm64')) throw new Error(`运行依赖缺少 arm64: ${filename}`);
      sign(filename);
    }
  }
}

const archiveBase = `LuminaPhoto-v${version}-macos-arm64-min${minimumMacOS}`;
const output = path.resolve(destination, `${archiveBase}.dmg`);
if (fs.existsSync(output)) throw new Error(`目标下载包已存在: ${output}`);

const media = buildMediaTools();
execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: project, stdio: 'inherit' });
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-package-'));
try {
  const builder = path.join(stage, 'builder');
  copyFiles([
    'package.json', 'server/package.json', 'web/public/icon.svg',
    'desktop/macos/LuminaTray.swift', 'desktop/macos/DesktopUpdate.swift',
  ], project, builder);
  fs.symlinkSync(path.join(project, 'server', 'node_modules'), path.join(builder, 'server', 'node_modules'), 'dir');
  await buildDesktop({ projectDir: builder, force: true, macosDeploymentTarget: minimumMacOS, macosRelease: true });

  const archiveRoot = path.join(stage, 'image');
  fs.mkdirSync(archiveRoot);
  const bundle = path.join(archiveRoot, MACOS_APP_BUNDLE_NAME);
  fs.renameSync(path.join(builder, MACOS_APP_BUNDLE_NAME), bundle);
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  fs.unlinkSync(path.join(resources, 'config.json'));

  const helpers = path.join(contents, 'Helpers');
  fs.mkdirSync(helpers);
  fs.copyFileSync(node, path.join(helpers, 'node'));
  fs.chmodSync(path.join(helpers, 'node'), 0o755);
  sign(path.join(helpers, 'node'), {
    entitlements: path.join(project, 'desktop', 'macos', 'node-entitlements.plist'),
  });

  const app = path.join(resources, 'app');
  copyFiles([
    'server/package.json', 'server/package-lock.json', 'scripts/start.mjs',
    'scripts/autostart.mjs', 'scripts/build-desktop.mjs', 'scripts/check-runtime.mjs',
    'scripts/desktop-paths.mjs', 'server/src/services/windowsDataDirectory.mjs',
    'server/src/services/listenerAddress.mjs',
  ], project, app);
  fs.writeFileSync(path.join(app, 'BUILD_COMMIT'), `${commit}\n`);
  fs.cpSync(path.join(project, 'server', 'dist'), path.join(app, 'server', 'dist'), {
    recursive: true,
    filter: (name) => !name.endsWith('.map') && path.basename(name) !== '.lumina-build.json',
  });
  fs.cpSync(path.join(project, 'web', 'dist'), path.join(app, 'web', 'dist'), { recursive: true });

  const server = path.join(app, 'server');
  const nodeModules = path.join(server, 'node_modules');
  execFileSync(node, [
    npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
    '--registry=https://registry.npmjs.org',
    '--userconfig', path.join(stage, 'npm-userconfig'),
    '--globalconfig', path.join(stage, 'npm-globalconfig'),
  ], { cwd: server, stdio: 'inherit' });
  const ffmpeg = path.join(nodeModules, 'ffmpeg-static', 'ffmpeg');
  const ffprobeBin = path.join(nodeModules, 'ffprobe-static', 'bin');
  keepRuntimeArchitecture(ffprobeBin, 'darwin', 'arm64');
  const ffprobe = path.join(ffprobeBin, 'darwin', 'arm64', 'ffprobe');
  for (const [name, filename] of [['ffmpeg', ffmpeg], ['ffprobe', ffprobe]]) {
    fs.copyFileSync(path.join(media, 'bin', name), filename);
    fs.chmodSync(filename, 0o755);
    const license = execFileSync(filename, ['-hide_banner', '-L'], { encoding: 'utf8' });
    if (!license.includes('GNU General Public License') || /nonfree|not legally redistributable/i.test(license)) {
      throw new Error(`媒体工具的授权信息不适合公开分发: ${name}`);
    }
  }
  keepRuntimeArchitecture(path.join(nodeModules, 'onnxruntime-node', 'bin', 'napi-v6'), 'darwin', 'arm64');
  for (const dependency of ['bare-buffer', 'bare-fs', 'bare-path', 'bare-url']) {
    const prebuilds = path.join(nodeModules, dependency, 'prebuilds');
    for (const entry of fs.readdirSync(prebuilds)) {
      if (entry !== 'darwin-arm64') fs.rmSync(path.join(prebuilds, entry), { recursive: true });
    }
  }
  fs.rmSync(path.join(nodeModules, '@fastify', 'static', 'test'), { recursive: true, force: true });
  fs.rmSync(path.join(nodeModules, '.bin'), { recursive: true, force: true });
  signNativeDependencies(nodeModules);
  execFileSync(path.join(helpers, 'node'), ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
    db.close();
    require('sharp');
    require('onnxruntime-node');
    const { execFileSync } = require('node:child_process');
    execFileSync(require('ffmpeg-static'), ['-version']);
    execFileSync(require('ffprobe-static').path, ['-version']);
  `], { cwd: server, stdio: 'inherit' });

  const licenses = path.join(resources, 'Licenses');
  fs.mkdirSync(licenses);
  fs.copyFileSync(path.join(project, 'LICENSE'), path.join(licenses, 'LuminaPhoto.txt'));
  fs.copyFileSync(path.resolve(nodeDistribution, 'LICENSE'), path.join(licenses, 'Node.js.txt'));
  fs.copyFileSync(path.join(project, 'desktop', 'macos', 'licenses', 'ThumbHash.txt'), path.join(licenses, 'ThumbHash.txt'));
  fs.cpSync(path.join(media, 'licenses'), licenses, { recursive: true });
  fs.cpSync(path.join(media, 'sources'), path.join(archiveRoot, 'FFmpeg and x264 Source'), { recursive: true });
  for (const dependency of ['react', 'react-dom', 'scheduler', 'lucide-react', '@noble/hashes', 'tailwindcss', 'vite']) {
    const filename = dependency === 'vite' ? 'LICENSE.md' : 'LICENSE';
    const source = path.join(project, 'web', 'node_modules', dependency, filename);
    fs.copyFileSync(source, path.join(licenses, `${dependency.replace('/', '-')}.txt`));
  }
  fs.symlinkSync('/Applications', path.join(archiveRoot, 'Applications'));
  fs.writeFileSync(path.join(archiveRoot, '安装与升级.txt'), [
    `Lumina Photo v${version} · Apple Silicon · macOS ${minimumMacOS}+`,
    '',
    '首次安装',
    '将相册拖入「应用程序」，再从「应用程序」打开。基础相册功能可以离线启动，AI 模型按需下载。首次本机登录请按页面提示使用数据目录中的 .owner-access 文件。',
    '',
    '覆盖升级',
    '先从旧版菜单栏安全退出，保留一份旧 App，再将新 App 复制到旧 App 的原位置。',
    '继续使用原数据目录。如果旧版配置了 LUMINA_DATA_DIR，请沿用该路径。原片和开机启动设置保存在 App 外部。',
    '新版首次打开旧数据库时会在数据目录的 backups 下保存升级前的完整快照。',
    '',
    '检查更新',
    '打开菜单栏图标，选择「检查更新…」，从 GitHub Releases 下载适用版本。',
    '',
    `构建提交 ${commit}`,
    `随包提供 Node.js ${nodeVersion}，发行源码 https://nodejs.org/dist/${nodeVersion}/`,
    `第三方依赖许可见 App 的 Contents/Resources/Licenses 和各依赖目录。`,
    '镜像中的 FFmpeg and x264 Source 文件夹提供随包媒体工具的对应源码和构建脚本。',
    '',
  ].join('\n'));

  sign(bundle);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' });
  const dmg = path.join(stage, `${archiveBase}.dmg`);
  execFileSync('/usr/bin/hdiutil', [
    'create', '-format', 'UDZO', '-fs', 'HFS+', '-volname', 'Lumina Photo', '-srcfolder', archiveRoot, dmg,
  ], { stdio: 'inherit' });
  if (signIdentity !== '-') sign(dmg, { runtime: false });
  if (notaryProfile) {
    const profile = ['--keychain-profile', notaryProfile];
    const submit = JSON.parse(execFileSync('/usr/bin/xcrun', [
      'notarytool', 'submit', dmg, ...profile, '--output-format', 'json',
    ], { encoding: 'utf8' }));
    console.log(`Apple 公证已提交: ${submit.id}`);
    const result = JSON.parse(execFileSync('/usr/bin/xcrun', [
      'notarytool', 'wait', submit.id, ...profile, '--output-format', 'json', '--timeout', '20m',
    ], { encoding: 'utf8' }));
    if (result.status !== 'Accepted') {
      execFileSync('/usr/bin/xcrun', ['notarytool', 'log', submit.id, ...profile], { stdio: 'inherit' });
      throw new Error(`Apple 公证未通过: ${result.status}`);
    }
    console.log(`Apple 公证已通过: ${submit.id}`);
    execFileSync('/usr/bin/xcrun', ['stapler', 'staple', dmg], { stdio: 'inherit' });
    execFileSync('/usr/bin/xcrun', ['stapler', 'validate', dmg], { stdio: 'inherit' });
  }
  execFileSync('/usr/bin/hdiutil', ['verify', dmg], { stdio: 'inherit' });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(dmg, output, fs.constants.COPYFILE_EXCL);
  console.log(output);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
