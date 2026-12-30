import { debuglog } from 'node:util';
import { browserAddressForListener, reusableRuntimeUrl } from '../server/src/services/listenerAddress.mjs';
import { assertPrivateWindowsDataDirectory } from '../server/src/services/windowsDataDirectory.mjs';
import crypto from 'node:crypto';
import { fork, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isAutostartEnabled, setAutostartEnabled } from './autostart.mjs';
import { buildDesktop, findExecutableInPath, findMacosSwiftc } from './build-desktop.mjs';
import { requireSupportedRuntime } from './check-runtime.mjs';
import { resolveMacosTrayBundle } from './desktop-paths.mjs';
import { prepareBundledRuntime } from './bundled-runtime.mjs';

const debugFallback = debuglog('lumina');

const PROJECT_DIR = path.resolve(
  fileURLToPath(new URL('../', import.meta.url)),
);
const SERVER_ENTRY = path.join(PROJECT_DIR, 'server', 'dist', 'index.js');
const WEB_INDEX = path.join(PROJECT_DIR, 'web', 'dist', 'index.html');
const BUILD_SCRIPT = path.join(PROJECT_DIR, 'scripts', 'build.mjs');
const LINUX_TRAY_SCRIPT = path.join(
  PROJECT_DIR,
  'desktop',
  'linux',
  'lumina-tray.py',
);
const TRAY_ICON_PNG = path.join(
  PROJECT_DIR,
  'desktop',
  'assets',
  'tray-icon.png',
);

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const SERVER_STOP_TIMEOUT_MS = 60_000;
const windowsRoot = process.env.SystemRoot || 'C:\\Windows';
const windowsSystem = (...names) => path.join(windowsRoot, 'System32', ...names);
// A terminal or tray can disappear between a writable check and the write.
process.stderr.on('error', () => {});
let onOutputLost;
process.stdout.on('error', () => onOutputLost?.());

function parseArgs(argv) {
  let managedByTray = false;
  let openOnReady =
    process.env.LUMINA_OPEN_ON_READY === '1' ||
    process.env.LUMINA_OPEN_ON_READY === 'true';
  let noOpen = false;
  let noTray = false;
  let daemonLog = false;
  let appBundlePath;
  let bundledRuntime = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--managed-by-tray') {
      managedByTray = true;
    } else if (arg === '--open-on-ready') {
      openOnReady = true;
    } else if (arg === '--no-open') {
      noOpen = true;
    } else if (arg === '--no-tray') {
      noTray = true;
    } else if (arg === '--daemon-log') {
      daemonLog = true;
    } else if (arg === '--bundled-runtime') {
      bundledRuntime = true;
    } else if (arg === '--app-bundle-path' && i + 1 < argv.length) {
      appBundlePath = argv[++i];
    }
  }

  return {
    managedByTray,
    openOnReady: openOnReady && !noOpen,
    noOpen,
    noTray,
    daemonLog,
    appBundlePath,
    bundledRuntime,
  };
}

function getConfiguredDataDir() {
  return path.resolve(
    process.env.LUMINA_DATA_DIR || path.join(os.homedir(), '.lumina-photo'),
  );
}

function getConfiguredPort() {
  const raw = process.env.PORT;
  if (raw === undefined || raw === '') return 3840;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3840;
}

