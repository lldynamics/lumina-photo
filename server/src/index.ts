import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from './app.js';
import { AiManager } from './ai/aiManager.js';
import { createConfig, ensureDataDirs, ensurePrivateDataRoot } from './config.js';
import { assertSqliteFts5, openDatabase } from './db/connection.js';
import { backfillShortSearchIndex } from './db/mediaFts.js';
import { initializeDesktopDatabase } from './db/desktopUpgrade.js';
import { initSchema } from './db/schema.js';
import { exiftool } from './media/metadata.js';
import { killActiveVideoProcesses } from './media/videoPipeline.js';
import { AutoIngestManager } from './media/autoIngest.js';
import { ScanManager } from './media/scanner.js';
import { LanDiscoveryService } from './services/lanDiscovery.js';
import { diskSpace, isDiskFull } from './services/diskSpace.js';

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
  if (process.env.LUMINA_BUNDLED_RUNTIME === '1') {
    await initializeDesktopDatabase(db, cfg.backupsDir);
  } else {
    initSchema(db);
  }

  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const autoIngest = new AutoIngestManager(db, cfg, scanner, { ai });
  const lan = new LanDiscoveryService();

  const app = await buildApp(cfg, db, scanner, lan, ai, autoIngest);

  await app.listen({ host: cfg.host, port: cfg.port });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定服务监听地址');
  const { port: boundPort, address: boundHost } = addr;
  const tlsEnabled = Boolean(cfg.tlsCertPath);
  if (!tlsEnabled && cfg.allowInsecureLan) {
    console.warn('警告：已显式允许非本机 HTTP，连接本身不加密；请确认网络或代理提供加密。');
  }
  lan.startMdns(boundPort, boundHost, tlsEnabled);
  scanner.startWatchers();
  autoIngest.startWatchers();
  scanner.processPendingThumbnails().catch((err) => {
    console.error('[thumbs] Background resume failed:', err);
  });
  const shortSearchAbort = new AbortController();
  const shortSearchBackfill = resumeSearchIndex().catch((err) => {
    console.error('[search] Short-term index backfill failed:', err);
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
  console.log('  自己用的一个相册 已启动');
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

  process.send?.({
    type: 'ready',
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
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shortSearchAbort.abort();
    console.log(`\n正在关闭 自己用的一个相册 (${signal})...`);
    try {
      killActiveVideoProcesses();
      await app.close();
      await autoIngest.stopAll();
      await ai.stopAll();
      await scanner.stopAll();
      await shortSearchBackfill;
      lan.stop();
      await exiftool.end();
      try {
        db.exec('PRAGMA optimize');
      } catch {
        // ignore optimize error on shutdown
      }
      db.close();
      dataLock.close();
    } catch (err) {
      console.error('关闭时发生错误:', err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('自己用的一个相册 启动失败:', err);
  process.send?.({
    type: 'error',
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
