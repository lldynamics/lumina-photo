import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from './app.js';
import { issueTrayLoginCode, trayLoginAvailable } from './routes/auth.js';
import { isLoopbackAddress } from './services/cryptoAuth.js';
import { AiManager } from './ai/aiManager.js';
import { createConfig, ensureDataDirs, ensurePrivateDataRoot } from './config.js';
import { assertSqliteFts5, openDatabase } from './db/connection.js';
import { backfillShortSearchIndex } from './db/mediaFts.js';
import { initializeProtectedSchema } from './services/schemaUpgrade.js';
import { exiftool } from './media/metadata.js';
import { killActiveVideoProcesses } from './media/videoPipeline.js';
import { AutoIngestManager } from './media/autoIngest.js';
import { startTrashRetention } from './media/customTrash.js';
import { ScanManager } from './media/scanner.js';
import { LanDiscoveryService } from './services/lanDiscovery.js';
import { diskSpace, isDiskFull } from './services/diskSpace.js';
import { createLogger } from './services/logger.js';

const log = createLogger('server');

function lockDataDirectory(dir: string): DatabaseSync {
  // Keep one SQLite write transaction open on a separate database for the life of the server.
  // OS file locks are released even when the process exits unexpectedly.
  const lock = new DatabaseSync(path.join(dir, '.process-lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new Error('此数据目录已被另一个相册服务使用', { cause: error });
    }
    throw error;
  }
}

