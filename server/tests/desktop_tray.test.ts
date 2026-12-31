import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';
import {
  buildLinuxAutostartDesktop,
  buildMacosPlist,
  desktopExecEscape,
  getAutostartPath,
  isAutostartEnabled,
  LINUX_AUTOSTART_NAME,
  MACOS_LAUNCH_LABEL,
  refreshAutostartLauncher,
  setAutostartEnabled,
  xmlEscape,
} from '../../scripts/autostart.mjs';
import {
  buildInfoPlist,
  buildLinuxLauncherDesktop,
  findMacosSwiftc,
  getMacosDevBundlePath,
  MACOS_APP_BUNDLE_NAME,
} from '../../scripts/build-desktop.mjs';

import { reusableRuntimeUrl } from '../src/services/listenerAddress.mjs';

it('reopens only the saved listener address or the configured public HTTPS origin', (t) => {
  for (const [host, url] of [
    ['192.0.2.7', 'http://192.0.2.7:3840/'], ['::1', 'http://[::1]:3840/'],
    ['0.0.0.0', 'http://127.0.0.1:3840/'], ['::', 'http://[::1]:3840/'],
  ]) {
    const saved = { host, port: 3840, openUrl: 'http://localhost:3840' };
    assert.equal(reusableRuntimeUrl(saved, undefined), url);
    assert.equal(reusableRuntimeUrl({ ...saved, localUrl: url }, undefined), url);
    assert.equal(reusableRuntimeUrl({ ...saved, publicUrl: 'https://photos.example' }, 'https://photos.example/'), 'https://photos.example/');
  }
  t.mock.method(os, 'networkInterfaces', () => ({ wired: [{ address: '192.0.2.7', family: 'IPv4' }] }));
  const wildcard = { host: '0.0.0.0', port: 3840, openUrl: 'https://192.0.2.7:3840/' };
  assert.equal(reusableRuntimeUrl(wildcard, undefined), wildcard.openUrl);
  assert.equal(reusableRuntimeUrl({ ...wildcard, host: '::' }, undefined), null);
  assert.equal(reusableRuntimeUrl({ ...wildcard, openUrl: 'https://192.0.2.9:3840/' }, undefined), null);
  t.mock.method(os, 'hostname', () => 'Studio.local');
  const mdnsUrl = 'https://studio.local:3840';
  const advertised = { ...wildcard, openUrl: mdnsUrl, mdnsUrl };
  assert.equal(reusableRuntimeUrl(advertised, undefined), mdnsUrl + '/');
  assert.equal(reusableRuntimeUrl({ ...advertised, host: '192.0.2.7' }, undefined), null);
});

const PROJECT_DIR = path.resolve(
  fileURLToPath(new URL('../../', import.meta.url)),
);

const projectVersion = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8')).version;

it('keeps the app, server, web and lockfile versions in sync', () => {
  assert.match(projectVersion, /^\d+\.\d+\.\d+$/);
  for (const project of ['server', 'web']) {
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, project, file), 'utf8'));
    const lock = read('package-lock.json');
    assert.equal(read('package.json').version, projectVersion, project);
    assert.equal(lock.version, projectVersion, project);
    assert.equal(lock.packages[''].version, projectVersion, project);
  }
});

function copyFixtureProject(destination: string): void {
  for (const relative of [
    'package.json', 'index.ts', 'shared', 'mobile/nas/transferSigning.mjs',
    'start-mac.command', 'scripts', 'desktop/macos', 'desktop/linux',
    'server/package.json', 'server/package-lock.json', 'server/tsconfig.json', 'server/src',
    'web/package.json', 'web/package-lock.json', 'web/tsconfig.json', 'web/vite.config.ts',
    'web/index.html', 'web/src', 'web/public',
  ]) {
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(PROJECT_DIR, relative), target, { recursive: true });
  }
  // Vite writes into node_modules/.vite-temp. Only dependency packages and binaries are shared.
  for (const project of ['server', 'web']) {
    const source = path.join(PROJECT_DIR, project, 'node_modules');
    const target = path.join(destination, project, 'node_modules');
    fs.mkdirSync(target);
    for (const entry of fs.readdirSync(source)) {
      if (entry.startsWith('.') && entry !== '.bin') continue;
      fs.symlinkSync(path.join(source, entry), path.join(target, entry), 'junction');
    }
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 15000,
  stepMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined && val !== false) {
      return val;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function fetchOwnerInfo(dataDir: string, port: number) {
  return fetch(`http://127.0.0.1:${port}/api/system/info`, {
    headers: { 'x-lumina-local-owner': fs.readFileSync(path.join(dataDir, '.owner-access'), 'utf8').trim() },
  });
}

// The disposable project must compile both bundles on its first launch.
// Budget that phase separately and fail immediately on supervisor errors.
const buildBudgetMs = 180_000;
const startupBudgetMs = 60_000;
function waitForTrayReady(child: ChildProcess, lines: readline.Interface, startupMs = startupBudgetMs) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let timer: NodeJS.Timeout;
    let phase = '';
    function cleanup() {
      clearTimeout(timer);
      lines.off('line', onLine);
      child.off('exit', onExit);
      child.off('error', fail);
    }
    function fail(error: Error) { cleanup(); reject(error); }
    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      fail(new Error(`Supervisor exited during ${phase} (${signal ?? code})`));
    }
    function startPhase(next: string, budget: number) {
      if (phase === next) return;
      phase = next;
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`Tray ${phase} exceeded ${budget}ms`)), budget);
    }
    function onLine(line: string) {
      try {
        const state = JSON.parse(line) as Record<string, unknown>;
        if (state.status === 'running') { cleanup(); resolve(state); }
        else if (state.status === 'error') fail(new Error(String(state.error || 'Tray startup failed')));
        else if (state.status === 'building') startPhase('build', buildBudgetMs);
        else if (state.status === 'starting') startPhase('startup', startupMs);
      } catch (err) { fail(err as Error); }
    }
    startPhase('startup', startupMs);
    child.once('error', fail);
    child.once('exit', onExit);
    lines.on('line', onLine);
  });
}

