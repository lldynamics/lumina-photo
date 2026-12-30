import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { decodeNavFromSearch, encodeNavToUrl } from '../src/lib/navUrl';
import { resolveLocale, translate } from './fixtures/legacyLocale';
import { createTestDom } from './fixtures/dom';

test('URL deep linking encodes and decodes views while redacting locked folders', () => {
  assert.equal(
    encodeNavToUrl({
      section: 'all',
      activeFolder: null,
      activeAlbumId: null,
      activeSmartAlbumId: null,
      activePersonId: null,
      activeTagPath: null,
    }),
    '/',
  );

  const albumUrl = encodeNavToUrl({
    section: 'album',
    activeFolder: null,
    activeAlbumId: 42,
    activeSmartAlbumId: null,
    activePersonId: null,
    activeTagPath: null,
  });
  assert.equal(albumUrl, '/?view=album&album=42');
  assert.deepEqual(decodeNavFromSearch('?view=album&album=42'), {
    section: 'album',
    activeFolder: null,
    activeAlbumId: 42,
    activeSmartAlbumId: null,
    activePersonId: null,
    activeTagPath: null,
  });

  const personUrl = encodeNavToUrl({
    section: 'people',
    activeFolder: null,
    activeAlbumId: null,
    activeSmartAlbumId: null,
    activePersonId: 9,
    activeTagPath: null,
  });
  assert.equal(personUrl, '/?view=people&person=9');
  assert.equal(decodeNavFromSearch('?view=people&person=9')?.activePersonId, 9);

  // Public folder encodes lib + folder; locked folder redacts both path and library.
  const folderNav = {
    section: 'folderAlbum' as const,
    activeFolder: { libraryId: 2, folderPath: '2025/京都' },
    activeAlbumId: null,
    activeSmartAlbumId: null,
    activePersonId: null,
    activeTagPath: null,
  };
  const publicFolderUrl = encodeNavToUrl(folderNav, { redactFolder: false });
  assert.ok(publicFolderUrl.includes('lib=2'));
  assert.deepEqual(decodeNavFromSearch(publicFolderUrl.slice(1))?.activeFolder, {
    libraryId: 2,
    folderPath: '2025/京都',
  });

  const redactedUrl = encodeNavToUrl(folderNav, { redactFolder: true });
  assert.equal(redactedUrl, '/?view=folderAlbum');
  assert.ok(!redactedUrl.includes('京都'), 'locked folder path must never leak into URL');

  // Malformed or unknown views safely return null.
  assert.equal(decodeNavFromSearch('?view=unknown'), null);
  assert.equal(decodeNavFromSearch('?view=album&album=abc'), null);
});

test('legacy label conversions preserve their original behavior', () => {
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveLocale('en', 'zh-CN'), 'en');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN');

  assert.equal(translate('zh-CN', '全部照片'), '全部照片');
  assert.equal(translate('en', '全部照片'), 'All Photos');
  assert.equal(translate('en', '活跃会话'), 'Active Sessions');
  assert.equal(translate('en', '完整数据库快照'), 'Full Database Snapshots');
  assert.equal(translate('en', '未收录词条'), '未收录词条');
});

test('a saved English preference no longer switches only part of the interface', async t => {
  const { root, mount } = await createTestDom(t);
  localStorage.setItem('lumina.locale', 'en');
  const { api } = await import('../src/lib/api');
  const { ActiveSessionsPanel } = await import('../src/components/SecurityGovernanceSection');
  const fetchSessions = t.mock.method(api, 'getActiveSessions', async () => ({ sessions: [] }));
  await act(async () => root.render(createElement(ActiveSessionsPanel)));
  const refresh = mount.querySelector('button')!;
  assert.equal(refresh.textContent, '刷新');
  assert.notEqual(refresh.textContent, translate('en', '刷新'));
  await act(async () => refresh.click());
  assert.equal(fetchSessions.mock.callCount(), 2);
  assert.match(mount.textContent!, /暂无其他活跃会话/);
});
