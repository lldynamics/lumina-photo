import { spawnSync } from 'node:child_process';

/** Run independent suites in order. Ordinary failures must not mask later results. */
export function runSuites(suites, run = spawnSync) {
  let exitCode = 0;
  const failures = [];
  for (const { name, args, cwd } of suites) {
    console.log('\n▶ ' + name);
    const { status, signal, error } = run(process.execPath, args, {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (status === 0 && !error) continue;
    const reason = error?.message ?? signal ?? status ?? 'unknown';
    failures.push(name + ' (' + reason + ')');
    if (signal === 'SIGINT' || signal === 'SIGTERM') {
      exitCode = signal === 'SIGINT' ? 130 : 143;
      break;
    }
    exitCode ||= status || 1;
  }
  if (failures.length) console.error('\n失败的测试组：' + failures.join('、'));
  return exitCode;
}