const debugFallback = debuglog('lumina');

function terminateChildIfAlive(child: ChildProcess | number | null | undefined): void {
  if (!child) return;
  try {
    if (typeof child === 'number') {
      if (Number.isSafeInteger(child) && child > 0) process.kill(child, 'SIGKILL');
    } else if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  } catch (error) {
    // An exit between checking and signalling is normal. Keep cleaning up the other children.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') debugFallback('desktop-tray.cleanupChild');
  }
}

describe('Desktop Tray, App Launcher & Launch-at-Login', () => {
  let tmpRoot: string;
  let tempHome: string;
  let fixtureDir: string;
  let startScript: string;
  let releaseAgent: string;
  const releaseAgentContent = '<plist><dict><key>Label</key><string>com.lumina.photo</string></dict></plist>';
  const spawned: ChildProcess[] = [];

  function fixtureEnv(dataDir: string, port?: number): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('LUMINA_')) delete env[key];
    }
    return {
      ...env,
      HOME: tempHome,
      CFFIXED_USER_HOME: tempHome,
      XDG_CONFIG_HOME: path.join(tempHome, '.config'),
      XDG_CACHE_HOME: path.join(tempHome, '.cache'),
      CLANG_MODULE_CACHE_PATH: path.join(tmpRoot, 'swift-module-cache'),
      npm_config_cache: path.join(tmpRoot, 'npm-cache'),
      LUMINA_DATA_DIR: dataDir,
      HOST: '127.0.0.1',
      PORT: String(port ?? 0),
      NODE_ENV: 'test',
    };
  }

  before(async () => {
    tmpRoot = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-tray-test-')));
    tempHome = path.join(tmpRoot, 'home');
    fixtureDir = path.join(tmpRoot, 'fixture');
    copyFixtureProject(fixtureDir);
    startScript = path.join(fixtureDir, 'scripts', 'start.mjs');
    releaseAgent = path.join(tempHome, 'Library', 'LaunchAgents', 'com.lumina.photo.plist');
    await fsPromises.mkdir(path.dirname(releaseAgent), { recursive: true });
    await fsPromises.writeFile(releaseAgent, releaseAgentContent);
  });

  after(async () => {
    for (const c of spawned) {
      terminateChildIfAlive(c);
    }
    try {
      assert.equal(fs.readFileSync(releaseAgent, 'utf8'), releaseAgentContent);
    } finally {
      await fsPromises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('escapes XML and FreeDesktop Exec args properly', () => {
    assert.equal(xmlEscape(`a & b <c> "d" 'e'`), 'a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;');
    assert.equal(desktopExecEscape('/usr/bin/node'), '/usr/bin/node');
    assert.equal(
      desktopExecEscape('/opt/my folder/node%1'),
      '"/opt/my folder/node%%1"',
    );
    assert.equal(desktopExecEscape(`quote"here$var`), `"quote\\\\"here\\\\$var"`);
  });

  it('builds and toggles macOS LaunchAgent and Linux autostart desktop entries cleanly in isolated HOME', () => {
    const macPlist = buildMacosPlist({
      appBundlePath: '/Users/demo/Applications/自己用的一个相册.app',
      projectDir: fixtureDir,
      nodePath: '/custom/node/bin/node',
      dataDir: '/tmp/custom-data',
    });
    assert.match(macPlist, new RegExp(`<string>${MACOS_LAUNCH_LABEL}</string>`));
    assert.match(macPlist, /Contents\/MacOS\/LuminaTray<\/string>/);
    assert.match(macPlist, /<string>--no-open<\/string>/);
    assert.match(macPlist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(macPlist, /<key>KeepAlive<\/key>\s*<false\/>/);
    assert.match(macPlist, /\/custom\/node\/bin/);

    const macFallbackPlist = buildMacosPlist({
      appBundlePath: null,
      projectDir: fixtureDir,
      nodePath: '/custom/node/bin/node',
      dataDir: '/tmp/custom-data',
    });
    assert.match(macFallbackPlist, /\/custom\/node\/bin\/node<\/string>/);
    assert.match(macFallbackPlist, /scripts\/start\.mjs<\/string>/);
    assert.match(macFallbackPlist, /<string>--no-open<\/string>/);

    const linuxData = path.join(tmpRoot, 'linux data');
    const linuxDesktop = buildLinuxAutostartDesktop({
      dataDir: linuxData,
      projectDir: '/home/user/my photos',
      nodePath: '/usr/local/bin/node',
      iconPath: '/home/user/my photos/desktop/assets/app-icon.png',
    });
    assert.match(linuxDesktop, /X-GNOME-Autostart-enabled=true/);
    assert.ok(linuxDesktop.includes(desktopExecEscape(`LUMINA_DATA_DIR=${linuxData}`)));
    assert.match(linuxDesktop, / \/usr\/local\/bin\/node "\/home\/user\/my photos\/scripts\/start\.mjs" --no-open --daemon-log/);

    // macOS isolated toggle cycle
    assert.equal(isAutostartEnabled({ platform: 'darwin', homeDir: tempHome }), false);
    const macOn = setAutostartEnabled(true, {
      platform: 'darwin',
      homeDir: tempHome,
      appBundlePath: null,
      projectDir: fixtureDir,
      dataDir: path.join(tmpRoot, 'mac-data'),
      runLaunchctl: false,
    });
    assert.equal(macOn.supported, true);
    assert.equal(macOn.enabled, true);
    assert.equal(isAutostartEnabled({ platform: 'darwin', homeDir: tempHome }), true);
    const plistPath = getAutostartPath({ platform: 'darwin', homeDir: tempHome });
    assert.equal(plistPath, path.join(path.dirname(releaseAgent), 'com.lumina.photo.dev.plist'));
    assert.ok(plistPath && fs.existsSync(plistPath));
    const macOff = setAutostartEnabled(false, {
      platform: 'darwin',
      homeDir: tempHome,
      runLaunchctl: false,
    });
    assert.equal(macOff.enabled, false);
    assert.equal(isAutostartEnabled({ platform: 'darwin', homeDir: tempHome }), false);

    // Linux isolated toggle cycle
    assert.equal(isAutostartEnabled({ platform: 'linux', homeDir: tempHome }), false);
    const linOn = setAutostartEnabled(true, {
      platform: 'linux',
      homeDir: tempHome,
      projectDir: fixtureDir,
    });
    assert.equal(linOn.enabled, true);
    assert.equal(isAutostartEnabled({ platform: 'linux', homeDir: tempHome }), true);
    const linOff = setAutostartEnabled(false, {
      platform: 'linux',
      homeDir: tempHome,
    });
    assert.equal(linOff.enabled, false);
    assert.equal(isAutostartEnabled({ platform: 'linux', homeDir: tempHome }), false);

    // Info.plist & Linux .desktop generator sanity
    const infoPlist = buildInfoPlist(projectVersion);
    assert.match(infoPlist, /<key>LSUIElement<\/key>\s*<true\/>/);
    assert.match(infoPlist, /<key>CFBundleIdentifier<\/key>\s*<string>com\.lumina\.photo\.dev<\/string>/);
    const launcher = buildLinuxLauncherDesktop({ projectDir: '/opt/photo dir' });
    assert.match(launcher, /--open-on-ready --daemon-log/);
  });

  it('keeps the macOS download bundle and its login entry separate from the development launcher', () => {
    const infoPlist = buildInfoPlist(projectVersion, '14.0', true);
    assert.match(infoPlist, /<key>CFBundleIdentifier<\/key>\s*<string>com\.lumina\.photo<\/string>/);
    assert.match(infoPlist, /<key>LSMinimumSystemVersion<\/key>\s*<string>14\.0<\/string>/);
    const options = { platform: 'darwin', homeDir: tempHome, macosRelease: true };
    assert.equal(getAutostartPath(options), releaseAgent);
    assert.equal(isAutostartEnabled(options), true);
    const releasePlist = buildMacosPlist({ macosRelease: true });
    assert.match(releasePlist, /<key>Label<\/key>\s*<string>com\.lumina\.photo<\/string>/);
    assert.equal(getAutostartPath({ platform: 'darwin', homeDir: tempHome }),
      path.join(path.dirname(releaseAgent), 'com.lumina.photo.dev.plist'));
  });

  it('reads and writes the same Linux autostart entry with a custom XDG configuration directory', (t) => {
    t.mock.method(os, 'homedir', () => tempHome);
    const previousConfig = process.env.XDG_CONFIG_HOME;
    const xdgConfig = path.join(tmpRoot, 'xdg');
    process.env.XDG_CONFIG_HOME = xdgConfig;
    try {
      const options = { platform: 'linux', projectDir: fixtureDir, dataDir: path.join(tmpRoot, 'xdg-data') };
      const expected = path.join(xdgConfig, 'autostart', 'lumina-photo.desktop');
      assert.equal(getAutostartPath(options), expected);
      assert.equal(setAutostartEnabled(true, options).path, expected);
      assert.equal(isAutostartEnabled(options), true);
      assert.equal(setAutostartEnabled(false, options).path, expected);
      assert.equal(isAutostartEnabled(options), false);
    } finally {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfig;
    }
  });

  it('refreshes installed launcher paths while preserving both login service profiles', () => {
    const projectDir = path.join(tmpRoot, 'new project & photos');
    const oldProjectDir = path.join(tmpRoot, 'old project');
    const nodePath = path.join(tmpRoot, 'new node', 'bin', 'node');
    const oldNodePath = path.join(tmpRoot, 'old node', 'bin', 'node');
    const dataDir = path.join(tmpRoot, 'external photo data');
    const appBundlePath = path.join(tmpRoot, 'new Applications', MACOS_APP_BUNDLE_NAME);
    const trayPath = path.join(appBundlePath, 'Contents', 'MacOS', 'LuminaTray');
    fs.mkdirSync(path.dirname(trayPath), { recursive: true });
    fs.writeFileSync(trayPath, 'fixture');
    const settings = {
      HOST: '0.0.0.0',
      PORT: '9443',
      LUMINA_TLS_CERT: path.join(tmpRoot, 'cert "name" & 100%.pem'),
      LUMINA_TLS_KEY: path.join(tmpRoot, 'private key.pem'),
      LUMINA_PUBLIC_ORIGIN: 'https://photos.example.test:9443',
      LUMINA_TRUSTED_GALLERY_ORIGINS: 'https://photos.local:9443,https://192.0.2.7:9443',
      LUMINA_TRUST_PROXY: '1',
      LUMINA_TRUSTED_PROXY_IPS: '192.0.2.1,192.0.2.2',
      LUMINA_AUTO_BACKUP_INTERVAL_HOURS: '1',
      LUMINA_AUTO_BACKUP_KEEP: '12',
      LUMINA_TRASH_DIR: path.join(tmpRoot,'trash & recovered'),
      LUMINA_SCAN_INTERVAL_MIN: '30',
      LUMINA_SCAN_CONCURRENCY: '3',
      LUMINA_AI_QUIET_HOURS: '01:00-07:00',
      LUMINA_AI_THROTTLE_MS: '125',
      LUMINA_LG_CACHE_MB: '12288',
      LUMINA_VIDEO_HWACCEL: 'auto',
      LUMINA_VAAPI_DEVICE: '/dev/dri/renderD129',
    };
    const previous: Array<[string, string | undefined]> = Object.entries(settings).map(([key]) => [key, process.env[key]]);
    const common = { homeDir: tempHome, runLaunchctl: false };
    try {
      Object.assign(process.env, settings);
      const macOptions = { ...common, platform: 'darwin' };
      const linuxOptions = { ...common, platform: 'linux' };
      const oldPaths = { projectDir: oldProjectDir, nodePath: oldNodePath, dataDir };
      const mac = setAutostartEnabled(true, { ...macOptions, ...oldPaths, appBundlePath: null }).path!;
      const linux = setAutostartEnabled(true, { ...linuxOptions, ...oldPaths }).path!;
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(mac).mode & 0o777, 0o600);
        assert.equal(fs.statSync(linux).mode & 0o777, 0o600);
      }
      fs.appendFileSync(linux, 'X-User-Setting=Keep this\n');

      for (const key of Object.keys(settings)) delete process.env[key];
      process.env.PORT = '3840';
      assert.equal(refreshAutostartLauncher({ ...macOptions, projectDir, nodePath, appBundlePath }), true);
      assert.equal(refreshAutostartLauncher({ ...linuxOptions, projectDir, nodePath }), true);

      const plist = fs.readFileSync(mac, 'utf8');
      const desktop = fs.readFileSync(linux, 'utf8');
      assert.ok(plist.includes(`<string>${xmlEscape(projectDir)}</string>`));
      assert.ok(plist.includes(`<string>${xmlEscape(trayPath)}</string>`));
      assert.ok(!plist.includes('/scripts/start.mjs'));
      assert.ok(plist.includes(`<string>${xmlEscape(path.join(dataDir, 'logs', 'launchd.log'))}</string>`));
      assert.ok(plist.includes(`<key>PATH</key>\n    <string>${xmlEscape(path.dirname(nodePath))}:`));
      assert.ok(plist.includes(`:${xmlEscape(path.dirname(oldNodePath))}:`));
      assert.ok(desktop.includes(`Path=${projectDir}`));
      assert.ok(desktop.includes(`Icon=${path.join(projectDir, 'desktop', 'assets', 'app-icon.png')}`));
      assert.ok(desktop.includes(desktopExecEscape(nodePath)));
      assert.ok(desktop.includes(desktopExecEscape(path.join(projectDir, 'scripts', 'start.mjs'))));
      assert.ok(desktop.includes('X-User-Setting=Keep this'));
      assert.ok(!desktop.includes(oldProjectDir));
      for (const [key, value] of Object.entries({ ...settings, LUMINA_DATA_DIR: dataDir })) {
        assert.ok(plist.includes(`<key>${key}</key>\n    <string>${xmlEscape(value)}</string>`));
        assert.ok(desktop.includes(desktopExecEscape(`${key}=${value}`)));
      }
      if (process.platform === 'darwin') {
        execFileSync('/usr/bin/plutil', ['-lint', mac], { stdio: 'pipe' });
      }
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(mac).mode & 0o777, 0o600);
        assert.equal(fs.statSync(linux).mode & 0o777, 0o600);
      }
      assert.equal(isAutostartEnabled(macOptions), true);
      assert.equal(isAutostartEnabled(linuxOptions), true);
      assert.equal(setAutostartEnabled(false, macOptions).enabled, false);
      assert.equal(refreshAutostartLauncher({ ...macOptions, projectDir, nodePath, appBundlePath }), false);

      const disabled = desktop + 'Hidden=true\n';
      fs.writeFileSync(linux, disabled);
      assert.equal(refreshAutostartLauncher({ ...linuxOptions, projectDir, nodePath }), false);
      assert.equal(fs.readFileSync(linux, 'utf8'), disabled);
      assert.equal(setAutostartEnabled(false, linuxOptions).enabled, false);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('supervises server over --managed-by-tray JSON-Lines IPC (start, autostart toggle, restart, single-instance, quit)', {
    skip: process.platform !== 'darwin' && process.platform !== 'linux',
  }, async () => {
    const dataDir = path.join(tmpRoot, 'ipc-data');
    const configDir = path.join(tmpRoot, 'ipc-config');
    const autostartPath = process.platform === 'linux'
      ? path.join(configDir, 'autostart', LINUX_AUTOSTART_NAME)
      : getAutostartPath({ homeDir: tempHome });
    assert.ok(autostartPath);
    const port = await getFreePort();

    const child = spawn(
      process.execPath,
      [startScript, '--managed-by-tray', '--no-open'],
      {
        cwd: fixtureDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...fixtureEnv(dataDir, port), XDG_CONFIG_HOME: configDir },
      },
    );
    spawned.push(child);

    const messages: Array<Record<string, unknown>> = [];
    const stderrChunks: string[] = [];
    child.stderr?.on('data', (c) => stderrChunks.push(c.toString('utf8')));

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      messages.push(parsed);
    });

    const running1 = await waitForTrayReady(child, rl);
    assert.equal(running1.port, port);
    assert.equal(running1.localUrl, `http://127.0.0.1:${port}`);
    assert.equal(running1.autostart, false);
    assert.equal(running1.trayLoginAvailable, false);
    const stderr = stderrChunks.join('').replace(
      /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n(?:\(Use \x60node --trace-warnings \.\.\.\x60 to show where the warning was created\)\r?\n)?/gm,
      '',
    );
    assert.equal(stderr, '');

    const infoRes1 = await fetchOwnerInfo(dataDir, port);
    assert.equal(infoRes1.status, 200);
    const infoJson1 = (await infoRes1.json()) as { dataDir: string };
    assert.equal(infoJson1.dataDir, dataDir);

    // Toggle the autostart file in the isolated configuration directory.
    child.stdin!.write(`${JSON.stringify({ action: 'toggleAutostart' })}\n`);
    const autoOnMsg = await waitFor(() =>
      messages.find((m) => m.autostart === true),
    );
    assert.equal(autoOnMsg.autostart, true);
    assert.equal(fs.existsSync(autostartPath), true);

    child.stdin!.write(`${JSON.stringify({ action: 'toggleAutostart' })}\n`);
    const autoOffMsg = await waitFor(() => {
      const idx = messages.findIndex((m) => m.autostart === true);
      return idx >= 0
        ? messages.slice(idx + 1).find((m) => m.autostart === false)
        : null;
    });
    assert.equal(autoOffMsg.autostart, false);
    assert.equal(fs.existsSync(autostartPath), false);

    // A public browser URL and a new HOST setting must not replace the saved bind address.
    const runtimePath = path.join(dataDir, 'tray-runtime.json');
    const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    const publicOrigin = 'https://photos.example.test:9443';
    fs.writeFileSync(runtimePath, JSON.stringify({
      ...runtime,
      localUrl: null,
      openUrl: publicOrigin,
      publicUrl: publicOrigin,
    }));
    const dupMessages: Array<Record<string, unknown>> = [];
    const dup = spawn(
      process.execPath,
      [startScript, '--managed-by-tray', '--no-open'],
      {
        cwd: fixtureDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...fixtureEnv(dataDir, port),
          HOST: '::1',
          LUMINA_PUBLIC_ORIGIN: publicOrigin,
          LUMINA_SKIP_BUILD: '1',
        },
      },
    );
    spawned.push(dup);
    const dupRl = readline.createInterface({ input: dup.stdout! });
    dupRl.on('line', (l) => dupMessages.push(JSON.parse(l) as Record<string, unknown>));
    const dupExitCode = await new Promise<number | null>((resolve) =>
      dup.once('exit', (code) => resolve(code)),
    );
    assert.equal(dupExitCode, 0);
    assert.deepEqual(dupMessages.find((m) => m.type === 'alreadyRunning'), {
      type: 'alreadyRunning',
      url: publicOrigin + '/',
    });

    // Restart via IPC
    const restarted = waitForTrayReady(child, rl, 20_000);
    child.stdin!.write(`${JSON.stringify({ action: 'restart' })}\n`);
    const running2 = await restarted;
    assert.equal(running2.port, port);
    const infoRes2 = await fetchOwnerInfo(dataDir, port);
    assert.equal(infoRes2.status, 200);

    // Quit cleanly via IPC
    child.stdin!.write(`${JSON.stringify({ action: 'quit' })}\n`);
    const exitCode = await new Promise<number | null>((resolve) =>
      child.once('exit', (code) => resolve(code)),
    );
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'tray-runtime.json')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'server.log')), true);
  });

  it('confines the local login code to a requested clipboard write and hides the entry after setting a password', {
    skip: process.platform !== 'darwin' && process.platform !== 'linux',
  }, async () => {
    const dataDir = path.join(tmpRoot, 'tray-login-data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const db = new DatabaseSync(path.join(dataDir, 'lumina.db'));
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
    db.close();
    const port = await getFreePort();
    // A disposable copy has no access to any real clipboard. Send the synthetic code
    // directly to the loopback login form, keeping it out of IPC assertions and files.
    const isolated = path.join(fixtureDir, 'scripts', 'test-tray-login.mjs');
    const source = fs.readFileSync(startScript, 'utf8');
    const clipboard = source.slice(source.indexOf('function copyTextToClipboard('), source.indexOf('\n}', source.indexOf('function copyTextToClipboard(')) + 2);
    assert.ok(clipboard.includes('pbcopy') && clipboard.includes('wl-copy'));
    fs.writeFileSync(isolated, source.replace(clipboard, `function copyTextToClipboard(code) {
      const url = 'http://127.0.0.1:' + process.env.PORT + '/api/auth/';
      const post = (route, payload, headers = {}) => fetch(url + route, { method: 'POST',
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
      void post('login', { passcode: code }).then(res => {
        if (!res.ok) throw new Error('login failed');
        return post('passcode', { newPasscode: 'fixture-admin-only' }, {
          cookie: res.headers.getSetCookie().map(s => s.split(';')[0]).join('; '),
          'x-lumina-session-proof': res.headers.get('x-lumina-session-proof')
        });
      }).then(res => { if (!res.ok) throw new Error('setup failed'); });
      return true;
    }`));
    const child = spawn(process.execPath, [isolated, '--managed-by-tray', '--no-open'], {
      cwd: fixtureDir, stdio: ['pipe', 'pipe', 'pipe'], env: fixtureEnv(dataDir, port),
    });
    spawned.push(child);
    const states: Record<string, unknown>[] = [];
    const output = readline.createInterface({ input: child.stdout! });
    output.on('line', line => states.push(JSON.parse(line)));
    child.stderr!.resume();
    const running = await waitForTrayReady(child, output);
    assert.equal(running.trayLoginAvailable, true);
    assert.equal(states.some(s => 'trayLoginCopied' in s), false);
    child.stdin!.write(JSON.stringify({ action: 'copyTrayLogin' }) + '\n');
    await waitFor(() => states.find(s => s.trayLoginCopied === true));
    await waitFor(() => states.find(s => s.status === 'running' && s.trayLoginAvailable === false));
    assert.ok(!/lumina-[0-9a-f]{48}/.test(JSON.stringify(states)));
    const status = await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    assert.equal((await status.json() as { hasPasscode: boolean }).hasPasscode, true);
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
    child.stdin!.write(JSON.stringify({ action: 'quit' }) + '\n');
    assert.equal(await exited, 0);
  });

  it('starts headless with --no-tray and shuts down cleanly on SIGTERM', async () => {
    const dataDir = path.join(tmpRoot, 'headless-data');
    const port = await getFreePort();
    const webEntry = path.join(fixtureDir, 'web/dist/index.html');
    const serverEntry = path.join(fixtureDir, 'server/dist/index.js');
    fs.mkdirSync(path.dirname(webEntry), {recursive:true});
    fs.mkdirSync(path.dirname(serverEntry), {recursive:true});
    if (!fs.existsSync(serverEntry)) fs.writeFileSync(serverEntry, 'process.exit(1)');
    fs.writeFileSync(webEntry, '<!-- stale build fixture -->');

    const child = spawn(process.execPath, [startScript, '--no-tray', '--no-open'], {
      cwd: fixtureDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...fixtureEnv(dataDir, port), NODE_ENV: 'production' },
    });
    spawned.push(child);

    child.stdout!.resume();
    child.stderr!.resume();
    await waitFor(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Headless launcher exited before readiness (${child.signalCode ?? child.exitCode})`);
      }
      return fs.existsSync(path.join(dataDir, 'tray-runtime.json'));
    }, buildBudgetMs + startupBudgetMs);

    const res = await fetchOwnerInfo(dataDir, port);
    assert.equal(res.status, 200);
    assert.ok(!fs.readFileSync(webEntry, 'utf8').includes('stale build fixture'));

    child.kill('SIGTERM');
    const exitCode = await new Promise<number | null>((resolve) =>
      child.once('exit', (code) => resolve(code)),
    );
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'tray-runtime.json')), false);
  });

  it('validates Linux tray helper syntax and clean headless exit code 75', () => {
    let pythonBin = '';
    for (const candidate of [
      '/usr/bin/python3',
      '/usr/local/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    ]) {
      if (fs.existsSync(candidate)) {
        pythonBin = candidate;
        break;
      }
    }
    if (!pythonBin) {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        const p = path.join(dir, 'python3');
        if (fs.existsSync(p)) {
          pythonBin = p;
          break;
        }
      }
    }
    if (!pythonBin) return;

    const linuxTrayScript = path.join(fixtureDir, 'desktop', 'linux', 'lumina-tray.py');
    const pycOut = path.join(tmpRoot, 'lumina-tray.pyc');
    execFileSync(
      pythonBin,
      [
        '-B',
        '-c',
        'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)',
        linuxTrayScript,
        pycOut,
      ],
      { stdio: 'pipe' },
    );
    assert.equal(fs.existsSync(pycOut), true);

    const headlessProc = spawn(pythonBin, [linuxTrayScript, '--check'], {
      env: {
        ...fixtureEnv(path.join(tmpRoot, 'linux-tray-data')),
        DISPLAY: '',
        WAYLAND_DISPLAY: '',
      },
      stdio: 'ignore',
    });
    return new Promise<void>((resolve, reject) => {
      headlessProc.once('exit', (code) => {
        try {
          assert.equal(code, 75);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
  });

  it('uses a compatible Node after a higher-priority installation fails the Finder launcher check', {
    skip: process.platform !== 'darwin',
  }, () => {
    const launcherHome = path.join(tmpRoot, 'Finder home');
    const trace = path.join(launcherHome, 'node-calls');
    for (const [version, name, exit] of [['v25.0.0', 'first', 1], ['v24.9.0', 'older', 0], ['v24.10.0', 'second', 0]]) {
      const bin = path.join(launcherHome, '.nvm', 'versions', 'node', String(version), 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'node'), [
        '#!/bin/bash',
        `printf '%s\\n' "${name}:${'$'}{1##*/}" >> "$LUMINA_LAUNCHER_TEST_LOG"`,
        `exit ${exit}`,
        '',
      ].join('\n'), { mode: 0o700 });
    }
    execFileSync('/bin/bash', [path.join(fixtureDir, 'start-mac.command'), '--no-open'], {
      cwd: fixtureDir,
      env: {
        ...fixtureEnv(path.join(tmpRoot, 'finder-data')),
        HOME: launcherHome,
        LUMINA_LAUNCHER_TEST_LOG: trace,
      },
      stdio: 'pipe',
    });
    assert.equal(fs.readFileSync(trace, 'utf8'), [
      'first:check-runtime.mjs',
      'second:check-runtime.mjs',
      'second:build.mjs',
      'second:start.mjs',
      '',
    ].join('\n'));
  });

  it('builds and reuses the development launcher without replacing the release app', async () => {
    const releaseContents = path.join(fixtureDir, '自己用的一个相册.app', 'Contents');
    const releaseBinary = path.join(releaseContents, 'MacOS', 'LuminaTray');
    const releaseCommit = path.join(releaseContents, 'Resources', 'app', 'BUILD_COMMIT');
    fs.mkdirSync(path.dirname(releaseBinary), { recursive: true });
    fs.mkdirSync(path.dirname(releaseCommit), { recursive: true });
    fs.writeFileSync(releaseBinary, 'original release launcher');
    fs.writeFileSync(releaseCommit, 'original release commit');

    const env = fixtureEnv(path.join(tmpRoot, 'desktop-data'));
    const buildIfNeeded = (): { skipped: boolean; built: boolean } => {
      const output = execFileSync(process.execPath, ['--input-type=module', '--eval',
        "import { buildDesktop } from './scripts/build-desktop.mjs'; console.log(JSON.stringify(await buildDesktop({ ifNeeded: true })));",
      ], { cwd: fixtureDir, env, encoding: 'utf8' });
      return JSON.parse(output);
    };
    const builtMacApp = Boolean(findMacosSwiftc());
    if (builtMacApp) {
      const applicationsDir = path.join(tempHome, 'Applications');
      const installedRelease = path.join(applicationsDir, '自己用的一个相册.app');
      fs.cpSync(path.dirname(releaseContents), installedRelease, { recursive: true });
      execFileSync(process.execPath, [path.join(fixtureDir, 'scripts', 'install-desktop.mjs')], {
        cwd: fixtureDir, env, stdio: 'pipe',
      });
      const installedDev = path.join(applicationsDir, '自己用的一个相册（开发版）.app');
      const installedPlist = fs.readFileSync(path.join(installedDev, 'Contents', 'Info.plist'), 'utf8');
      assert.match(installedPlist, /<key>CFBundleIdentifier<\/key>\s*<string>com\.lumina\.photo\.dev<\/string>/);
      assert.equal(installedPlist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1], projectVersion);
      assert.equal(installedPlist.match(/<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1], projectVersion);
      assert.equal(fs.readFileSync(path.join(installedRelease, 'Contents', 'MacOS', 'LuminaTray'), 'utf8'),
        'original release launcher');
      assert.equal(fs.readFileSync(path.join(installedRelease, 'Contents', 'Resources', 'app', 'BUILD_COMMIT'), 'utf8'),
        'original release commit');
    } else {
      assert.equal(buildIfNeeded().built, true);
    }
    const trayIcon = path.join(fixtureDir, 'desktop', 'assets', 'tray-icon.png');
    assert.ok(fs.existsSync(trayIcon));
    assert.ok(fs.existsSync(path.join(fixtureDir, 'desktop', 'assets', 'app-icon.png')));
    assert.equal(buildIfNeeded().skipped, true);

    const appDir = getMacosDevBundlePath(fixtureDir);
    assert.equal(appDir, path.join(fixtureDir, 'dist', 'desktop-dev', '自己用的一个相册（开发版）.app'));
    const cfgPath = path.join(appDir, 'Contents', 'Resources', 'config.json');
    // Missing development output must trigger a rebuild even with a release app present.
    const requiredOutput = builtMacApp ? cfgPath : trayIcon;
    fs.unlinkSync(requiredOutput);
    assert.equal(buildIfNeeded().built, true);
    assert.ok(fs.existsSync(requiredOutput));
    assert.equal(fs.readFileSync(releaseBinary, 'utf8'), 'original release launcher');
    assert.equal(fs.readFileSync(releaseCommit, 'utf8'), 'original release commit');

    if (!builtMacApp) {
      return;
    }

    const binPath = path.join(appDir, 'Contents', 'MacOS', 'LuminaTray');
    const plistPath = path.join(appDir, 'Contents', 'Info.plist');
    const icnsPath = path.join(appDir, 'Contents', 'Resources', 'AppIcon.icns');

    assert.equal(fs.existsSync(binPath), true);
    assert.equal(fs.existsSync(icnsPath), true);
    assert.equal(fs.existsSync(cfgPath), true);

    const plistContent = fs.readFileSync(plistPath, 'utf8');
    assert.match(plistContent, /<key>LSUIElement<\/key>\s*<true\/>/);
    assert.match(plistContent, /<key>CFBundleIdentifier<\/key>\s*<string>com\.lumina\.photo\.dev<\/string>/);
    assert.match(plistContent, /<key>LSMinimumSystemVersion<\/key>\s*<string>12\.0<\/string>/);
    fs.writeFileSync(plistPath, plistContent.replace('com.lumina.photo.dev', 'com.lumina.photo'));
    assert.equal(buildIfNeeded().built, true, 'a release bundle ID must invalidate the development cache');
    assert.equal(fs.readFileSync(plistPath, 'utf8'), plistContent);

    const cfgJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      projectDir: string;
      nodePath: string;
    };
    assert.equal(cfgJson.projectDir, fixtureDir);
    assert.ok(fs.existsSync(cfgJson.nodePath));

    const trayProc = spawn(binPath, ['--ipc', '--no-open'], {
      cwd: fixtureDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    spawned.push(trayProc);

    trayProc.stdin!.write(
      `${JSON.stringify({
        type: 'state',
        status: 'running',
        port: 3840,
        openUrl: 'http://localhost:3840',
        localUrl: 'http://localhost:3840',
        autostart: false,
      })}\n`,
    );
    trayProc.stdin!.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    trayProc.stdin!.end();

    const exitCode = await waitFor(
      () =>
        trayProc.exitCode !== null || trayProc.signalCode !== null
          ? { code: trayProc.exitCode, signal: trayProc.signalCode }
          : null,
      8000,
    );
    assert.equal(exitCode.code, 0);
  });

  it('terminates an in-flight build child on SIGTERM and enforces 0600 supervisor log permissions', async () => {
    const miniProj = path.join(tmpRoot, 'build-abort-proj');
    const miniDataDir = path.join(tmpRoot, 'build-abort-data');
    const markerFile = path.join(tmpRoot, 'build-abort.pid');
    for (const rel of [
      'package.json',
      'scripts/start.mjs',
      'scripts/check-runtime.mjs',
      'scripts/run-child.mjs',
      'scripts/autostart.mjs',
      'scripts/build-desktop.mjs',
      'scripts/desktop-paths.mjs',
      'scripts/bundled-runtime.mjs',
      'server/src/services/listenerAddress.mjs', 'server/src/services/allowedRoots.mjs',
      'server/src/services/windowsDataDirectory.mjs',
    ]) {
      const dst = path.join(miniProj, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(fixtureDir, rel), dst);
    }
    fs.writeFileSync(
      path.join(miniProj, 'scripts', 'build.mjs'),
      `import fs from 'node:fs';\n` +
        `fs.writeFileSync(${JSON.stringify(markerFile)}, String(process.pid));\n` +
        `setInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const supProc = spawn(
      process.execPath,
      [path.join(miniProj, 'scripts', 'start.mjs'), '--no-tray', '--no-open'],
      {
        cwd: miniProj,
        env: fixtureEnv(miniDataDir),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    spawned.push(supProc);

    let buildPid = 0;
    try {
      const pidText = await waitFor(
        () => (fs.existsSync(markerFile) ? fs.readFileSync(markerFile, 'utf8').trim() || null : null),
        8000,
        50,
      );
      buildPid = Number(pidText);
      assert.ok(Number.isInteger(buildPid) && buildPid > 0);

      supProc.kill('SIGTERM');
      const exitStatus = await waitFor(
        () =>
          supProc.exitCode !== null || supProc.signalCode !== null
            ? { code: supProc.exitCode, signal: supProc.signalCode }
            : null,
        8000,
        50,
      );
      assert.equal(exitStatus.code, 0);

      const buildGone = await waitFor(() => {
        try {
          process.kill(buildPid, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }, 3000, 50);
      assert.equal(buildGone, true);
      // A confirmed exit releases this PID for reuse by unrelated processes.
      buildPid = 0;

      if (process.platform !== 'win32') {
        const logStat = fs.statSync(path.join(miniDataDir, 'logs', 'server.log'));
        assert.equal(logStat.mode & 0o777, 0o600);
      }
    } finally {
      terminateChildIfAlive(buildPid);
    }
  });

  it('builds consistent Linux tray menu specs across states and tolerates non-dict lanAddresses', () => {
    let pythonBin: string | null = null;
    for (const candidate of [
      '/usr/bin/python3',
      '/usr/local/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    ]) {
      if (fs.existsSync(candidate)) {
        pythonBin = candidate;
        break;
      }
    }
    if (!pythonBin) return;

    const linuxTrayScript = path.join(fixtureDir, 'desktop', 'linux', 'lumina-tray.py');
    const out = execFileSync(
      pythonBin,
      [
        '-B',
        '-c',
        `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('lumina_tray', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
s = mod.TrayState()
starting = mod.build_menu_spec(s)
assert starting[0] == ('disabled', '◐ 正在启动相册服务...')
assert any(item[0] == 'action' and item[2] == 'open' and item[4] is False for item in starting)
assert ('action', '软件更新…', 'updates', None, False) in starting
for status in ('starting', 'building', 'restarting'):
    s.status=status
    assert ('action', '重启服务', 'restart', None, False) in mod.build_menu_spec(s)
s.apply({
  'status': 'running',
  'port': 3840,
  'openUrl': 'http://127.0.0.1:3840',
  'localUrl': 'http://127.0.0.1:3840',
  'publicUrl': 'https://photos.example',
  'lanUrl': 'http://192.168.1.5:3840',
  'tailscaleUrl': 'http://100.64.0.1:3840',
  'lanAddresses': ['malformed-entry'],
  'dataDir': '/tmp/data',
  'autostart': True,
})
running = mod.build_menu_spec(s)
assert ('action', '软件更新…', 'updates', None, True) in running
assert ('action', '重启服务', 'restart', None, True) in running
assert running[0] == ('disabled', '● 自己用的一个相册 · 运行中 (端口 3840)')
assert any(item[0] == 'copy' and '192.168.1.5:3840' in item[1] for item in running)
assert any(item[0] == 'check' and item[3] is True for item in running)
s.apply({'status': 'error', 'error': 'x' * 90})
err_spec = mod.build_menu_spec(s)
assert err_spec[1][1].startswith('  原因: ') and err_spec[1][1].endswith('...')
print('OK')`,
        linuxTrayScript,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(out.trim(), 'OK');
  });
});
