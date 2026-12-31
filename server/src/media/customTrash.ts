import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../services/logger.js';
import { atomicFileOps } from './atomicFile.js';
import { moveDirectoryAndRecord, transferMediaFiles } from './fileTransfer.js';
import { fileIdentity, fileRevision, syncDirectory } from './hash.js';
import { captureImportEntry, ImportSource, sameImportObject } from './importSource.js';

const log = createLogger('custom-trash');
const INFO = '.lumina-trash-info';
const DAY = 86_400_000;

export function customTrashPath(): string | undefined {
  const raw = process.env.LUMINA_TRASH_DIR?.trim();
  return raw ? path.resolve(raw) : undefined;
}

async function requireDirectory(dir: string, create: boolean) {
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('回收目录无效');
  return stat;
}

async function writeReceipt(file: string, receipt: object) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(receipt) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Persist the restoration path before removing the source. A .pending file is
 * recoverable after a crash but can never authorize automatic expiration. */
export async function moveToCustomTrash(
  src: string,
  root: string,
  originalPath = src,
  verify?: () => Promise<void>,
) {
  await requireDirectory(root, true);
  const info = path.join(root, INFO);
  await requireDirectory(info, true);
  const parsed = path.parse(originalPath);
  const source = await fs.lstat(src, { bigint: true });
  for (let suffix = 0; ; suffix++) {
    const storedName = suffix ? parsed.name + ' (' + suffix + ')' + parsed.ext : parsed.base;
    const dest = path.join(root, storedName);
    const receipt = {
      version: 1,
      originalPath: path.resolve(originalPath),
      storedName,
      deletedAt: Date.now(),
    };
    const record = path.join(info, randomUUID());
    const pending = record + '.pending';
    await writeReceipt(pending, receipt);
    let moved = source;
    let retained = false;
    try {
      await syncDirectory(info);
      await verify?.();
      if (source.isFile()) {
        try {
          await atomicFileOps.renameNoReplace(src, dest);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
          // Keep the recorded name even if a concurrent transfer wins the race.
          await transferMediaFiles(
            src,
            null,
            root,
            storedName,
            'move',
            async () => {
              moved = await fs.lstat(dest, { bigint: true });
            },
            undefined,
            true,
          );
          // A cross-volume move leaves a verified retained-original on the source volume.
          retained = true;
        }
      } else if (source.isDirectory()) {
        // A cross-device folder transfer parks the source as another retained
        // copy. Never do this to the backup being cleaned, including edits.
        const backup =
          /^\.lumina-retained-(?:folder|original)-/.test(path.basename(src)) ||
          path.basename(path.dirname(src)) === '.lumina-originals';
        await moveDirectoryAndRecord(
          src,
          dest,
          () => {},
          undefined,
          async () => {
            if (backup)
              throw new Error('回收目录与留底不在同一卷，已保留原件。请配置同卷回收目录后重试');
          },
        );
      } else if (source.isSymbolicLink()) {
        await fs.symlink(await fs.readlink(src), dest);
        await fs.unlink(src);
      } else throw new Error('不支持此文件类型');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        await fs.unlink(pending);
        continue;
      }
      // If a partial cross-volume move cannot be reconciled, preserve its receipt.
      const unchanged = await fs.lstat(src, { bigint: true }).catch(() => null);
      if (unchanged && sameImportObject(unchanged, source))
        await fs.unlink(pending).catch(() => log.debug('保留未完成的回收记录'));
      throw error;
    }
    try {
      const stored = await fs.lstat(dest, { bigint: true });
      const revision =
        stored.isFile() &&
        stored.nlink === 1n &&
        sameImportObject(stored, moved) &&
        stored.size === moved.size &&
        stored.mtimeNs === moved.mtimeNs
          ? fileRevision(stored)
          : null;
      await writeReceipt(record + '.json', { ...receipt, revision });
      await syncDirectory(info);
      await fs.unlink(pending);
    } catch {
      // Reporting failure here would make a caller retry a successful move.
      log.warn('原件已回收，请使用 .pending 记录核对恢复路径');
    }
    return { retained };
  }
}

