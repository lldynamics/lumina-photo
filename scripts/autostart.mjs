import { galleryOrigin, validateTransferEndpoint } from '../server/src/services/listenerAddress.mjs';
import { parseAllowedRoots } from '../server/src/services/allowedRoots.mjs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACOS_DEV_BUNDLE_IDENTIFIER, MACOS_RELEASE_BUNDLE_IDENTIFIER, resolveMacosTrayBundle } from './desktop-paths.mjs';

export { MACOS_APP_BUNDLE_NAME } from './desktop-paths.mjs';
export const MACOS_LAUNCH_LABEL = MACOS_DEV_BUNDLE_IDENTIFIER;
export const LINUX_AUTOSTART_NAME = 'lumina-photo.desktop';

function macosLaunchLabel(macosRelease) {
  return macosRelease ? MACOS_RELEASE_BUNDLE_IDENTIFIER : MACOS_LAUNCH_LABEL;
}

const DEFAULT_PROJECT_DIR = path.resolve(
  fileURLToPath(new URL('../', import.meta.url)),
);

export function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function desktopExecEscape(arg) {
  const s = String(arg);
  assertDesktopValue(s);
  if (s.length === 0) return '""';
  const fieldSafe = s.replace(/%/g, '%%');
  if (/[\s"'\\><~|&;$*?()`#]/.test(s) || fieldSafe !== s) {
    const escaped = fieldSafe
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')
      .replace(/`/g, '\\`');
    return sanitizeDesktopScalar(`"${escaped}"`);
  }
  return fieldSafe;
}

function assertDesktopValue(value) {
  if (/[\0\r\n]/.test(value)) throw new Error('桌面启动项不能包含换行或空字符');
}

// The key file parser consumes one escape layer before parsing Exec tokens.
export function sanitizeDesktopScalar(value) {
  const text = String(value ?? '');
  assertDesktopValue(text);
  return text.replace(/\\/g, '\\\\').replace(/\t/g, '\\t');
}

function decodeDesktopScalar(text) {
  return text.replace(/\\([\\st])/g, (_, ch) => ch === 't' ? '\t' : ch === 's' ? ' ' : ch);
}

export function getAutostartPath(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();

  if (platform === 'darwin') {
    return path.join(
      homeDir,
      'Library',
      'LaunchAgents',
      `${macosLaunchLabel(options.macosRelease)}.plist`,
    );
  }

  if (platform === 'linux') {
    const xdgConfig =
      !options.homeDir && process.env.XDG_CONFIG_HOME
        ? process.env.XDG_CONFIG_HOME
        : path.join(homeDir, '.config');
    return path.join(xdgConfig, 'autostart', LINUX_AUTOSTART_NAME);
  }

  return null;
}

export function isAutostartEnabled(options = {}) {
  const platform = options.platform ?? process.platform;
  const targetPath = getAutostartPath(options);
  if (!targetPath || !fs.existsSync(targetPath)) return false;

  if (platform === 'linux') {
    try {
      const content = fs.readFileSync(targetPath, 'utf8');
      if (/^\s*Hidden\s*=\s*true\s*$/im.test(content)) return false;
      if (/^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(content)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

function serviceEnvironment(projectDir) {
  const keys = ['PORT', 'HOST', 'LUMINA_TLS_CERT', 'LUMINA_TLS_KEY', 'LUMINA_PUBLIC_ORIGIN', 'LUMINA_TRUSTED_GALLERY_ORIGINS',
    'LUMINA_ALLOWED_ROOTS', 'LUMINA_TRUST_PROXY', 'LUMINA_TRUSTED_PROXY_IPS', 'LUMINA_PROXY_IP_HEADER', 'LUMINA_ALLOW_INSECURE_LAN', 'LUMINA_CORS_ORIGINS',
    'LUMINA_AUTO_BACKUP_INTERVAL_HOURS', 'LUMINA_AUTO_BACKUP_KEEP', 'LUMINA_TRASH_DIR', 'LUMINA_TRASH_RETENTION_DAYS',
    'LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS', 'LUMINA_AUTO_SNAPSHOT_KEEP',
    'LUMINA_LOG_LEVEL', 'LUMINA_LOG_FORMAT', 'LUMINA_TRANSFER_ENDPOINT',
    'LUMINA_SCAN_INTERVAL_MIN', 'LUMINA_SCAN_CONCURRENCY', 'LUMINA_AI_QUIET_HOURS', 'LUMINA_AI_THROTTLE_MS',
    'LUMINA_LG_CACHE_MB', 'LUMINA_VIDEO_HWACCEL', 'LUMINA_VAAPI_DEVICE', 'LUMINA_PERF_INTERVAL_MS'];
  return keys.filter(key => process.env[key]).map(key => {
    const value = process.env[key];
    // Keep credentials out of both the launch file and the Linux command line.
    if (key === 'LUMINA_PUBLIC_ORIGIN') return [key, galleryOrigin(value.trim(), key)];
    if (key === 'LUMINA_TRUSTED_GALLERY_ORIGINS') {
      const origins = value.split(',').map(item => item.trim()).filter(Boolean).map(item => galleryOrigin(item, key));
      return [key, [...new Set(origins)].join(',')];
    }
    if (key === 'LUMINA_TRANSFER_ENDPOINT') {
      const endpoint = validateTransferEndpoint(value);
      if (!endpoint) throw new Error('LUMINA_TRANSFER_ENDPOINT 需要不含登录凭据、查询参数和片段的 HTTPS 地址');
      return [key, endpoint];
    }
    if (key === 'LUMINA_ALLOWED_ROOTS') {
      const roots = parseAllowedRoots(value, projectDir);
      return [key, roots.length ? JSON.stringify(roots) : ''];
    }
    const isPath = ['LUMINA_TLS_CERT', 'LUMINA_TLS_KEY', 'LUMINA_TRASH_DIR', 'LUMINA_VAAPI_DEVICE'].includes(key);
    return [key, isPath ? path.resolve(projectDir, value) : value];
  });
}

function macosLauncherArguments(projectDir, nodePath, appBundlePath) {
  return appBundlePath
    ? [path.join(appBundlePath, 'Contents', 'MacOS', 'LuminaTray')]
    : [nodePath, path.join(projectDir, 'scripts', 'start.mjs')];
}

/**
 * @param {{ appBundlePath?: string | null, macosRelease?: boolean, projectDir?: string, nodePath?: string, dataDir?: string }} [options]
 */
export function buildMacosPlist({
  appBundlePath = null,
  macosRelease = false,
  projectDir = DEFAULT_PROJECT_DIR,
  nodePath = process.execPath,
  dataDir,
} = {}) {
  const resolvedProjectDir = path.resolve(projectDir || DEFAULT_PROJECT_DIR);
  const resolvedNodePath = nodePath || process.execPath;
  const resolvedDataDir = path.resolve(
    dataDir ||
      process.env.LUMINA_DATA_DIR ||
      path.join(os.homedir(), '.lumina-photo'),
  );

  const programArgs = [...macosLauncherArguments(resolvedProjectDir, resolvedNodePath, appBundlePath), '--no-open'];

  const pathParts = Array.from(
    new Set(
      [
        path.dirname(resolvedNodePath),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ].filter(Boolean),
    ),
  );

  const logPath = path.join(resolvedDataDir, 'logs', 'launchd.log');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(macosLaunchLabel(macosRelease))}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArgs.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(resolvedProjectDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(pathParts.join(':'))}</string>`,
    '    <key>LUMINA_DATA_DIR</key>',
    `    <string>${xmlEscape(resolvedDataDir)}</string>`,
    ...serviceEnvironment(resolvedProjectDir).flatMap(([key, value]) => [
      `    <key>${key}</key>`, `    <string>${xmlEscape(value)}</string>`,
    ]),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * @param {{ projectDir?: string, nodePath?: string, iconPath?: string, dataDir?: string }} [options]
 */
export function buildLinuxAutostartDesktop({
  projectDir = DEFAULT_PROJECT_DIR,
  nodePath = process.execPath,
  iconPath,
  dataDir,
} = {}) {
  const resolvedProjectDir = path.resolve(projectDir || DEFAULT_PROJECT_DIR);
  const resolvedNodePath = nodePath || process.execPath;
  const resolvedIconPath =
    iconPath ??
    path.join(resolvedProjectDir, 'desktop', 'assets', 'app-icon.png');
  const startScript = path.join(resolvedProjectDir, 'scripts', 'start.mjs');
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : process.env.LUMINA_DATA_DIR ? path.resolve(process.env.LUMINA_DATA_DIR) : null;

  const variables = serviceEnvironment(resolvedProjectDir);
  if (resolvedDataDir) variables.unshift(['LUMINA_DATA_DIR', resolvedDataDir]);
  const envPrefix = variables.length ? ['env', ...variables.map(([key, value]) =>
    desktopExecEscape(`${key}=${value}`))] : [];

  const execLine = [
    ...envPrefix,
    desktopExecEscape(resolvedNodePath),
    desktopExecEscape(startScript),
    '--no-open',
    '--daemon-log',
  ].join(' ');

  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=自己用的一个相册',
    'GenericName=本地隐私相册',
    'Comment=开机自动启动本地隐私相册并在系统托盘显示',
    `Exec=${execLine}`,
    `Path=${sanitizeDesktopScalar(resolvedProjectDir)}`,
    `Icon=${sanitizeDesktopScalar(resolvedIconPath)}`,
    'Terminal=false',
    'Categories=Graphics;Photography;',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function writeAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = filePath + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(tmpPath, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, {force: true});
    throw error;
  }
}

function refreshMacosLauncher(content, projectDir, nodePath, appBundlePath) {
  const launcherPattern = /(^[ \t]*<key>ProgramArguments<\/key>\s*<array>\s*)<string>([^<]+)<\/string>(?:\s*<string>([^<]+\/scripts\/start\.mjs)<\/string>)?/m;
  const workingDirectoryPattern = /(^[ \t]*<key>WorkingDirectory<\/key>\s*)<string>[^<]*<\/string>/m;
  const envPathPattern = /(^[ \t]*<key>PATH<\/key>\s*)<string>([^<]*)<\/string>/m;
  const previous = content.match(launcherPattern);
  if (!previous || (!previous[2].endsWith('/Contents/MacOS/LuminaTray') && !previous[3]) ||
    !workingDirectoryPattern.test(content)) {
    throw new Error('现有开机启动配置的启动路径无法识别，已保留原文件');
  }
  const launcher = macosLauncherArguments(projectDir, nodePath, appBundlePath)
    .map(arg => `<string>${xmlEscape(arg)}</string>`).join('\n    ');
  let next = content
    .replace(launcherPattern, (_, prefix) => prefix + launcher)
    .replace(workingDirectoryPattern, (_, prefix) => `${prefix}<string>${xmlEscape(projectDir)}</string>`);
  const nodeDir = path.dirname(nodePath);
  if (nodeDir && envPathPattern.test(next)) {
    next = next.replace(envPathPattern, (_, prefix, existingPath) => {
      const parts = existingPath.split(':').filter(Boolean);
      const escapedNodeDir = xmlEscape(nodeDir);
      const merged = [escapedNodeDir, ...parts.filter(p => p !== escapedNodeDir)];
      return `${prefix}<string>${merged.join(':')}</string>`;
    });
  }
  return next;
}

function refreshLinuxLauncher(content, projectDir, nodePath, iconPath) {
  const execPattern = /^Exec=([^\r\n]*)/m;
  const oldExec = decodeDesktopScalar(content.match(execPattern)?.[1] ?? '');
  const args = [...oldExec.matchAll(/"(?:\\.|[^"\\])*"|[^"\s]+/g)];
  let programIndex = 0;
  if (args[0]?.[0] === 'env') {
    programIndex = 1;
    while (/^"?[A-Za-z_]\w*=/.test(args[programIndex]?.[0] ?? '')) programIndex++;
  }
  const executable = args[programIndex];
  const startupScript = args[programIndex + 1];
  const oldProject = decodeDesktopScalar(content.match(/^Path=([^\r\n]*)/m)?.[1] ?? '');
  if (!executable || !startupScript || !/\/scripts\/start\.mjs"?$/.test(startupScript[0]) || !oldProject) {
    throw new Error('现有开机启动配置的启动路径无法识别，已保留原文件');
  }
  const previousLauncherEnd = startupScript.index + startupScript[0].length;
  const launcher = [
    desktopExecEscape(nodePath),
    desktopExecEscape(path.join(projectDir, 'scripts', 'start.mjs')),
  ].join(' ');
  const exec = sanitizeDesktopScalar(oldExec.slice(0, executable.index)) + launcher +
    sanitizeDesktopScalar(oldExec.slice(previousLauncherEnd));
  return content
    .replace(execPattern, () => 'Exec=' + exec)
    .replace(/^Path=[^\r\n]*/m, () => 'Path=' + sanitizeDesktopScalar(projectDir))
    .replace(/^Icon=([^\r\n]*)/m, (line, oldIcon) => {
      const generatedIcon = path.join(oldProject, 'desktop', 'assets', 'app-icon.png');
      return decodeDesktopScalar(oldIcon) === generatedIcon
        ? 'Icon=' + sanitizeDesktopScalar(iconPath ?? path.join(projectDir, 'desktop', 'assets', 'app-icon.png'))
        : line;
    });
}

export function refreshAutostartLauncher(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const targetPath = getAutostartPath(options);
  if (!targetPath || !isAutostartEnabled(options)) return false;

  const projectDir = path.resolve(options.projectDir || DEFAULT_PROJECT_DIR);
  const nodePath = options.nodePath || process.execPath;
  const content = fs.readFileSync(targetPath, 'utf8');
  // Reinstall changes launcher paths. Keep the environment, log paths and any user settings.
  const refreshed = platform === 'darwin'
    ? refreshMacosLauncher(content, projectDir, nodePath, resolveMacosTrayBundle({ projectDir, homeDir, appBundlePath: options.appBundlePath }))
    : refreshLinuxLauncher(content, projectDir, nodePath, options.iconPath);
  if (refreshed !== content || (fs.lstatSync(targetPath).mode & 0o777) !== 0o600) writeAtomic(targetPath, refreshed);
  return true;
}

export function setAutostartEnabled(enabled, options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const targetPath = getAutostartPath(options);

  if (!targetPath) {
    return { supported: false, enabled: false, path: null };
  }

  if (!enabled) {
    fs.rmSync(targetPath, { force: true });
    return { supported: true, enabled: false, path: targetPath };
  }

  const projectDir = path.resolve(options.projectDir || DEFAULT_PROJECT_DIR);
  const nodePath = options.nodePath || process.execPath;
  const dataDir = path.resolve(
    options.dataDir ||
      process.env.LUMINA_DATA_DIR ||
      path.join(homeDir, '.lumina-photo'),
  );

  if (platform === 'darwin') {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true, mode: 0o700 });
    const appBundlePath = resolveMacosTrayBundle({ projectDir, homeDir, appBundlePath: options.appBundlePath });
    const plist = buildMacosPlist({
      appBundlePath,
      macosRelease: options.macosRelease,
      projectDir,
      nodePath,
      dataDir,
    });
    writeAtomic(targetPath, plist, 0o600);

    const shouldRunLaunchctl =
      options.runLaunchctl ??
      (!options.homeDir && process.env.NODE_ENV !== 'test');
    if (shouldRunLaunchctl && typeof process.getuid === 'function') {
      spawnSync(
        'launchctl',
        ['enable', `gui/${process.getuid()}/${macosLaunchLabel(options.macosRelease)}`],
        { stdio: 'ignore' },
      );
    }

    return { supported: true, enabled: true, path: targetPath };
  }

  if (platform === 'linux') {
    const content = buildLinuxAutostartDesktop({
      projectDir,
      nodePath,
      iconPath: options.iconPath,
      dataDir: options.dataDir,
    });
    writeAtomic(targetPath, content, 0o600);
    return { supported: true, enabled: true, path: targetPath };
  }

  return { supported: false, enabled: false, path: null };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url))
) {
  const cmd = process.argv[2] ?? 'status';
  if (cmd === 'status') {
    const enabled = isAutostartEnabled();
    const p = getAutostartPath();
    console.log(JSON.stringify({ enabled, path: p }));
  } else if (cmd === 'enable') {
    console.log(JSON.stringify(setAutostartEnabled(true)));
  } else if (cmd === 'disable') {
    console.log(JSON.stringify(setAutostartEnabled(false)));
  } else {
    console.error('用法: node scripts/autostart.mjs [status|enable|disable]');
    process.exit(1);
  }
}
