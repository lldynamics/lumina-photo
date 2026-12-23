import type { SystemDiagnostics } from './types';

type Schedule = Pick<SystemDiagnostics, 'scanIntervalMin' | 'autoBackupIntervalHours' | 'autoBackupKeep'>;

// Only include the three numeric schedule values. Actual paths stay on the diagnostics page.
export function serverEnvExample(settings: Schedule): string {
  const interval = (n: number, min: number, max: number, fallback: number) =>
    Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  return [
    `LUMINA_SCAN_INTERVAL_MIN=${interval(settings.scanIntervalMin, 5, 1440, 60)}`,
    `LUMINA_AUTO_BACKUP_INTERVAL_HOURS=${interval(settings.autoBackupIntervalHours, 1, 720, 24)}`,
    `LUMINA_AUTO_BACKUP_KEEP=${interval(settings.autoBackupKeep, 1, 50, 7)}`,
    '# LUMINA_TRASH_DIR=/photos/.lumina-trash',
  ].join('\n') + '\n';
}
