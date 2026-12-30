import type { DatabaseSnapshotResponse } from '../lib/types';
import { formatBytes, formatFullDateTime } from '../lib/format';
import { Notice } from './shared/ui';

const free = (bytes: number | null) => bytes === null ? '未知' : formatBytes(bytes);
const date = (value: string | null) => value ? formatFullDateTime(value) : '暂无';

export function BackupHealthPanel({ items, health }: DatabaseSnapshotResponse) {
  const { originals, storage, receipts, metadata, schedule, rehearsal } = health;
  const verified = items.filter(i => i.verified);
  const invalid = items.filter(i => i.status === 'missing' || i.status === 'invalid').length;
  const pending = items.length - verified.length - invalid;
  const alerts: string[] = [];
  if (storage.low) alerts.push('磁盘空间紧张，请先扩容或整理空间。');
  if (storage.sameVolume) alerts.push('数据库与备份在同一卷，请另存到独立存储。');
  if (originals.missing) alerts.push('请检查图库挂载并重新扫描缺失原片。');
  if (invalid) alerts.push('请保留异常目录并检查备份卷，补建可用快照。');
  if (!verified.length && !health.running) alerts.push(pending ? '请先核验现有快照。' : '请创建完整快照。');
  if (schedule.lastFailure) alerts.push('上次自动任务异常，请检查磁盘空间与服务日志。');
  if (rehearsal && !rehearsal.ok) alerts.push('最近一次隔离恢复失败，请重新核验后再演练。');
  return (
    <section aria-label="备份健康" className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {[
          ['图库原片', originals.indexed + ' 条索引 · ' + formatBytes(originals.bytes), '最近扫描标记缺失 ' + originals.missing + ' 条，原片须另存'],
          ['近 90 天 iPhone 回执', '双份已核验 ' + receipts.verified + ' · 待核验 ' + receipts.pending,
            '失败或部分完成 ' + receipts.failures + ' · 回执数不代表全库覆盖率'],
          ['完整快照', '可用 ' + verified.length + ' · 待核验 ' + pending + ' · 异常 ' + invalid,
            '最近可用 ' + date(verified[0]?.createdAt ?? null)],
          ['可用空间', '数据卷 ' + free(storage.dataFree) + ' · 备份卷 ' + free(storage.backupFree),
            storage.sameVolume === null ? '卷状态未知' : storage.sameVolume ? '同一文件系统' : '不同文件系统，仍需确认物理存储独立'],
        ].map(([label, value, detail]) => (
          <div key={label} className="rounded-xl bg-zinc-50 dark:bg-zinc-800/60 px-3 py-2.5 space-y-1">
            <h3 className="text-zinc-500 dark:text-zinc-400">{label}</h3>
            <p className="font-semibold tabular-nums">{value}</p>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-300">{detail}</p>
          </div>
        ))}
      </div>
      <div className="space-y-1 leading-relaxed">
        <p>整库自动快照 · {schedule.intervalHours
          ? '每 ' + schedule.intervalHours + ' 小时，保留 ' + schedule.keep + ' 份可用副本，下次到期 ' + date(schedule.nextDueAt)
          : '未启用，可在服务端设置 LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS'}</p>
        <p>整理数据 ZIP · {metadata.intervalHours ? '每 ' + metadata.intervalHours + ' 小时' : '自动备份未启用'} · 最近自动归档 {date(metadata.lastAutomaticAt)}</p>
        <p>隔离恢复演练 · {rehearsal
          ? date(rehearsal.at) + (rehearsal.ok ? ' 通过' : ' 失败') + (items.some(i => i.revision === rehearsal.revision) ? '' : '（该副本已变更或移除）')
          : '尚未演练'} · 仅复制并核验数据库，不覆盖当前数据或检查原片。</p>
      </div>
      <Notice tone="warn">{alerts.length ? alerts.join(' ') : null}</Notice>
    </section>
  );
}
