import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { isDatabaseBusy, openDatabase, withTransactionWhenReady } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-write-lock-'));
  const cfg = createConfig({ dataDir: root, port: 0, adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const writer = openDatabase(cfg.dbPath);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    writer.close();
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, writer, app };
}

test('another SQLite writer leaves the HTTP loop available and the mutation runs exactly once after release', async (t) => {
  const { db, writer, app } = await fixture(t);
  const events: string[] = [];
  let release!: Promise<void>;
  const started = performance.now();
  app.post(
    '/api/fixture-writer',
    {
      config: { minRole: 'admin' },
      preValidation: async () => {
        writer.exec('BEGIN IMMEDIATE');
        release = new Promise<void>((resolve, reject) => {
          setTimeout(async () => {
            try {
              const health = await app.inject('/api/health');
              assert.equal(health.statusCode, 200);
              events.push('health');
              writer.exec('COMMIT');
              events.push('released');
              resolve();
            } catch (error) {
              reject(error);
            }
          }, 60);
        });
      },
    },
    async () => {
      events.push('handler');
      db.exec('CREATE TABLE fixture_once(value TEXT)');
      return { ok: true };
    },
  );
  const response = await app.inject({ method: 'POST', url: '/api/fixture-writer' });
  await release;
  t.diagnostic(
    JSON.stringify({
      events,
      elapsedMs: Math.round(performance.now() - started),
      status: response.statusCode,
    }),
  );
  assert.equal(response.statusCode, 200);
  assert.deepEqual(events, ['health', 'released', 'handler']);
  assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 250);
});

test('busy retries are bounded, restore connection settings, and never replay an entered transaction or handler', async (t) => {
  const { db, writer, app } = await fixture(t);
  db.exec('PRAGMA busy_timeout = 71; CREATE TABLE fixture_log(name TEXT)');
  const timeout = () => db.prepare('PRAGMA busy_timeout').get()?.timeout;
  writer.exec('BEGIN IMMEDIATE');
  let changes = 0;
  try {
    const attempt = withTransactionWhenReady(db, () => changes++, { timeoutMs: 35 });
    assert.equal(timeout(), 71);
    await assert.rejects(attempt, isDatabaseBusy);
    assert.equal(changes, 0);
    const stop = new AbortController();
    const interrupted = withTransactionWhenReady(db, () => changes++, { signal: stop.signal });
    stop.abort();
    await assert.rejects(interrupted, { name: 'AbortError' });
    assert.equal(timeout(), 71);
    assert.equal(changes, 0);
  } finally {
    writer.exec('ROLLBACK');
  }
  const busy = Object.assign(new Error('busy after dispatch'), { errcode: 517 });
  await assert.rejects(
    withTransactionWhenReady(db, () => {
      changes++;
      db.exec("INSERT INTO fixture_log VALUES ('rollback')");
      throw busy;
    }),
    isDatabaseBusy,
  );
  assert.equal(changes, 1);
  assert.equal(timeout(), 71);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM fixture_log').get()?.count, 0);
  app.post('/api/fixture-race', { config: { minRole: 'member' } }, async () => {
    changes++;
    throw busy;
  });
  const response = await app.inject({ method: 'POST', url: '/api/fixture-race' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '1');
  assert.equal(changes, 2);
});
