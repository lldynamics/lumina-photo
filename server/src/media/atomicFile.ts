import { debugFallback } from '../services/logger.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const darwinRename = String.raw`
ObjC.import('stdlib');
ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]);
ObjC.bindFunction('__error', ['int *', []]);
if ($.renamex_np($.getenv('LUMINA_ATOMIC_SOURCE'), $.getenv('LUMINA_ATOMIC_DEST'),
    Number(ObjC.unwrap($.getenv('LUMINA_ATOMIC_FLAGS')))) !== 0) {
  $.exit(Math.min(125, $.__error()[0]));
}
`;

const darwinWorker = String.raw`
ObjC.import('Foundation');
ObjC.import('stdlib');
ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]);
ObjC.bindFunction('statfs64', ['int', ['char *', 'void *']]);
ObjC.bindFunction('__error', ['int *', []]);
const stdin = $.NSFileHandle.fileHandleWithStandardInput;
const stdout = $.NSFileHandle.fileHandleWithStandardOutput;
let buf = '';
while (true) {
  const chunk = stdin.availableData;
  if (!chunk || chunk.length === 0) break;
  buf += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSASCIIStringEncoding));
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    const volume = req.op === 'volume' ? $.NSMutableData.dataWithLength(4096) : null;
    const rc = volume ? $.statfs64(req.src, volume.mutableBytes) : $.renamex_np(req.src, req.dst, Number(req.flags));
    const err = rc === 0 ? 0 : Math.min(125, $.__error()[0]);
    // Darwin's fixed statfs64 ABI (sys/mount.h): f_flags, f_fssubtype, f_fstypename[16].
    const fields = volume && !err ? ObjC.unwrap(volume.subdataWithRange($.NSMakeRange(64, 24)).base64EncodedStringWithOptions(0)) : undefined;
    const out = JSON.stringify({ id: req.id, errno: err, fields }) + '\n';
    stdout.writeData($(out).dataUsingEncoding($.NSUTF8StringEncoding));
  }
}
`;

const linuxRename = String.raw`
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
try:
    rename = libc.renameat2
except AttributeError:
    sys.exit(125)
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
rename.restype = ctypes.c_int
rc = rename(-100, os.environb[b'LUMINA_ATOMIC_SOURCE'], -100,
            os.environb[b'LUMINA_ATOMIC_DEST'], int(os.environ['LUMINA_ATOMIC_FLAGS']))
if rc != 0:
    sys.exit(min(125, ctypes.get_errno()))
`;

const linuxWorker = String.raw`
import ctypes, json, os, sys
libc = ctypes.CDLL(None, use_errno=True)
try:
    rename = libc.renameat2
except AttributeError:
    sys.exit(125)
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
rename.restype = ctypes.c_int
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    rc = rename(-100, req['src'].encode('utf-8', 'surrogateescape'), -100, req['dst'].encode('utf-8', 'surrogateescape'), int(req['flags']))
    err = 0 if rc == 0 else min(125, ctypes.get_errno())
    sys.stdout.write(json.dumps({'id': req['id'], 'errno': err}) + '\n')
    sys.stdout.flush()
