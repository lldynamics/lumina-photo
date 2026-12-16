import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transferLaunchFolder } from '../src/lib/mobileOrganize';

test('transfer links resolve the exact visible destination, including roots and non-ASCII folder names', () => {
  const target = { libraryId: 9, libraryName: '照片', folderPath: '我的/夏天 & 海', label: '', depth: 1, totalCount: 3 };
  const url = '?section=folderAlbum&libraryId=9&folderPath=' + encodeURIComponent(target.folderPath);
  assert.equal(transferLaunchFolder(url, [target]), target);
  assert.equal(transferLaunchFolder(url, [{ ...target, isLockedSealed: true }]), null);
  assert.equal(transferLaunchFolder(url, [{ ...target, libraryId: 4 }]), null);
  assert.equal(transferLaunchFolder('?section=folderAlbum&libraryId=9', [{ ...target, folderPath: '' }])?.libraryId, 9);
});
