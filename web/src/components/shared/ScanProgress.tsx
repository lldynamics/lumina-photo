import { scanProgress } from '../../lib/backgroundTasks';
import type { ScanProgressEvent } from '../../lib/types';

export function ScanProgress({ scan }: { scan: ScanProgressEvent }) {
  const task = scanProgress(scan);
  if (!task) return null;
  return (
    <div className="space-y-1.5">
      <p className="tabular-nums">{task.label}</p>
      <progress aria-label="扫描进度" className="block w-full h-1.5 accent-blue-600" {...task.progress} />
    </div>
  );
}