`;

const windowsErrorMapping = String.raw`
function Convert-LuminaFileError([int]$code) {
  if ($code -in 80,183) { return 17 }
  if ($code -eq 17) { return 18 }
  if ($code -in 2,3) { return 2 }
  if ($code -eq 5) { return 13 }
  if ($code -in 32,33) { return 16 }
  if ($code -in 112,39) { return 28 }
  if ($code -eq 19) { return 30 }
  if ($code -eq 145) { return 39 }
  return 125
}
`;

const windowsRename = String.raw`
$ErrorActionPreference = 'Stop'
${windowsErrorMapping}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LuminaAtomicRename {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool MoveFileExW(string source, string destination, uint flags);
}
'@
if (-not [LuminaAtomicRename]::MoveFileExW($env:LUMINA_ATOMIC_SOURCE, $env:LUMINA_ATOMIC_DEST, 0)) {
  $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [Console]::Error.WriteLine("MoveFileExW failed: $code")
  exit (Convert-LuminaFileError $code)
}
`;

const windowsReplace = String.raw`
$ErrorActionPreference = 'Stop'
${windowsErrorMapping}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LuminaAtomicReplace {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool ReplaceFileW(string replaced, string replacement, string backup,
    uint flags, IntPtr exclude, IntPtr reserved);
}
'@
if (-not [LuminaAtomicReplace]::ReplaceFileW($env:LUMINA_ATOMIC_DEST, $env:LUMINA_ATOMIC_SOURCE,
    $env:LUMINA_ATOMIC_BACKUP, 0, [IntPtr]::Zero, [IntPtr]::Zero)) {
  $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [Console]::Error.WriteLine("ReplaceFileW failed: $code")
  exit (Convert-LuminaFileError $code)
}
`;

const windowsWorker = String.raw`
$ErrorActionPreference = 'Stop'
${windowsErrorMapping}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LuminaAtomicOps {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool MoveFileExW(string source, string destination, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool ReplaceFileW(string replaced, string replacement, string backup,
    uint flags, IntPtr exclude, IntPtr reserved);
}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  $err = 0
  if ($req.op -eq 'replace') {
    if (-not [LuminaAtomicOps]::ReplaceFileW($req.dst, $req.src, $req.backup, 0, [IntPtr]::Zero, [IntPtr]::Zero)) {
      $err = Convert-LuminaFileError ([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
  } else {
    if (-not [LuminaAtomicOps]::MoveFileExW($req.src, $req.dst, 0)) {
      $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      $err = Convert-LuminaFileError $code
    }
  }
  [Console]::Out.WriteLine((@{id=$req.id;errno=$err} | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
`;

function mapErrnoError(code: number, stderr = ''): Error {
  const common: Record<number, string> = {
    1: 'EPERM', 2: 'ENOENT', 5: 'EIO', 13: 'EACCES', 16: 'EBUSY', 17: 'EEXIST', 18: 'EXDEV',
    20: 'ENOTDIR', 21: 'EISDIR', 28: 'ENOSPC', 30: 'EROFS',
  };
  const errorCode = common[code] ?? (code === (process.platform === 'darwin' ? 66 : 39) ? 'ENOTEMPTY' : 'ENOTSUP');
  return Object.assign(
    new Error(`文件系统无法安全提交操作${stderr.trim() ? ': ' + stderr.trim() : ''}`),
    { code: errorCode },
  );
}

function toAsciiJsonLine(payload: Record<string, unknown>): string {
  return (
    JSON.stringify(payload).replace(/[^\x20-\x7e]/g, (ch) =>
      '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
    ) + '\n'
  );
}

interface AtomicWorkerRequest {
  op: 'rename' | 'replace' | 'volume';
  src: string;
  dst: string;
  flags?: number;
  backup?: string;
}

class PersistentAtomicWorker {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | null = null;
  private everSucceeded = false;
  private exitHookRegistered = false;
  private pending = new Map<
    number,
    { resolve: (fields?: string) => void; reject: (err: Error) => void }
  >();

  private setChildRefs(active: boolean): void {
    const c = this.child;
    if (!c) return;
    const toggle = (obj: unknown) => {
      const target = obj as { ref?: () => void; unref?: () => void } | null | undefined;
      if (active) target?.ref?.();
      else target?.unref?.();
    };
    toggle(c);
    toggle(c.stdin);
    toggle(c.stdout);
    toggle(c.stderr);
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.child || this.pending.size > 0) return;
    this.setChildRefs(false);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) {
        this.dispose();
      }
    }, 10_000);
    this.idleTimer.unref();
  }

  private dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const c = this.child;
    this.child = null;
    if (c) {
      try { c.stdin?.destroy(); } catch { debugFallback('atomicFile.closePipe'); }
      try { c.kill('SIGKILL'); } catch { debugFallback('atomicFile.terminateHelper'); }
    }
  }

  private spawnWorker(): ChildProcess {
    let executable: string;
    let args: string[];
    if (process.platform === 'darwin') {
      executable = '/usr/bin/osascript';
      args = ['-l', 'JavaScript', '-e', darwinWorker];
    } else if (process.platform === 'linux') {
      executable = 'python3';
      args = ['-u', '-c', linuxWorker];
    } else if (process.platform === 'win32') {
      executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsWorker, 'utf16le').toString('base64')];
    } else {
      throw new Error('当前系统不支持原子文件系统操作');
    }

    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => this.dispose());
    }

    const child = spawn(executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    // A retired child can still emit data or close after its replacement starts.
    // Keep its replies and failures scoped to the requests it received.
    this.pending = new Map();
    const pending = this.pending;
    let stdoutBuf = '', stderrBuf = '';

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString();
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; errno?: number; fields?: string } | null = null;
        try {
          msg = JSON.parse(line) as { id?: number; errno?: number };
        } catch {
          continue;
        }
        if (typeof msg?.id !== 'number') continue;
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        this.everSucceeded = true;
        const errNo = Number(msg.errno ?? 0);
        if (errNo === 0) entry.resolve(msg.fields);
        else entry.reject(mapErrnoError(errNo, stderrBuf));
        if (this.child === child && pending.size === 0) this.scheduleIdleShutdown();
      }
    });

    const failAll = (reason?: Error) => {
      if (this.child === child) {
        this.child = null;
        if (this.idleTimer) {
          clearTimeout(this.idleTimer);
          this.idleTimer = null;
        }
      }
      const err = reason ?? mapErrnoError(125, stderrBuf);
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
    };
    // Stream errors can arrive after write's callback and after a replacement
    // worker starts. Only reject work belonging to this child.
    const pipeFailed = (error: Error) => {
      failAll(error);
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
    };
    child.stdin?.on('error', pipeFailed);
    child.stdout?.on('error', pipeFailed);
    child.stderr?.on('error', pipeFailed);
    child.on('error', failAll);
    child.once('close', () => failAll());
    return child;
  }

  async exec(req: AtomicWorkerRequest): Promise<string | undefined> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child =
      this.child && !this.child.killed && this.child.exitCode === null && this.child.signalCode === null &&
      Boolean(this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable)
        ? this.child
        : this.spawnWorker();
    const pending = this.pending;
    const id = this.nextId++;
    this.setChildRefs(true);
    let writeAccepted = false;
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) {
            const timeoutErr = Object.assign(new Error('原子文件操作超时'), { code: 'ETIMEDOUT' });
            if (this.child === child) this.dispose();
            else if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
            reject(timeoutErr);
          }
        }, 30_000);
        timer.unref?.();
        const done = {
          resolve: (fields?: string) => { clearTimeout(timer); resolve(fields); },
          reject: (err: Error) => { clearTimeout(timer); reject(err); },
        };
        pending.set(id, done);
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          pending.delete(id);
          clearTimeout(timer);
          reject(Object.assign(new Error('原子文件助手通道已关闭'), { code: 'EPIPE' }));
          return;
        }
        child.stdin.write(toAsciiJsonLine({ id, ...req }), (err) => {
          if (err) {
            if (pending.delete(id)) {
              clearTimeout(timer);
              if (this.child === child && pending.size === 0) this.scheduleIdleShutdown();
              reject(err);
            }
          } else {
            writeAccepted = true;
          }
        });
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const isSelfInverting = req.op === 'rename' && req.flags === 2;
      if (!this.everSucceeded && code !== 'ETIMEDOUT' && (!writeAccepted || !isSelfInverting)) {
        // Fallback to one-shot invocation only when bootstrap failed before an ambiguous exchange/timeout
        throw Object.assign(new Error('persistent-worker-bootstrap-failed', { cause: err }), {
          __fallbackOneShot: true,
        });
      }
      throw err;
    }
  }
}

const atomicWorker = new PersistentAtomicWorker();

async function run(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 30_000, killSignal: 'SIGKILL' });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) return resolve();
      reject(mapErrnoError(code ?? 125, stderr));
    });
  });
}

/** Rename without replacing any entry, including a concurrently created name. */
export async function renameNoReplace(source: string, destination: string): Promise<void> {
  const flags = process.platform === 'darwin' ? 4 : process.platform === 'linux' ? 1 : 0;
  if (process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32') {
    try {
      await atomicWorker.exec({ op: 'rename', src: source, dst: destination, flags });
      return;
    } catch (err) {
      if (!(err as { __fallbackOneShot?: boolean })?.__fallbackOneShot) throw err;
    }
  }
  const env = { ...process.env, LUMINA_ATOMIC_SOURCE: source, LUMINA_ATOMIC_DEST: destination };
  if (process.platform === 'darwin') {
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', darwinRename], { ...env, LUMINA_ATOMIC_FLAGS: '4' });
  } else if (process.platform === 'linux') {
    await run('python3', ['-c', linuxRename], { ...env, LUMINA_ATOMIC_FLAGS: '1' });
  } else if (process.platform === 'win32') {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await run(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsRename, 'utf16le').toString('base64')], env);
  } else {
    throw new Error('当前系统不支持安全的无覆盖移动');
  }
}

export async function darwinVolume(file: string): Promise<{type: string; local: boolean}> {
  if (process.platform !== 'darwin' || file.includes('\0')) throw new Error('无法识别挂载点');
  const encoded = await atomicWorker.exec({ op: 'volume', src: file, dst: '' });
  const fields = Buffer.from(encoded ?? '', 'base64');
  const end = fields.indexOf(0, 8);
  if (fields.length !== 24 || end <= 8) throw new Error('无法识别挂载点');
  return { type: fields.toString('utf8', 8, end), local: Boolean(fields.readUInt32LE(0) & 0x1000) };
}

export async function assertAtomicExchangeSupported(filePath: string): Promise<void> {
  if (process.platform === 'darwin') {
    // FSKit/network filesystems need not implement swap correctly. Restrict the
    // destructive pathname exchange to the local APFS implementation.
    const volume = await darwinVolume(filePath);
    if (volume.type !== 'apfs' || !volume.local) {
      throw new Error('该文件系统不支持已验证的安全旋转，原片已保留');
    }
  } else if (process.platform === 'linux') {
    // Remote and userspace filesystems may acknowledge rename failures after
    // committing them, or implement EXCHANGE without the kernel's guarantees.
    const type = Number((await fs.statfs(filePath)).type) >>> 0;
    const local = new Set([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0x01021994,
      0x794c7630, 0xf2f52010]);
    if (!local.has(type)) throw new Error('该文件系统不支持已验证的安全旋转，原片已保留');
  }
}

/** Atomically exchange two names; neither existing entry is discarded. */
export async function exchangeFiles(first: string, second: string): Promise<void> {
  await assertAtomicExchangeSupported(first);
  if (process.platform === 'darwin' || process.platform === 'linux') {
    try {
      await atomicWorker.exec({ op: 'rename', src: first, dst: second, flags: 2 });
      return;
    } catch (err) {
      if (!(err as { __fallbackOneShot?: boolean })?.__fallbackOneShot) throw err;
    }
  }
  const env = { ...process.env, LUMINA_ATOMIC_SOURCE: first, LUMINA_ATOMIC_DEST: second, LUMINA_ATOMIC_FLAGS: '2' };
  if (process.platform === 'darwin') await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', darwinRename], env);
  else if (process.platform === 'linux') await run('python3', ['-c', linuxRename], env);
  else throw new Error('当前系统不支持安全的文件交换');
}

/** Replace a Windows file while retaining the displaced file in the backup path. */
export async function replaceWindowsFile(replacement: string, destination: string, backup: string): Promise<void> {
  if (process.platform !== 'win32') throw new Error('仅 Windows 可使用此替换方式');
  try {
    await atomicWorker.exec({ op: 'replace', src: replacement, dst: destination, backup });
    return;
  } catch (err) {
    if (!(err as { __fallbackOneShot?: boolean })?.__fallbackOneShot) throw err;
  }
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await run(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsReplace, 'utf16le').toString('base64')],
    { ...process.env, LUMINA_ATOMIC_SOURCE: replacement, LUMINA_ATOMIC_DEST: destination, LUMINA_ATOMIC_BACKUP: backup });
}

// Kept as an object so callers can inject interruption and race tests around
// the actual kernel operation without changing production behavior.
export const atomicFileOps = { renameNoReplace, exchangeFiles, replaceWindowsFile };
