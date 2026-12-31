import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnlockedKeyAffectedByLock } from '../src/media/folderPrivacy.js';

test('relocking a child covers inherited grants without revoking unrelated siblings or libraries', () => {
  for (const key of ['1::', '1::Private', '1::Private/Child', '1::Private/Child/Grandchild']) {
    assert.ok(isUnlockedKeyAffectedByLock(key, 1, 'Private/Child'), key);
  }
  for (const key of ['2::', '1::Private2', '1::Private/Children', '1::Private/Sibling']) {
    assert.equal(isUnlockedKeyAffectedByLock(key, 1, 'Private/Child'), false, key);
  }
  assert.ok(isUnlockedKeyAffectedByLock('1::PRIVATE', 1, 'Private/Child', true));
});
