// Opt-in stress test. The ordinary test suite never allocates the 10 GiB fixture.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { receiver } from './server.mjs';

const GiB = 1024 ** 3;
const bytes = 10 * GiB;
const chunkSize = 4 * 1024 ** 2;
const count = bytes / chunkSize;
const root = await mkdtemp(join(tmpdir(), 'lumina-resume-'));
const config = {
  primary: join(root, 'inbox'), backup: join(root, 'backup'),
  token: randomUUID(), syntheticOnly: true,
};
let server;
async function spaceNeeded(amount) {
  const { bavail, bsize } = await statfs(root);
  assert.ok(bavail * bsize > amount + 16 * GiB, 'Test needs 16 GiB spare in addition to the fixture');
}
async function start() {
  server = await receiver(config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
}
async function stop() {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
async function request(path, data) {
  const headers = { Authorization: 'Bearer ' + config.token };
  const part = Buffer.isBuffer(data);
  if (part) headers['X-Chunk-SHA256'] = createHash('sha256').update(data).digest('hex');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + path, {
    method: part ? 'PUT' : 'POST', headers, body: part ? data : JSON.stringify(data),
  });
  const result = await response.json();
  assert.ok(response.ok, response.status + ' ' + JSON.stringify(result));
  return result;
}
try {
  await spaceNeeded(2 * bytes);
  await mkdir(config.primary);
  await mkdir(join(config.backup, 'objects'), { recursive: true });
  const startTime = Date.now();
  const chunk = Buffer.alloc(chunkSize, 73);
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) {
    chunk.writeUInt32BE(i);
    hash.update(chunk);
  }
  const sha256 = hash.digest('hex');
  const manifest = { sha256, bytes, chunkSize };
  await start();
  const session = await request('uploads', manifest);
  assert.equal(session.totalChunks, count);
  const folder = 'uploads/' + session.uploadId + '/';
  let sent = 0;
  for (let phase = 0; phase < 2; phase++) {
    let present = new Set();
    if (phase) {
      await stop();
      await start();
      const next = await request('uploads', manifest);
      assert.equal(next.resumed, true);
      assert.equal(next.uploadId, session.uploadId);
      present = new Set(next.uploadedChunks);
      assert.equal(present.size, count / 2);
      for (let i = 0; i < count / 2; i++) assert.ok(present.has(i));
      console.log('Receiver restarted, verified parts skipped:', present.size);
    }
    for (let i = 0; i < (phase + 1) * count / 2; i++) {
      if (present.has(i)) continue;
      if (i % 128 === 0) await spaceNeeded(2 * bytes - sent);
      chunk.writeUInt32BE(i);
      await request(folder + i, chunk);
      sent += chunk.length;
      if (sent % GiB === 0) console.log('Sent GiB:', sent / GiB);
    }
  }
  assert.equal(sent, bytes);
  await spaceNeeded(bytes);
  assert.equal((await request(folder + 'complete', {})).stored, true);
  const result = await request('verify', { resources: [{ sha256, bytes, role: 'video' }] });
  assert.equal(result.complete, true);
  assert.equal(result.syntheticOnly, true);
  assert.equal(result.backupVerified, false);
  assert.equal(result.cleanupEligible, false);
  console.log('10 GiB merged and verified, no backup or cleanup eligibility.', { sent, count, ms: Date.now() - startTime });
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
