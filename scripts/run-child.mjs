import { debuglog } from 'node:util';
import { spawn } from 'node:child_process';
import path from 'node:path';

const debugFallback = debuglog('lumina');

// Run npm and its compiler / postinstall descendants as one cancellable job.
// Wait for the pipes to close before recovering or removing a build stage.
/**
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?:string,env?:NodeJS.ProcessEnv,signal?:AbortSignal,onOutput?:(chunk:Buffer)=>void,timeoutMs?:number}} [options]
 */
export function runChild(command, args, { cwd, env, signal, onOutput, timeoutMs = 15 * 60_000 } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd, env, stdio: ['ignore','pipe','pipe'], detached: posix, windowsHide: true,
    });
    let failure, forceTimer, settled = false;
    const settle = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal?.removeEventListener('abort', abort);
      if (err) reject(err);
      else resolve();
    };
    const terminate = (reason) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) {
        settle(failure);
        return;
      }
      if (posix) {
        const send = sig => {
          try { process.kill(-child.pid, sig); }
          catch (error) { if (error.code !== 'ESRCH') child.kill(sig); }
        };
        send('SIGTERM');
        forceTimer = setTimeout(() => send('SIGKILL'), 1500);
      } else {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const killer = spawn(taskkill, ['/PID',String(child.pid),'/T','/F'], {
          stdio: 'ignore', windowsHide: true, timeout: 2000,
        });
        killer.on('error', () => child.kill('SIGKILL'));
        killer.on('close', code => { if (code !== 0) child.kill('SIGKILL'); });
      }
    };
    const abort = () => terminate(signal.reason ?? new Error('操作已取消'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => terminate(new Error('子任务执行超时，请检查运行日志')), timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('error', terminate);
      stream.on('data', chunk => {
        try {
          if (onOutput) onOutput(chunk);
          else (stream === child.stdout ? process.stdout : process.stderr).write(chunk);
        } catch (error) { terminate(error); }
      });
    }
    child.on('error', err => {
      failure ??= err;
      if (!child.pid) settle(failure);
    });
    child.once('close', (code, exitSignal) => {
      if (failure) {
        // A descendant can ignore SIGTERM and close its inherited pipes.
        if (posix && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group drained */ debugFallback('run-child.stopProcessGroup'); }
        }
        settle(failure);
      } else if (code === 0) settle(null);
      else settle(new Error(`子任务退出 (${exitSignal ?? code})`));
    });
  });
}
