import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmRemoval, deletionMessage, describeCoverage } from '../src/lib/backupReview';
import { formatFullDateTime } from '../src/lib/format';

test('backup fingerprint coverage distinguishes empty subsets, missing totals and partial verification', () => {
  const empty = { identified: 0, unverified: 0 };
  assert.equal(describeCoverage({}), null);
  assert.match(describeCoverage({ indexedCount: 0, identityCoverage: empty })!, /共 0 条索引/);
  assert.match(describeCoverage({ indexedCount: 2, identityCoverage: empty })!, /共 2 条索引。没有需要单独核验/);
  assert.match(describeCoverage({ identityCoverage: empty })!, /未提供索引总数/);
  assert.match(describeCoverage({ indexedCount: 8, identityCoverage: { identified: 2, unverified: 1 } })!,
    /共 8 条索引。单独核验指纹的记录共 3 条，已确认 2 条，无法确认 1 条/);
});

const archive = { filename: 'pre-restore-b.zip', createdAt: '2026-12-15T01:02:03Z', sizeBytes: 100, downloadUrl: '' };
const older = { ...archive, filename: 'pre-restore-a.zip' };
const backups = [{ ...archive, filename: 'manual.zip' }, archive, older];

test('deletion warns about the latest pre-restore archive even after a newer manual backup', () => {
  const warning = deletionMessage(archive, backups);
  assert.ok(warning.includes(archive.filename) && warning.includes(formatFullDateTime(archive.createdAt)));
  assert.match(warning, /最近的合并前快照.*\n删除后无法撤销/);
  assert.doesNotMatch(deletionMessage(older, backups), /最近/);
});

test('archive deletion requires elapsed delay, same selection, unchanged session and explicit approval', () => {
  const review = { archive, ready: true, session: 'a' };
  const unexpected = () => assert.fail('confirmation must remain unavailable');
  const session = () => 'a';
  assert.equal(confirmRemoval({ ...review, ready: false }, backups, session, unexpected), false);
  assert.equal(confirmRemoval(review, [{ ...archive }], session, unexpected), false);
  assert.equal(confirmRemoval(review, backups, () => 'b', unexpected), false);
  assert.equal(confirmRemoval(review, backups, session, () => false), false);
  let current = 'a';
  assert.equal(confirmRemoval(review, backups, () => current, () => { current = 'b'; return true; }), false);
  assert.equal(confirmRemoval(review, backups, session, () => true), true);
});