function privateEntry(stat: BigIntStats) {
  return (
    process.platform === 'win32' ||
    (stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n)
  );
}

/** No traversal or bulk removal. Only expire intact, individually receipted
 * single-link regular files. Unknown entries, replacements and folders stay. */
export async function expireCustomTrash(
  root: string,
  days: number,
  now = Date.now(),
  signal?: AbortSignal,
) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500 || !Number.isFinite(now)) return 0;
  const cutoff = now - days * DAY;
  const info = path.join(root, INFO);
  const infoStat = await requireDirectory(info, false).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!infoStat || !privateEntry(infoStat)) return 0;
  await requireDirectory(root, false);
  const source = new ImportSource(root);
  let expired = 0;
  try {
    source.rememberDirectory(INFO, infoStat);
    await source.withDirectory('', async (trash) =>
      source.withDirectory(INFO, async (meta) => {
        for await (const entry of await fs.opendir(meta)) {
          if (signal?.aborted) break;
          if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
          const manifest = path.join(meta, entry.name);
          try {
            const stat = await fs.lstat(manifest, { bigint: true });
            if (
              !stat.isFile() ||
              stat.nlink !== 1n ||
              stat.size > 65536n ||
              !privateEntry(stat) ||
              Number(stat.ctimeMs) > cutoff
            )
              continue;
            const pin = await source.pin(manifest, stat);
            let receipt;
            try {
              receipt = JSON.parse(await fs.readFile(pin.path, 'utf8'));
            } finally {
              await pin.close();
            }
            const name = receipt?.storedName;
            if (
              receipt?.version !== 1 ||
              !Number.isSafeInteger(receipt.deletedAt) ||
              receipt.deletedAt > cutoff ||
              typeof receipt.originalPath !== 'string' ||
              !path.isAbsolute(receipt.originalPath) ||
              typeof name !== 'string' ||
              !name ||
              name.startsWith('.') ||
              /[/\\:\0]/.test(name) ||
              path.basename(name) !== name ||
              typeof receipt.revision !== 'string'
            )
              continue;
            const file = path.join(trash, name);
            const stored = await fs.lstat(file, { bigint: true });
            if (
              !stored.isFile() ||
              stored.nlink !== 1n ||
              Number(stored.ctimeMs) > cutoff ||
              fileRevision(stored) !== receipt.revision
            )
              continue;
            const pinned = await source.pin(file, stored);
            let hash;
            try {
              hash = (await fileIdentity(pinned.path, false, signal)).hash;
            } finally {
              await pinned.close();
            }
            if (signal?.aborted) break;
            await captureImportEntry(source, file, stored, hash, async (captured) => {
              signal?.throwIfAborted();
              await fs.unlink(captured);
            });
            expired++;
            if (fileRevision(await fs.lstat(manifest, { bigint: true })) === fileRevision(stat))
              await fs.unlink(manifest);
          } catch {
            log.debug('回收记录无法核实，跳过该项');
          }
        }
      }),
    );
  } finally {
    await source.close();
  }
  return expired;
}

export function startTrashRetention() {
  const root = customTrashPath();
  const raw = process.env.LUMINA_TRASH_RETENTION_DAYS?.trim();
  if (!root || !raw || !/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 36500) return;
  const days = Number(raw);
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  const sweep = () => {
    if (running || controller.signal.aborted) return;
    running = expireCustomTrash(root, days, Date.now(), controller.signal)
      .then((count) => {
        if (count) log.info('已清理过期回收文件', { count });
      })
      .catch(() => log.warn('回收目录暂不可用，已暂停本轮清理'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(sweep, DAY).unref();
  sweep();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await running;
  };
}
