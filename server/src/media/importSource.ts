import { debugFallback } from '../services/logger.js';
import fs, { constants, type BigIntStats } from 'node:fs';
import { fileIdentity, syncDirectory } from './hash.js';
import { atomicFileOps, darwinVolume } from './atomicFile.js';
import { open, lstat, stat, statfs, mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export interface ImportPin {
  path: string;
  identity: BigIntStats;
  close(): Promise<void>;
}

function changed(): Error { return new Error('导入来源已变化或无法验证，已停止访问'); }

export function sameImportObject(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino !== 0n && a.ino === b.ino;
}

// Windows has no /proc descriptor path. A no-delete, no-write-sharing handle
// prevents the directory entry (including its reparse data) from changing until
// all operations through it finish. A single System32 helper serves the run.
const lockScript = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ImportLock {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, IntPtr info);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr volume, uint volumeSize,
    out uint serial, out uint maxComponent, out uint flags, System.Text.StringBuilder fs, uint fsSize);
  public static bool SyntheticPermissions(SafeFileHandle file) {
    uint serial, maxComponent, flags;
    var fs = new System.Text.StringBuilder(64);
    if (!GetVolumeInformationByHandleW(file,IntPtr.Zero,0,out serial,out maxComponent,out flags,fs,64))
      return false;
    if ((flags & 8) != 0) return false; // FILE_PERSISTENT_ACLS
    switch (fs.ToString().ToUpperInvariant()) {
      case "FAT": case "FAT32": case "EXFAT": return true;
      default: return false;
    }
  }
  public static bool IsNormal(SafeFileHandle file) {
    IntPtr buffer = Marshal.AllocHGlobal(52);
    try { return GetFileInformationByHandle(file, buffer) && (Marshal.ReadInt32(buffer) & 0x400) == 0; }
    finally { Marshal.FreeHGlobal(buffer); }
  }
}
'@
$handles=@{}
try {
  while (($line=[Console]::ReadLine()) -ne $null) {
    try {
      $r=ConvertFrom-Json $line
      $key=[string]$r.id
      if ($r.path) {
        $file=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($r.path))
        if ($r.create) {
          $acl=New-Object System.Security.AccessControl.DirectorySecurity
          $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
          $acl.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$sid)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
          [void][IO.Directory]::CreateDirectory($file,$acl)
        }
        $h=[ImportLock]::CreateFileW($file,0x81,1,[IntPtr]::Zero,3,0x02200000,[IntPtr]::Zero)
        if ($h.IsInvalid -or -not [ImportLock]::IsNormal($h)) { $h.Dispose(); throw 'lock failed' }
        try {
          if ($r.create -and -not [ImportLock]::SyntheticPermissions($h)) {
            # Only a new, empty stage needs checking. Never run a recursive
            # data-directory audit or start another PowerShell per file.
            $trusted=@($sid,'S-1-5-18','S-1-5-32-544')
            $idType=[System.Security.Principal.SecurityIdentifier]
            $actual=[IO.Directory]::GetAccessControl($file)
            $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($actual.GetSecurityDescriptorBinaryForm(),0)
            if ($null -eq $raw.DiscretionaryAcl -or $trusted -notcontains $actual.GetOwner($idType).Value) { throw 'bad owner' }
            foreach ($rule in $actual.GetAccessRules($true,$true,$idType)) {
              if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { throw 'bad stage ACL' }
            }
          }
          $handles[$key]=$h
        } catch { $h.Dispose(); throw }
      } else { $handles[$key].Dispose(); $handles.Remove($key) }
      [Console]::WriteLine('ok')
    } catch { [Console]::WriteLine('error') }
  }
} finally { foreach ($h in $handles.Values) { $h.Dispose() } }
`;

class WindowsLocks {
  private helper = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(lockScript, 'utf16le').toString('base64')],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  private pending: Array<(ok: boolean) => void> = [];
  private stopped = false;
  private id = 0;
  private forceKill() {
    this.stopped = true;
    this.pending.splice(0).forEach(resolve => resolve(false));
    try { this.helper.stdin?.destroy(); } catch { debugFallback('importSource.destroyPipe'); }
    try { if (this.helper.exitCode === null && this.helper.signalCode === null && !this.helper.killed) this.helper.kill('SIGKILL'); } catch { debugFallback('importSource.terminateHelper'); }
  }
  constructor() {
    createInterface({ input: this.helper.stdout }).on('line', line => this.pending.shift()?.(line === 'ok'));
    const stop = () => { this.stopped = true; this.pending.splice(0).forEach(resolve => resolve(false)); };
    this.helper.once('error', stop).once('close', stop);
    this.helper.stdin.on('error', stop);
  }
  private async request(id: number, file?: string, create = false) {
    if (this.stopped) throw changed();
    const ok = await new Promise<boolean>(resolve => {
      let settled = false;
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.forceKill();
        done(false);
      }, 30_000);
      timer.unref?.();
      this.pending.push(done);
      try {
        this.helper.stdin.write(JSON.stringify({ id, create, path: file && Buffer.from(file).toString('base64') }) + '\n');
      } catch {
        this.forceKill();
        done(false);
      }
    });
    if (!ok) throw changed();
  }
  async acquire(file: string, create = false) {
    const id = ++this.id;
    await this.request(id, file, create);
    return () => this.request(id);
  }
  async close() {
    if (this.stopped) return;
    const done = once(this.helper, 'close').catch(() => debugFallback('importSource.waitForHelper'));
    try { this.helper.stdin.end(); } catch { debugFallback('importSource.closeHelper'); }
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.forceKill();
          resolve();
        }, 5_000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

async function closePinsBestEffort(pins: ImportPin[]): Promise<void> {
  let firstError: unknown;
  for (const pin of pins.reverse()) {
    try {
      await pin.close();
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError !== undefined) throw firstError;
}

// Some removable / network volumes synthesize uid and mode from mount
// options. Never relax the directory check for an unknown or local POSIX FS.
async function hasSyntheticPermissions(directory: string): Promise<boolean> {
  if (process.platform === 'linux') {
    const type = Number((await statfs(directory)).type) >>> 0;
    return [0x4d44, 0x2011bab0, 0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x7366746e, 0x5346544e].includes(type);
  }
  if (process.platform !== 'darwin') return false;
  // Query the filesystem of the pinned stage itself, never parse mount paths.
  const { type } = await darwinVolume(directory);
  return /^(?:fskit\.)?(?:msdos|exfat|smbfs|nfs)$/i.test(type);
}

export class ImportSource {
  private directories = new Map<string, BigIntStats>();
  private windows?: WindowsLocks;
  private rootPins: ImportPin[] = [];
  readonly root: string;

  constructor(root: string) {
    this.root = fs.realpathSync.native(root);
    const st = fs.lstatSync(this.root, { bigint: true });
    if (!st.isDirectory() || !st.ino) throw changed();
    this.directories.set('', st);
  }

  async pin(file: string, expected: BigIntStats): Promise<ImportPin> {
    const directory = expected.isDirectory();
    if (!directory && (!expected.isFile() || expected.nlink !== 1n)) throw changed();
    if (process.platform === 'win32') {
      this.windows ??= new WindowsLocks();
      const close = await this.windows.acquire(file);
      try {
        const current = await lstat(file, { bigint: true });
        if (!sameImportObject(current, expected) || current.isSymbolicLink() ||
            (!directory && (!current.isFile() || current.nlink !== 1n))) throw changed();
        return { path: file, identity: current, close };
      } catch (e) { await close(); throw e; }
    }
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0));
    try {
      const current = await fd.stat({ bigint: true });
      if (!sameImportObject(current, expected) || (!directory && (!current.isFile() || current.nlink !== 1n))) throw changed();
      const stable = process.platform === 'darwin' ? `/.vol/${current.dev}/${current.ino}` : `/proc/${process.pid}/fd/${fd.fd}`;
      try {
        if (!sameImportObject(current, await stat(stable, { bigint: true }))) throw changed();
      } catch (error) {
        if (process.platform !== 'darwin' ||
            !['ENOENT','ENOTSUP','EOPNOTSUPP','EINVAL','ENOSYS','ENODEV','ENXIO'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        // No volfs alias. Keep the no-follow handle open and revalidate the
        // name against that descriptor each time a consumer obtains the path.
        const check = () => {
          const named = fs.lstatSync(file, { bigint: true });
          if (!sameImportObject(named, current) || !sameImportObject(fs.fstatSync(fd.fd, { bigint: true }), current)
            || (directory ? !named.isDirectory() : !named.isFile() || named.nlink !== 1n ||
              named.ctimeNs !== current.ctimeNs || named.size !== current.size || named.mtimeNs !== current.mtimeNs)) throw changed();
          return file;
        };
        check();
        return { get path() { return check(); }, identity: current, close: () => fd.close() };
      }
      return { path: stable, identity: current, close: () => fd.close() };
    } catch (e) { await fd.close(); throw e; }
  }

  async createStage(parent: string): Promise<{ directory: string; stage: ImportPin }> {
    const prefix = path.join(parent, '.lumina-retained-original-');
    if (process.platform === 'win32') {
      const directory = prefix + randomUUID();
      this.windows ??= new WindowsLocks();
      const close = await this.windows.acquire(directory, true);
      try {
        const identity = await lstat(directory, { bigint: true });
        if (!identity.isDirectory() || !identity.ino) throw changed();
        return { directory, stage: { path: directory, identity, close } };
      } catch (error) {
        await close();
        await rmdir(directory).catch(() => debugFallback('importSource.removeStage'));
        throw error;
      }
    }
    const directory = await mkdtemp(prefix);
    const st = await lstat(directory, { bigint: true });
    try {
      if (!st.isDirectory() || !st.ino) throw changed();
      const stage = await this.pin(directory, st);
      try {
        if ((st.uid !== BigInt(process.getuid!()) || (st.mode & 0o077n)) &&
            !(await hasSyntheticPermissions(stage.path))) throw changed();
        return { directory, stage };
      } catch (error) { await stage.close(); throw error; }
    } catch (error) {
      const current = await lstat(directory, { bigint: true }).catch(() => null);
      if (current?.isDirectory() && sameImportObject(current, st)) await rmdir(directory).catch(() => debugFallback('importSource.removeStage'));
      throw error;
    }
  }

  rememberDirectory(relative: string, st: BigIntStats) {
    if (!st.isDirectory()) throw changed();
    const previous = this.directories.get(relative);
    if (previous && !sameImportObject(previous, st)) throw changed();
    this.directories.set(relative, st);
  }

  private async pinnedRoot(): Promise<ImportPin> {
    if (!this.rootPins.length) {
      const volume = path.parse(this.root).root;
      let file = volume;
      const pins: ImportPin[] = [];
      try {
        for (const component of ['', ...path.relative(volume, this.root).split(path.sep).filter(Boolean)]) {
          if (component) file = path.join(file, component);
          const expected = await lstat(file, { bigint: true });
          if (!expected.isDirectory()) throw changed();
          const pin = await this.pin(file, expected);
          pins.push(pin);
          file = pin.path;
        }
        if (!sameImportObject(pins[pins.length - 1].identity, this.directories.get('')!)) throw changed();
        this.rootPins = pins;
      } catch (error) { await closePinsBestEffort(pins).catch(() => debugFallback('importSource.closePins')); throw error; }
    }
    return this.rootPins[this.rootPins.length - 1];
  }

  async openDirectory(relative: string) {
    const pins: ImportPin[] = [];
    const entries: Array<{ path: string; stat: BigIntStats }> = [{ path: this.root, stat: this.directories.get('')! }];
    let file = (await this.pinnedRoot()).path, rel = '';
    try {
      for (const component of relative.split('/').filter(Boolean)) {
        if (component === '.' || component === '..' || component !== path.basename(component)) throw changed();
        rel = rel ? rel + '/' + component : component;
        file = path.join(file, component);
        const expected = this.directories.get(rel);
        if (!expected) throw changed();
        entries.push({ path: file, stat: expected });
        const pin = await this.pin(file, expected);
        pins.push(pin);
        file = pin.path;
      }
      return {
        path: file,
        check: () => {
          for (const entry of entries) {
            if (!sameImportObject(fs.lstatSync(entry.path, { bigint: true }), entry.stat)) throw changed();
          }
        },
        close: async () => { await closePinsBestEffort(pins.splice(0)); },
      };
    } catch (error) { await closePinsBestEffort(pins).catch(() => debugFallback('importSource.closePins')); throw error; }
  }

  async withDirectory<T>(relative: string, run: (pinned: string) => Promise<T>): Promise<T> {
    const dir = await this.openDirectory(relative);
    try {
      dir.check();
      const value = await run(dir.path);
      dir.check();
      return value;
    } finally { await dir.close(); }
  }

  [Symbol.asyncDispose]() { return this.close(); }

  async close() {
    try { await closePinsBestEffort(this.rootPins.splice(0)); }
    finally { await this.windows?.close(); }
  }
}

// Capture a name only within a pinned parent. The kernel moves the entry
// itself, including a replacement link. Never follow the captured name before
// checking that it is the same regular file that was read.
export async function captureImportEntry(
  source: ImportSource, entry: string, expected: BigIntStats, hash: string,
  consume?: (captured: string, stage: string, realCaptured: string) => Promise<void>,
) {
  const parent = path.dirname(entry);
  const { directory, stage } = await source.createStage(parent);
  try {
    const named = await lstat(entry, { bigint: true });
    if (!named.isFile() || named.nlink !== 1n || !sameImportObject(named, expected)) throw changed();
    const base = path.basename(entry);
    const captured = path.join(stage.path, base);
    const realCaptured = path.join(directory, base);
    await atomicFileOps.renameNoReplace(entry, captured);
    try {
      const file = await source.pin(captured, expected);
      try {
        if (file.identity.mtimeNs !== expected.mtimeNs || file.identity.size !== expected.size ||
            (await fileIdentity(file.path)).hash !== hash) throw changed();
      } finally { await file.close(); }
      const current = await lstat(captured, { bigint: true });
      if (!current.isFile() || !sameImportObject(current, expected) || current.nlink !== 1n) throw changed();
      if (consume) await consume(captured, stage.path, realCaptured);
      else {
        await syncDirectory(stage.path);
        await syncDirectory(parent);
      }
    } catch (error) {
      try { await atomicFileOps.renameNoReplace(captured, entry); }
      catch { throw new Error(`来源发生变化，文件保存在 ${directory}`, { cause: error }); }
      throw error;
    }
  } finally {
    await stage.close();
    // rmdir only removes an empty directory, even when a writer races cleanup.
    const current = await lstat(directory, { bigint: true }).catch(() => null);
    if (current?.isDirectory() && sameImportObject(current, stage.identity)) await rmdir(directory).catch(() => debugFallback('importSource.removeStage'));
  }
}