function getConfiguredHost() {
  return process.env.HOST || '127.0.0.1';
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function normalizeHost(host) {
  return typeof host === 'string' ? host.trim().replace(/^\[|\]$/g, '').toLowerCase() : '';
}

function canConnectTcp(host, port, timeoutMs = 450) {
  const raw = normalizeHost(host);
  const trySingle = (connectHost) =>
    new Promise((resolve) => {
      const sock = net.connect({ host: connectHost, port });
      const done = (ok) => {
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });

  const primary = browserAddressForListener(raw) ?? raw;
  return trySingle(primary);
}

function rotateLogIfNeeded(logPath) {
  try {
    const st = fs.statSync(logPath);
    if (st.size >= MAX_LOG_BYTES) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
  } catch {
    // ignore missing or locked log
    debugFallback('start.rotateLog');
  }
}

function spawnDetached(cmd, args, options = {}) {
  try {
    const child = spawn(cmd, args, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      ...options,
    });
    child.on('error', () => {
      // ignore opener errors
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function openExternalTarget(target) {
  let url;
  try { url = new URL(target); } catch { return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
  if (process.platform === 'win32') {
    spawnDetached(windowsSystem('WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      'Start-Process -FilePath $env:LUMINA_OPEN_TARGET',
    ], { env: { ...process.env, LUMINA_OPEN_TARGET: url.href } });
  } else openDesktopItem(url.href);
}

function openDesktopItem(target) {
  if (process.platform === 'darwin') spawnDetached('/usr/bin/open', ['--', target]);
  else if (process.platform === 'linux') spawnDetached('xdg-open', [target]);
  else if (process.platform === 'win32') spawnDetached(path.join(windowsRoot, 'explorer.exe'), [target]);
}

function copyTextToClipboard(text) {
  if (!text) return false;
  if (process.platform === 'darwin') {
    const res = spawnSync('/usr/bin/pbcopy', [], {
      input: text,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 2000,
    });
    if (res.status === 0) return true;
  } else if (process.platform === 'linux') {
    const candidates = [
      ['wl-copy', []],
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']],
    ];
    for (const [cmd, args] of candidates) {
      if (!findExecutableInPath(cmd)) continue;
      const res = spawnSync(cmd, args, {
        input: text,
        encoding: 'utf8',
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 2000,
      });
      if (res.status === 0) return true;
    }
  } else if (process.platform === 'win32') {
    return spawnSync(windowsSystem('clip.exe'), [], {
      windowsHide: true,
      input: text,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 2000,
    }).status === 0;
  }
  return false;
}

function checkRuntimeAlreadyRunning(runtimePath) {
  let fd;
  try {
    fd = fs.openSync(runtimePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 16 * 1024 ||
        (process.platform !== 'win32' && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0))) return null;
    const info = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!info || !isPidAlive(info.supervisorPid) || !isPidAlive(info.serverPid)) return null;
    return info;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function resolveRuntimeProbeHost(info, configuredHost) {
  const recordedHost = normalizeHost(info.host);
  // Browser URLs may point to a reverse proxy. Probe the service's saved bind address.
  return recordedHost === 'localhost' || net.isIP(recordedHost) ? recordedHost : configuredHost;
}

function getDefaultDataDirRealPath() {
  const defaultPath = path.join(os.homedir(), '.lumina-photo');
  try {
    return fs.realpathSync.native(defaultPath);
  } catch {
    return path.resolve(defaultPath);
  }
}

function ensurePrivateDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync.native(dataDir);
  if (process.platform === 'win32') {
    assertPrivateWindowsDataDirectory(realDir);
    return realDir;
  }
  const defaultRealDir = getDefaultDataDirRealPath();
  const fd = fs.openSync(realDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (st.uid === process.getuid() && (st.mode & 0o077) !== 0 &&
        realDir === defaultRealDir) {
      fs.fchmodSync(fd, st.mode & 0o700);
    } else if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      throw new Error('数据目录必须归当前用户所有，且仅允许该用户访问。请检查 LUMINA_DATA_DIR 的所有者和权限（0700）。');
    }
  } finally {
    fs.closeSync(fd);
  }
  return realDir;
}

function forceKillChildTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      // ignore and fall back to direct kill
      debugFallback('start.killProcessGroup');
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    debugFallback('start.killChild');
  }
}

function requestGracefulServerStop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    if (child.connected) {
      try {
        child.disconnect();
        return;
      } catch {
        // fall through to force kill if IPC channel is already broken
        debugFallback('start.requestStop');
      }
    }
    forceKillChildTree(child);
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    debugFallback('start.stopChild');
  }
}

async function waitForChildExit(child, timeoutMs, { force = true } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!force) return finish();
      forceKillChildTree(child);
      setTimeout(finish, 300);
    }, timeoutMs);
    child.once('exit', finish);
  });
}

