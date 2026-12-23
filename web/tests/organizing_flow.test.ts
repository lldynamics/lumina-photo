import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyResults } from '../src/lib/emptyResults.ts';
import { ruleLabels, inheritedScope, ruleScope } from '../src/lib/smartRules.ts';
import { intersectToolbarFilter } from '../src/lib/timelineFilter.ts';
import { reviewedVersions, REVIEW_LIMIT } from '../src/lib/trashReview.ts';
import { receiptProgress } from '../src/lib/backupCleanup.ts';
import { parseEnv } from 'node:util';
import { serverEnvExample } from '../src/lib/serverEnv.ts';
import { settingsGroups, SETTINGS_GROUPS } from '../src/lib/settingsGroups.ts';
import type { MediaItem } from '../src/lib/types.ts';

describe('collection browsing and review', () => {
  const base = { section: 'inbox' as const, sectionTitle: '待整理', hasFilters: true, videoOnly: true,
    search: '', includeSubfolders: true, missingRule: false, inboxCount: 28 };
  it('keeps a filtered inbox distinct from an empty inbox and never invents a count', () => {
    const state = emptyResults(base);
    assert.equal(state.title, '没有待整理的视频');
    assert.match(state.detail, /28/);
    assert.equal(state.clear, '查看全部 28 项');
    assert.equal(state.detail, '另有 28 张照片待整理。');
    assert.doesNotMatch(emptyResults({ ...base, inboxCount: 0 }).title, /清空/);
    assert.doesNotMatch(emptyResults({ ...base, hasFilters: false, inboxCount: undefined }).title, /清空/);
    assert.equal(emptyResults({ ...base, hasFilters: false, inboxCount: 0 }).title, '待整理已清空');
    const trash = emptyResults({ ...base, section: 'trash', sectionTitle: '回收站', trashCount: 4 });
    assert.equal(trash.canSearchAll, false);
    assert.doesNotMatch(trash.title, /空的/);
  });
  it('preserves the keyword and folder context when broadening deliberately', () => {
    const result = emptyResults({ ...base, section: 'folderAlbum', videoOnly: false, sectionTitle: '海岛日落', search: 'Big Sur', folderCount: 9 });
    assert.match(result.title, /海岛日落.*Big Sur/);
    assert.match(result.detail, /9 项/);
    assert.equal(result.query, 'Big Sur');
    assert.ok(result.canSearchAll);
    const missing = emptyResults({ ...base, section: 'smartAlbum', missingRule: true, savedQuery: 'Big Sur' });
    assert.equal(missing.canSearchAll, false);
    assert.match(missing.title, /不可用/);
  });
  it('displays inherited conditions, preserves them by default and clears only an explicitly changed scope', () => {
    const saved = { libraryId: 7, folderPath: '海岛日落', includeSubfolders: true, personId: 4, inboxOnly: true, albumId: 8, includeSubAlbums: false, namedLocationOnly: true, overviewBucket: '2026-10' };
    assert.deepEqual(inheritedScope({ ...saved, allPhotosView: true, search: 'Big Sur' }), saved);
    assert.deepEqual(ruleScope('current', saved, false), { ...saved, includeSubfolders: false });
    assert.deepEqual(ruleScope('all', saved, true), {});
    assert.deepEqual(ruleScope('library:2', saved, true), { libraryId: 2 });
    assert.deepEqual(ruleScope('3::', saved, false), { libraryId: 3, folderPath: '', includeSubfolders: false });
    assert.deepEqual(ruleScope('invalid', saved, true), { matchNone: true });
    assert.deepEqual(ruleScope('current', { matchNone: true }, true), { matchNone: true });
    assert.deepEqual(ruleScope('current', { folderPath: '照片' }, true), { matchNone: true });
    assert.deepEqual(ruleScope('1.5::资料', undefined, true), { matchNone: true });
    const labels = ruleLabels({ ...saved, search: 'Big Sur', maxFileSizeBytes: 1048576 }, '主图库', '旅行').join(' ');
    for (const part of ['主图库', '海岛日落', '含子相册', '人物 #4', '待整理', '旅行', '仅本集', 'Big Sur', '≤ 1 MB']) assert.ok(labels.includes(part));
    const rule = { ...saved, mediaType: 'photo' as const };
    assert.equal(intersectToolbarFilter(rule, { mediaType: 'video' }, 'smartAlbum').matchNone, true);
    assert.deepEqual(intersectToolbarFilter(rule, {}, 'smartAlbum'), rule);
  });
  it('rejects stale, incomplete, duplicate or changed selections before a checked trash request', () => {
    const a = { id: 1, libraryId: 2, filename: 'A.jpg', fileSize: 100, mediaType: 'photo', hasLivePhoto: true, isFavorite: false, mtimeMs: 5 } as MediaItem;
    const b = { ...a, id: 2, filename: 'B.jpg' };
    const rows = reviewedVersions([a, b], [b, { ...a, contentKey: 'a'.repeat(64) }]);
    assert.equal(rows[0].contentKey, 'a'.repeat(64));
    assert.equal(rows[1].id, b.id);
    for (const patch of [{ isFavorite: true }, { fileSize: 150 }, { isMissing: true }, { deletedAt: 'now' },
      { mtimeMs: 6 }, { libraryId: 3 }, { filename: 'C.jpg' }, { hasLivePhoto: false }]) {
      assert.throws(() => reviewedVersions([a], [{ ...a, ...patch }]));
    }
    assert.throws(() => reviewedVersions([a, b], [a]));
    assert.throws(() => reviewedVersions([a, a], [a]));
    assert.throws(() => reviewedVersions(Array.from({ length: REVIEW_LIMIT + 1 }, (_, i) => ({ ...a, id: i + 1 })), []));
  });
  it('never grants phone cleanup from an import log, including a failed receipt containing an old verification flag', () => {
    const row = { source: 'iphone', status: 'success', backupVerified: true };
    assert.deepEqual(receiptProgress(row)?.map(s => s.done), [true, true, true, false]);
    assert.deepEqual(receiptProgress({ ...row, backupVerified: false })?.map(s => s.done), [true, true, false, false]);
    for (const status of ['failed', 'partial', 'cancelled']) {
      assert.ok(receiptProgress({ ...row, status })?.every(s => !s.done));
    }
    assert.equal(receiptProgress({ ...row, source: 'web' }), null);
  });
  it('searches six groups without surfacing hidden administrative panels', () => {
    const all = SETTINGS_GROUPS.flatMap(group => group.ids.map(id => ({ id, label: '', subtitle: '' })));
    assert.equal(settingsGroups(all).length, 6);
    assert.equal(new Set(all.map(x => x.id)).size, all.length);
    for (const [query, target] of [['访问锁', 'privacy'], ['缓存', 'diagnostics'], ['手机 配对', 'mobileBackup'], ['ocr', 'ai'], ['分享链接', 'shares'], ['暗色', 'appearance']]) {
      assert.equal(settingsGroups(all, query)[0].items[0].id, target);
    }
    assert.deepEqual(settingsGroups(all.filter(x => x.id === 'appearance'), '配对'), []);
    assert.deepEqual(settingsGroups(all, '.env').flatMap(g => g.items.map(x => x.id)), ['mobileBackup', 'diagnostics']);
    assert.deepEqual(settingsGroups(all.filter(x => x.id === 'appearance'), '高级配置'), []);
  });
  it('copies only valid schedule values, keeping host-specific paths out of the sample', () => {
    const current = { scanIntervalMin: 30, autoBackupIntervalHours: 72, autoBackupKeep: 5, trashDir: '/private/path' };
    const file = serverEnvExample(current);
    assert.ok(!file.includes(current.trashDir));
    assert.deepEqual({ ...parseEnv(file) }, {
      LUMINA_SCAN_INTERVAL_MIN: '30', LUMINA_AUTO_BACKUP_INTERVAL_HOURS: '72', LUMINA_AUTO_BACKUP_KEEP: '5',
    });
    const sample = serverEnvExample({ scanIntervalMin: 0, autoBackupIntervalHours: 0, autoBackupKeep: 51 });
    assert.deepEqual({ ...parseEnv(sample) }, {
      LUMINA_SCAN_INTERVAL_MIN: '60', LUMINA_AUTO_BACKUP_INTERVAL_HOURS: '24', LUMINA_AUTO_BACKUP_KEEP: '7',
    });
  });
});

it('intersects temporary advanced conditions without widening the original date range', () => {
  const saved = { dateFrom: '2025-03-01', dateTo: '2025-08-01', hasLivePhotoOnly: true };
  const narrowed = intersectToolbarFilter(saved, { dateFrom: '2025-01-01', dateTo: '2025-06-01',
    groupPhotosOnly: true, city: '杭州', outsideAlbumsOnly: true });
  assert.deepEqual(narrowed, { ...saved, dateTo: '2025-06-01', groupPhotosOnly: true, city: '杭州', outsideAlbumsOnly: true });
  assert.ok(intersectToolbarFilter(saved, { dateFrom: '2025-09-01' }).matchNone);
  assert.equal(saved.dateTo, '2025-08-01');
});