async function main() {
  assertSqliteFts5();
  const initial = createConfig();
  const dataDir = ensurePrivateDataRoot(initial.dataDir);
  const cfg = dataDir === initial.dataDir ? initial : createConfig({ dataDir });
  const dataLock = lockDataDirectory(cfg.dataDir);
  ensureDataDirs(cfg);

  const db = openDatabase(cfg.dbPath);
  const recoveryPoint = await initializeProtectedSchema(cfg, db);
  if (recoveryPoint) log.info('已保留升级前完整快照', { name: recoveryPoint.name });

  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const autoIngest = new AutoIngestManager(db, cfg, scanner, { ai });
  const lan = new LanDiscoveryService();
  const shortSearchAbort = new AbortController();
  let shortSearchBackfill: Promise<void> | null = null;
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  let stopTrashRetention: ReturnType<typeof startTrashRetention>;
  let shuttingDown = false;
  const runCleanup = async (label: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (err) {
      log.error(`关闭时发生错误 (${label})`, { err });
    }
  };
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shortSearchAbort.abort();
    console.log(`\n正在关闭 Lumina 相册 (${signal})...`);
    if (stopTrashRetention) await runCleanup('trash', stopTrashRetention);
    await runCleanup('video', () => killActiveVideoProcesses());
    if (app) await runCleanup('http', () => app!.close());
    await runCleanup('autoIngest', () => autoIngest.stopAll());
    await runCleanup('ai', () => ai.stopAll());
    await runCleanup('scanner', () => scanner.stopAll());
    if (shortSearchBackfill) await runCleanup('shortSearch', () => shortSearchBackfill!);
    await runCleanup('lan', () => lan.stop());
    await runCleanup('exiftool', () => exiftool.end());
    await runCleanup('optimize', () => db.exec('PRAGMA optimize'));
    await runCleanup('db', () => db.close());
    await runCleanup('dataLock', () => dataLock.close());
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  if (process.env.LUMINA_SUPERVISED === '1') {
    process.once('disconnect', () => void shutdown('supervisor-disconnect'));
    if (!process.connected) {
      await shutdown('supervisor-disconnect');
      return;
    }
  }

  app = await buildApp(cfg, db, scanner, lan, ai, autoIngest);
  if (shuttingDown) return;

  let trayLoginEnabled = false;
  if (process.env.LUMINA_SUPERVISED === '1' && process.connected) {
    app.addHook('onResponse', async req => {
      if (!shuttingDown && trayLoginEnabled && process.connected && req.routeOptions.url === '/api/auth/passcode') {
        process.send?.({ type: 'trayLoginStatus', available: trayLoginAvailable(cfg, db) }, () => {});
      }
    });
    process.on('message', message => {
      if (shuttingDown || !process.connected || !trayLoginEnabled || message !== 'copyTrayLogin') return;
      const code = issueTrayLoginCode(cfg, db);
      process.send?.({ type: 'trayLogin', code }, () => {});
    });
  }

  await app.listen({ host: cfg.host, port: cfg.port });
  if (shuttingDown) return;
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定服务监听地址');
  const { port: boundPort, address: boundHost } = addr;
  const tlsEnabled = Boolean(cfg.tlsCertPath);
  if (!tlsEnabled && cfg.allowInsecureLan) {
    log.warn('已显式允许非本机 HTTP，连接本身不加密；请确认网络或代理提供加密。');
  }
  lan.startMdns(boundPort, boundHost, tlsEnabled);
  scanner.startWatchers();
  autoIngest.startWatchers();
  stopTrashRetention = startTrashRetention();
  scanner.processPendingThumbnails().catch((err) => {
    log.error('Background thumbnail resume failed', { err });
  });
  shortSearchBackfill = resumeSearchIndex().catch((err) => {
    log.error('Short-term search index backfill failed', { err });
  });
  async function resumeSearchIndex() {
    const space = diskSpace(cfg);
    const stopped = () => shortSearchAbort.signal.aborted;
    while (!stopped()) {
      try {
        await backfillShortSearchIndex(db, shortSearchAbort.signal, () => space.wait(stopped));
        return;
      } catch (err) {
        if (!isDiskFull(err)) throw err;
        space.reportFull();
      }
    }
  }

  const netInfo = await lan.getNetworkInfo(boundPort, cfg.host, { tlsEnabled, publicOrigin: cfg.publicOrigin });

  console.log('\n==================================================');
  console.log('  Lumina 相册 已启动');
  console.log('==================================================');
  if (netInfo.localUrl) console.log(`  本机访问:   ${netInfo.localUrl}`);
  if (netInfo.publicUrl) console.log(`  配置的 HTTPS 访问地址: ${netInfo.publicUrl}`);
  if (tlsEnabled) console.log('  HTTPS 客户端必须信任证书，并使用证书中包含的主机名。');
  if (netInfo.mdnsUrl) {
    console.log(`  局域网域名: ${netInfo.mdnsUrl}`);
  }
  if (netInfo.lanAddresses.length > 0) {
    for (const addr of netInfo.lanAddresses) {
      console.log(`  局域网 IP:  ${addr.url} (${addr.interfaceName})`);
    }
  }
  console.log(`  数据目录:   ${cfg.dataDir}`);
  console.log('==================================================\n');

  if (shuttingDown) return;
  trayLoginEnabled = !!netInfo.localUrl && isLoopbackAddress(new URL(netInfo.localUrl).hostname.replace(/^\[|\]$/g, ''));
  if (process.connected) process.send?.({
    type: 'ready',
    trayLoginAvailable: trayLoginEnabled && trayLoginAvailable(cfg, db),
    port: boundPort,
    host: boundHost,
    dataDir: cfg.dataDir,
    tlsEnabled,
    localUrl: netInfo.localUrl,
    publicUrl: netInfo.publicUrl,
    mdnsUrl: netInfo.mdnsUrl,
    lanUrl: netInfo.lanAddresses[0]?.url ?? null,
    lanAddresses: netInfo.lanAddresses.map((a) => ({
      url: a.url,
      interfaceName: a.interfaceName,
    })),
    tailscaleUrl: netInfo.tailscaleAddress?.url ?? null,
  }, () => {});
}

main().catch((err) => {
  console.error('Lumina 相册 启动失败:', err);
  if (process.connected) process.send?.({
    type: 'error',
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