async function main() {
  const DatabaseSync = await requireSupportedRuntime();
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = ensurePrivateDataDir(getConfiguredDataDir());
  const autostartOptions = { dataDir, macosRelease: opts.bundledRuntime };
  const logsDir = path.join(dataDir, 'logs');
  const logFile = path.join(logsDir, 'server.log');
  const runtimeFile = path.join(dataDir, 'tray-runtime.json');
  const requestedPort = getConfiguredPort();
  const configuredHost = getConfiguredHost();

  // The server's own lock is acquired too late to serialize two tray launches:
  // they could both start installing packages or building before either is ready.
  const supervisorLock = new DatabaseSync(path.join(dataDir, '.supervisor-lock.sqlite'));
  try {
    supervisorLock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    supervisorLock.close();
    if (error.errcode !== 5 && error.errcode !== 6) throw error;
    const current = checkRuntimeAlreadyRunning(runtimeFile);
    let url = null;
    if (current && Number.isInteger(current.port) && current.port > 0 && current.port <= 65535 &&
        await canConnectTcp(resolveRuntimeProbeHost(current, configuredHost), current.port)) {
      url = reusableRuntimeUrl(current, process.env.LUMINA_PUBLIC_ORIGIN);
    }
    if (opts.openOnReady && url) openExternalTarget(url);
    if (opts.managedByTray) process.stdout.write(JSON.stringify({ type: 'alreadyRunning', url }) + '\n');
    else console.log('相册服务已在启动或运行中。');
    return;
  }
  process.once('exit', () => supervisorLock.close());

  // Restrict newly created private data before creating logs or starting the server.
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  rotateLogIfNeeded(logFile);
  const logStream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
  logStream.on('error', () => {
    // ignore log write errors so supervisor never crashes on disk issues
  });

  const writeLog = (chunk) => {
    try {
      logStream.write(chunk);
    } catch {
      // ignore log errors
      debugFallback('start.writeLog');
    }
  };

  const logSupervisor = (line) => {
    const stamped = `[${new Date().toISOString()}] ${line}\n`;
    writeLog(stamped);
    if (!opts.managedByTray && !opts.daemonLog) {
      process.stderr.write(`${line}\n`);
    }
  };

  const closeLogStream = () =>
    new Promise((resolve) => {
      if (logStream.destroyed || logStream.writableEnded) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 500);
      timer.unref();
      logStream.end(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const existing = checkRuntimeAlreadyRunning(runtimeFile);
  if (existing && Number.isInteger(existing.port) && existing.port > 0 && existing.port <= 65535) {
    const probeHost = resolveRuntimeProbeHost(existing, configuredHost);
    const reachable = await canConnectTcp(
      probeHost,
      existing.port,
    );
    if (reachable) {
      const targetUrl = reusableRuntimeUrl(existing, process.env.LUMINA_PUBLIC_ORIGIN);
      if (opts.openOnReady && targetUrl) {
        openExternalTarget(targetUrl);
      }
      if (opts.managedByTray) {
        process.stdout.write(
          `${JSON.stringify({ type: 'alreadyRunning', url: targetUrl })}\n`,
        );
      } else {
        logSupervisor(`自己用的一个相册 已在运行: ${targetUrl}`);
      }
      await closeLogStream();
      return;
    }
  }

  let trayChild = null;
  let buildChild = null;
  let serverChild = null;
  let shuttingDown = false;
  const installController = new AbortController();
  let runtimePreparation;
  let isRestarting = false;
  let startInFlight;
  let initialOpenDone = false;
  let buildHasRun = false;

  const state = {
    type: 'state',
    status: 'starting',
    port: requestedPort > 0 ? requestedPort : null,
    openUrl: null,
    localUrl: null,
    lanUrl: null,
    mdnsUrl: null,
    publicUrl: null,
    tailscaleUrl: null,
    lanAddresses: [],
    trayLoginAvailable: false,
    dataDir,
    logFile,
    autostart: isAutostartEnabled(autostartOptions),
    error: null,
  };

  const pushState = (extra = {}) => {
    const payload = { ...state, ...extra };
    const line = `${JSON.stringify(payload)}\n`;
    if (opts.managedByTray) {
      try {
        process.stdout.write(line);
      } catch {
        // ignore broken stdout pipe
        debugFallback('start.publishState');
      }
      return;
    }
    if (trayChild && trayChild.stdin && !trayChild.stdin.destroyed) {
      try {
        trayChild.stdin.write(line);
      } catch {
        // ignore broken tray pipe
        debugFallback('start.updateTray');
      }
    }
  };

  let boundHost = configuredHost;
  const writeRuntimeFile = () => {
    if (!serverChild?.pid || !state.port) return;
    const tmp = `${runtimeFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            supervisorPid: process.pid,
            serverPid: serverChild.pid,
            host: boundHost,
            port: state.port,
            openUrl: state.openUrl,
            localUrl: state.localUrl,
            publicUrl: state.publicUrl,
            mdnsUrl: state.mdnsUrl,
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
      fs.renameSync(tmp, runtimeFile);
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
        debugFallback('start.removeStagedRuntimeFile');
      }
    }
  };

  const removeRuntimeFileIfOwned = () => {
    let fd;
    let owned = false;
    try {
      fd = fs.openSync(
        runtimeFile,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
      );
      const st = fs.fstatSync(fd);
      if (st.isFile() && st.size <= 16 * 1024) {
        const info = JSON.parse(fs.readFileSync(fd, 'utf8'));
        owned = info?.supervisorPid === process.pid;
      }
    } catch {
      // ignore missing or non-regular runtime file
      debugFallback('start.readOwnership');
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
          debugFallback('start.closeRuntimeFile');
        }
      }
    }
    if (owned) {
      try {
        fs.rmSync(runtimeFile, { force: true });
      } catch {
        // ignore removal failure
        debugFallback('start.removeRuntimeFile');
      }
    }
  };

  const stopTrayChild = async () => {
    const tray = trayChild;
    trayChild = null;
    if (!tray || tray.exitCode !== null || tray.signalCode !== null) return;
    try {
      tray.stdin?.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    } catch {
      debugFallback('start.endTrayInput');
    }
    await new Promise((r) => setTimeout(r, 150));
    if (tray.exitCode === null && tray.signalCode === null) {
      try {
        tray.kill('SIGTERM');
      } catch {
        debugFallback('start.stopTray');
      }
      await waitForChildExit(tray, 1500);
    }
  };

  const handleTrayAction = async (msg) => {
    const action = msg?.action;
    if (!action) return;

    if (action === 'open') {
      if (state.openUrl) openExternalTarget(state.openUrl);
      return;
    }

    if (action === 'updates' && state.status === 'running' && state.openUrl) {
      const url = new URL(state.openUrl);
      url.searchParams.set('action', 'updates');
      openExternalTarget(url.href);
      return;
    }

    if (action === 'copyTrayLogin') {
      if (!state.trayLoginAvailable || state.status !== 'running' || !serverChild?.connected || shuttingDown) {
        pushState({ trayLoginCopied: false });
        return;
      }
      serverChild.send('copyTrayLogin', error => {
        if (error) pushState({ trayLoginCopied: false });
      });
      return;
    }

    if (action === 'copyUrl') {
      const copied = copyTextToClipboard(typeof msg.url === 'string' ? msg.url : state.openUrl);
      if (process.platform === 'linux') pushState({ copyResult: copied });
      return;
    }

    if (action === 'toggleAutostart') {
      const next = !isAutostartEnabled(autostartOptions);
      let autostartError = null;
      try {
        setAutostartEnabled(next, {
          appBundlePath: opts.appBundlePath ?? undefined,
          projectDir: PROJECT_DIR,
          nodePath: process.execPath,
          ...autostartOptions,
        });
      } catch (err) {
        autostartError = err instanceof Error ? err.message : String(err);
        logSupervisor(`切换开机自启失败: ${autostartError}`);
      }
      state.autostart = isAutostartEnabled(autostartOptions);
      if (state.autostart !== next) autostartError ||= '系统未应用开机自启设置';
      pushState({ autostartError });
      return;
    }

    if (action === 'openDataDir') {
      try {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        openDesktopItem(path.resolve(dataDir));
      } catch (err) {
        logSupervisor(
          `打开数据目录失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (action === 'openLogs') {
      try {
        fs.closeSync(fs.openSync(logFile, 'a', 0o600));
        openDesktopItem(path.resolve(logFile));
      } catch (err) {
        logSupervisor(
          `打开运行日志失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (action === 'restart') {
      await restartServer();
      return;
    }

    if (action === 'quit') {
      await shutdown('tray-quit', 0);
    }
  };

  const handleTrayLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      void handleTrayAction(parsed).catch((err) => {
        logSupervisor(
          `处理托盘指令失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    } catch {
      // Ignore malformed input.
      debugFallback('start.parseTrayInput');
    }
  };

  const spawnTrayIfAppropriate = async () => {
    if (opts.managedByTray || opts.noTray) return;
    if (
      process.env.LUMINA_NO_TRAY === '1' ||
      process.env.LUMINA_NO_TRAY === 'true' ||
      process.env.CI === 'true' ||
      process.env.NODE_ENV === 'test'
    ) {
      return;
    }

    if (process.platform === 'darwin') {
      if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;

      if (!opts.appBundlePath && findMacosSwiftc()) {
        try {
          await buildDesktop({ projectDir: PROJECT_DIR, ifNeeded: true });
        } catch (err) {
          logSupervisor(
            `构建桌面菜单栏应用失败（将仅以控制台模式运行）: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
      }

      const bundle = resolveMacosTrayBundle({ projectDir: PROJECT_DIR, appBundlePath: opts.appBundlePath });
      if (!bundle) return;

      trayChild = spawn(path.join(bundle, 'Contents', 'MacOS', 'LuminaTray'), ['--ipc'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else if (process.platform === 'linux') {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
      const pyBin = findExecutableInPath('python3');
      if (!pyBin || !fs.existsSync(LINUX_TRAY_SCRIPT)) return;

      try {
        await buildDesktop({ projectDir: PROJECT_DIR, ifNeeded: true });
      } catch (err) {
        writeLog(
          `[desktop] 生成 Linux 托盘图标资源失败（继续使用系统默认图标）: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      const pyArgs = [LINUX_TRAY_SCRIPT, '--ipc'];
      if (fs.existsSync(TRAY_ICON_PNG)) {
        pyArgs.push('--icon', TRAY_ICON_PNG);
      }
      trayChild = spawn(pyBin, pyArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUTF8: '1' },
      });
    } else {
      return;
    }

    const tray = trayChild;
    tray.stdin?.on('error', err => writeLog(`[tray] input closed: ${err.message}\n`));
    tray.stdout?.on('error', err => writeLog(`[tray] output closed: ${err.message}\n`));
    tray.stderr?.on('error', () => {});
    trayChild.on('error', (err) => {
      writeLog(`[tray] spawn error: ${err.message}\n`);
      if (trayChild === tray) trayChild = null;
    });

    trayChild.stderr?.on('data', (chunk) => {
      writeLog(`[tray] ${chunk.toString('utf8')}`);
    });

    if (trayChild.stdout) {
      const rl = readline.createInterface({ input: trayChild.stdout });
      rl.on('error', () => rl.close());
      rl.on('line', handleTrayLine);
    }

    trayChild.on('exit', (code) => {
      if (code && code !== 0 && code !== 75) {
        writeLog(`[tray] exited with code ${code}\n`);
      }
      if (trayChild === tray) {
        trayChild = null;
        if (!shuttingDown && !isRestarting && state.status === 'error' && !serverChild) void shutdown('tray-closed', 1);
      }
    });

    pushState();
  };

  const ensureBuiltIfNeeded = async () => {
    if (buildHasRun || process.env.LUMINA_SKIP_BUILD === '1') return;

    // Only npm start runs the prestart hook. Headless and login launchers
    // must verify the source/output fingerprints even when dist exists.
    const shouldCheckBuild = opts.managedByTray || opts.noTray || process.env.npm_lifecycle_event !== 'start' ||
      !fs.existsSync(SERVER_ENTRY) || !fs.existsSync(WEB_INDEX);
    if (!shouldCheckBuild) {
      buildHasRun = true;
      return;
    }

    state.status = 'building';
    state.error = null;
    pushState();

    if (shuttingDown) return;

    await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [BUILD_SCRIPT, '--if-needed'],
        {
          cwd: PROJECT_DIR,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
          windowsHide: true,
        },
      );
      buildChild = proc;
      let errTail = '';
      proc.stdout?.on('error', () => {});
      proc.stderr?.on('error', () => {});
      proc.stdout?.on('data', (d) => writeLog(d));
      proc.stderr?.on('data', (d) => {
        writeLog(d);
        errTail = (errTail + d.toString('utf8')).slice(-2000);
      });
      proc.on('error', (err) => {
        if (buildChild === proc) buildChild = null;
        if (shuttingDown) resolve();
        else reject(err);
      });
      proc.on('exit', (code) => {
        if (buildChild === proc) buildChild = null;
        if (shuttingDown) {
          resolve();
          return;
        }
        if (code === 0) {
          buildHasRun = true;
          resolve();
        } else {
          reject(
            new Error(
              errTail.trim().split('\n').pop() ||
                `自动构建失败 (退出码 ${code})`,
            ),
          );
        }
      });
    });
  };

  const startServerProcess = () => {
    if (shuttingDown || serverChild) return Promise.resolve();
    return startInFlight ??= launchServer().finally(() => { startInFlight = undefined; });
  };

  const launchServer = async () => {
    state.status = 'starting';
    state.error = null;
    pushState();

    let serverProjectDir = PROJECT_DIR;
    if (opts.bundledRuntime) {
      state.status = 'building';
      pushState();
      runtimePreparation = prepareBundledRuntime(PROJECT_DIR, dataDir, {
        signal: installController.signal,
        onOutput: writeLog,
      }).finally(() => { runtimePreparation = undefined; });
      serverProjectDir = await runtimePreparation;
    } else {
      await ensureBuiltIfNeeded();
    }

    if (shuttingDown) return;

    if (serverChild) throw new Error('已有相册服务正在运行');
    state.status = 'starting';
    pushState();
    const serverEntry = path.join(serverProjectDir, 'server', 'dist', 'index.js');
    if (!fs.existsSync(serverEntry)) {
      throw new Error(`找不到编译后的服务端入口: ${serverEntry}`);
    }

    let stderrTail = '';
    const child = fork(serverEntry, [], {
      cwd: serverProjectDir,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env: { ...process.env, LUMINA_SUPERVISED: '1', LUMINA_BUNDLED_RUNTIME: opts.bundledRuntime ? '1' : '0' },
    });
    serverChild = child;
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.on('error', err => {
      if (serverChild !== child || shuttingDown) return;
      writeLog(`[server] ${err.message}\n`);
      state.status = 'error';
      state.error = err.message;
      pushState();
      if (!child.pid) {
        serverChild = null;
        removeRuntimeFileIfOwned();
        if (!opts.managedByTray) void shutdown('server-spawn-error', 1);
      }
    });

    child.stdout?.on('data', (chunk) => {
      writeLog(chunk);
      if (!opts.managedByTray && !opts.daemonLog) {
        process.stdout.write(chunk);
      }
    });

    child.stderr?.on('data', (chunk) => {
      writeLog(chunk);
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-3000);
      if (!opts.managedByTray && !opts.daemonLog) {
        process.stderr.write(chunk);
      }
    });

    child.on('message', (msg) => {
      if (serverChild !== child || shuttingDown) return;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        boundHost = msg.host;
        const primaryUrl =
          msg.publicUrl ?? msg.localUrl ?? msg.lanUrl ?? msg.tailscaleUrl ?? (msg.tlsEnabled ? msg.mdnsUrl : null);
        state.status = 'running';
        state.port = msg.port ?? requestedPort;
        state.openUrl = primaryUrl;
        state.localUrl = msg.localUrl ?? null;
        state.trayLoginAvailable = msg.trayLoginAvailable === true;
        state.lanUrl = msg.lanUrl ?? null;
        state.mdnsUrl = msg.mdnsUrl ?? null;
        state.publicUrl = msg.publicUrl ?? null;
        state.tailscaleUrl = msg.tailscaleUrl ?? null;
        state.lanAddresses = Array.isArray(msg.lanAddresses)
          ? msg.lanAddresses
          : [];
        state.error = null;
        state.autostart = isAutostartEnabled(autostartOptions);
        writeRuntimeFile();
        pushState();

        if (opts.openOnReady && !initialOpenDone && primaryUrl) {
          initialOpenDone = true;
          openExternalTarget(primaryUrl);
        } else {
          initialOpenDone = true;
        }
      } else if (msg.type === 'trayLoginStatus') {
        state.trayLoginAvailable = msg.available === true;
        pushState();
      } else if (msg.type === 'trayLogin' && state.status === 'running') {
        // Do not forward the code to the tray, runtime file, logs or notifications.
        const valid = state.trayLoginAvailable && typeof msg.code === 'string' && /^lumina-[0-9a-f]{48}$/.test(msg.code);
        if (!msg.code) state.trayLoginAvailable = false;
        pushState({ trayLoginCopied: valid && copyTextToClipboard(msg.code) });
      } else if (msg.type === 'error') {
        state.status = 'error';
        state.error = msg.message || '服务启动失败';
        pushState();
      }
    });

    child.on('exit', async (code, signal) => {
      if (serverChild !== child) return;
      serverChild = null;
      if (shuttingDown || isRestarting) {
        return;
      }

      removeRuntimeFileIfOwned();
      const errorDetails = stderrTail.trim();
      state.status = 'error';
      state.error =
        state.error ||
        errorDetails ||
        (signal
          ? `服务被信号 ${signal} 终止`
          : `服务已退出 (退出码 ${code ?? 1})`);
      pushState();

      if (!opts.managedByTray && !trayChild) {
        await stopTrayChild();
        await closeLogStream();
        process.exit(code ?? 1);
      }
    });
  };

  const restartServer = async () => {
    if (shuttingDown || isRestarting || startInFlight || buildChild || runtimePreparation ||
        !['running', 'error'].includes(state.status)) return;
    isRestarting = true;
    state.status = 'restarting';
    state.error = null;
    pushState();

    try {
      const prev = serverChild;
      if (prev && prev.exitCode === null && prev.signalCode === null) {
        requestGracefulServerStop(prev);
        await waitForChildExit(prev, SERVER_STOP_TIMEOUT_MS, { force: false });
        if (prev.exitCode === null && prev.signalCode === null) throw new Error('旧服务尚未退出，请稍后重试');
      }
      if (shuttingDown) return;
      removeRuntimeFileIfOwned();
      await startServerProcess();
    } catch (err) {
      if (shuttingDown) return;
      state.status = 'error';
      state.error = err instanceof Error ? err.message : String(err);
      pushState();
    } finally {
      isRestarting = false;
    }
  };

  const shutdown = async (reason, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    writeLog(`[supervisor] shutting down (${reason})...\n`);
    if (runtimePreparation) {
      installController.abort();
      await runtimePreparation.catch(() => debugFallback('start.finishPreparation'));
    }

    const activeBuild = buildChild;
    if (activeBuild && activeBuild.exitCode === null && activeBuild.signalCode === null) {
      if (process.platform === 'win32' && activeBuild.pid) {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        spawnSync(taskkill, ['/PID', String(activeBuild.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 3000,
        });
      } else {
        try {
          activeBuild.kill('SIGTERM');
        } catch {
          debugFallback('start.stopBuild');
        }
      }
      await waitForChildExit(activeBuild, 4000);
    }

    const child = serverChild;
    if (child && child.exitCode === null && child.signalCode === null) {
      requestGracefulServerStop(child);
      // Allow a pending local import to finish the current file before closing SQLite.
      await waitForChildExit(child, SERVER_STOP_TIMEOUT_MS);
    }

    removeRuntimeFileIfOwned();
    await stopTrayChild();
    await closeLogStream();
    process.exit(exitCode);
  };

  if (opts.managedByTray) {
    onOutputLost = () => void shutdown('stdout-closed');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('error', () => void shutdown('stdin-closed'));
    rl.on('line', handleTrayLine);
    rl.on('close', () => {
      void shutdown('stdin-eof', 0);
    });
  }

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));

  await spawnTrayIfAppropriate();

  try {
    await startServerProcess();
  } catch (err) {
    if (shuttingDown) return;
    const msg = err instanceof Error ? err.message : String(err);
    logSupervisor(`启动失败: ${msg}`);
    state.status = 'error';
    state.error = msg;
    pushState();
    if (!opts.managedByTray && !trayChild) {
      await stopTrayChild();
      await closeLogStream();
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
