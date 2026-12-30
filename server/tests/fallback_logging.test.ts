import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { recordAuditLog } from '../src/services/auditLog.js';

test('optional audit failures log a static operation once in debug mode without private values', (t) => {
  const db = new DatabaseSync(':memory:');
  const env = { level: process.env.LUMINA_LOG_LEVEL, format: process.env.LUMINA_LOG_FORMAT };
  t.after(() => {
    db.close();
    if (env.level === undefined) delete process.env.LUMINA_LOG_LEVEL;
    else process.env.LUMINA_LOG_LEVEL = env.level;
    if (env.format === undefined) delete process.env.LUMINA_LOG_FORMAT;
    else process.env.LUMINA_LOG_FORMAT = env.format;
  });
  const sink = t.mock.method(console, 'log', () => {});
  const record = () =>
    recordAuditLog(db, {
      actorUsername: 'synthetic-user',
      actorRole: 'member',
      action: 'edit',
      target: '/synthetic/photos/img.jpg',
    });
  process.env.LUMINA_LOG_FORMAT = 'text';
  process.env.LUMINA_LOG_LEVEL = 'info';
  record();
  assert.equal(sink.mock.callCount(), 0);
  process.env.LUMINA_LOG_LEVEL = 'debug';
  record();
  record();
  assert.deepEqual(
    sink.mock.calls.map((call) => call.arguments),
    [['[fallback] auditLog.recordEvent']],
  );
});
