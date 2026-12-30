import { selectionBatch } from '../../shared/exportSelection.ts';
import { timelineGroupKey } from '../src/lib/timelineLayoutEngine.ts';
import { intersectToolbarFilter } from '../src/lib/timelineFilter.ts';
import { buildFilterQuery } from '../src/lib/api.ts';
import { createHash, createHmac } from 'node:crypto';
import { galleryFetch, galleryReadUrl } from '../src/lib/gallerySession.ts';
import { fingerprintUpload } from '../src/lib/uploadFingerprint.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findFolderNode, flattenFolderTrees } from '../src/lib/folderTree.ts';
import {
  formatBytes,
  formatDuration,
  formatMonthLabel,
  mediaHlsUrl,
  mediaLiveBundleUrl,
  mediaLiveVideoUrl,
  mediaOriginalUrl,
  mediaVideoUrl,
  supportsNativeHls,
  svgToDataUrl,
} from '../src/lib/format.ts';
import {
  chooseShareBaseUrl,
  isLoopbackHost,
  isUnencryptedRemoteUrl,
  shareQrMatchesLink,
} from '../src/lib/shareUrl.ts';
import { computeJustifiedLayout } from '../src/lib/justifiedLayout.ts';
import {
  computeFitView,
  computeViewportBounds,
  formatTileUrl,
  getVisibleTiles,
  isPointInBounds,
  latLngToWorldPx,
  worldPxToLatLng,
} from '../src/lib/mapProjection.ts';
import { getUserPermissions } from '../src/lib/permissions.ts';
import {
  normalizeUserPreferences,
  resolveTheme,
  resolveThemeColor,
  resolveThemeIsDark,
  validateTileUrlTemplate,
} from '../src/lib/preferences.ts';
import type { LibraryFolderTree, MediaItem } from '../src/lib/types.ts';

it('only applies All Photos folder preferences to browsing, including after clearing a search', () => {
  const query = (search: string) => new URLSearchParams(buildFilterQuery(
    intersectToolbarFilter(undefined, { search, mediaType: 'video', minRating: 4 }, 'all'),
  ));
  assert.equal(query('').get('allPhotosView'), '1');
  assert.equal(query(' 旅行 ').get('search'), '旅行');
  assert.equal(query(' 旅行 ').has('allPhotosView'), false);
  assert.equal(query('  ').get('allPhotosView'), '1');
  for (const section of ['favorites', 'folderAlbum', 'inbox', 'smartAlbum', 'album', 'people', 'map', 'semantic', 'tag', 'trash'] as const) {
    assert.equal(buildFilterQuery(intersectToolbarFilter({ allPhotosView: true }, {}, section)), '');
  }
});

function makeItem(id: number, width = 1200, height = 800): MediaItem {
  return {
    id,
    libraryId: 1,
    filename: `photo_${id}.jpg`,
    mediaType: 'photo',
    fileSize: 1024,
    mtimeMs: 1700000000000,
    width,
    height,
    durationMs: null,
    takenAt: '2025-05-01T10:00:00.000Z',
    takenAtTs: Date.parse('2025-05-01T10:00:00.000Z'),
    monthBucket: '2025-05',
    dayBucket: '2025-05-01',
    thumbhash: null,
    thumbReady: true,
    isFavorite: false,
    rating: 0,
    isOrganized: false,
    hasLivePhoto: false,
    isScreenshot: false,
    locationName: null,
    deletedAt: null,
  };
}

describe('Frontend Core Utilities', () => {
  it('computes justified layout rows and justifies intermediate seam rows when requested', () => {
    const items = [makeItem(1, 1600, 1200), makeItem(2, 1600, 1200), makeItem(3, 1600, 1200)];
    const normal = computeJustifiedLayout(items, 1000, 200, 6, false);
    assert.equal(normal.rows.length, 1);
    const lastBoxNormal = normal.rows[0].boxes[normal.rows[0].boxes.length - 1];
    assert.ok(lastBoxNormal.left + lastBoxNormal.width < 950);

    const justified = computeJustifiedLayout(items, 1000, 200, 6, true);
    assert.equal(justified.rows.length, 1);
    const lastBoxJustified =
      justified.rows[0].boxes[justified.rows[0].boxes.length - 1];
    assert.equal(Math.round(lastBoxJustified.left + lastBoxJustified.width), 1000);
  });

  it('derives global admin, scoped admin, member, and viewer permissions consistently', () => {
    const globalAdmin = getUserPermissions({
      authRequired: true,
      authenticated: true,
      hasPasscode: true,
      isLoopback: false,
      requireOnLoopback: false,
      envManaged: false,
      currentUser: {
        id: null,
        username: 'admin',
        displayName: '管理员',
        role: 'admin',
        allowedLibraryIds: null,
      },
    });
    assert.equal(globalAdmin.isGlobalAdmin, true);
    assert.equal(globalAdmin.canEdit, true);
    assert.equal(globalAdmin.canShareAlbum, true);

    const scopedAdmin = getUserPermissions({
      authRequired: true,
      authenticated: true,
      hasPasscode: true,
      isLoopback: false,
      requireOnLoopback: false,
      envManaged: false,
      currentUser: {
        id: 2,
        username: 'subadmin',
        displayName: '分区管理员',
        role: 'admin',
        allowedLibraryIds: [1],
      },
    });
    assert.equal(scopedAdmin.isGlobalAdmin, false);
    assert.equal(scopedAdmin.isScoped, true);
    assert.equal(scopedAdmin.canEdit, true);
    assert.equal(scopedAdmin.canShareAlbum, false);

    const viewer = getUserPermissions({
      authRequired: true,
      authenticated: true,
      hasPasscode: true,
      isLoopback: false,
      requireOnLoopback: false,
      envManaged: false,
      currentUser: {
        id: 3,
        username: 'guest',
        displayName: '访客',
        role: 'viewer',
        allowedLibraryIds: [1],
      },
    });
    assert.equal(viewer.isGlobalAdmin, false);
    assert.equal(viewer.canEdit, false);
    assert.equal(viewer.canShareAlbum, false);
  });

  it('formats sizes, durations, public/private media URLs, and safe SVG data URLs', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatDuration(65_000), '1:05');
    assert.equal(formatDuration(3_661_000), '1:01:01');
    assert.equal(formatMonthLabel('2025-05'), '2025年5月');
    assert.equal(formatMonthLabel('1986~1986~'), '约 1986 年');
    assert.equal(formatMonthLabel('1984~1988~'), '1984–1988 年');
    assert.equal(formatMonthLabel('0000~0000~winter'), '年份不详 · 冬季');

    assert.equal(
      mediaVideoUrl(42, true, undefined, 12.5),
      '/api/media/42/video?transcode=1&start=12.5&access=2',
    );
    assert.equal(
      mediaHlsUrl(42, '720'),
      '/api/media/42/hls/index.m3u8?quality=720&access=2',
    );
    assert.equal(
      supportsNativeHls({ canPlayType: (t) => (t === 'application/vnd.apple.mpegurl' ? 'maybe' : '') }),
      true,
    );
    assert.equal(supportsNativeHls({ canPlayType: () => '' }), false);
    assert.equal(
      mediaOriginalUrl(42, true, 'tok_abc', 1700000123456),
      '/api/public/shares/tok_abc/media/42/original?download=1',
    );
    assert.equal(
      mediaLiveBundleUrl(42, 'tok_abc'),
      '/api/public/shares/tok_abc/media/42/live-bundle',
    );
    assert.equal(
      mediaLiveVideoUrl(42, 'tok_abc', { transcode: true }),
      '/api/public/shares/tok_abc/media/42/live-video?transcode=1',
    );
    const dataUrl = svgToDataUrl('<svg><rect/></svg>');
    assert.ok(dataUrl.startsWith('data:image/svg+xml;charset=utf-8,'));
    assert.ok(dataUrl.includes('%3Csvg%3E'));
  });

  it('preserves remote HTTPS or VPN share origins and matches QR codes safely', () => {
    const lan = 'http://192.168.1.9:3840';
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('127.0.1.1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('lumina-photo-nas.LOCALHOST.'), true);
    assert.equal(isLoopbackHost('localhost.example'), false);
    assert.equal(isLoopbackHost('192.168.1.50'), false);

    assert.equal(chooseShareBaseUrl('https://photos.example', lan), 'https://photos.example');
    assert.equal(chooseShareBaseUrl('https://localhost:3840', lan), 'https://localhost:3840');
    assert.equal(
      chooseShareBaseUrl('https://localhost:3840', lan, 'https://photos.example'),
      'https://photos.example',
    );
    assert.equal(
      chooseShareBaseUrl('http://localhost:3840', lan, 'https://photos.example'),
      'https://photos.example',
    );
    assert.equal(
      chooseShareBaseUrl('https://remote.example', lan, 'https://photos.example'),
      'https://remote.example',
    );
    assert.equal(chooseShareBaseUrl('http://100.70.1.2:3840', lan), 'http://100.70.1.2:3840');
    assert.equal(chooseShareBaseUrl('http://localhost:3840', lan), lan);
    const nasViewer = 'http://lumina-photo-nas.localhost:54840';
    const nasHttps = 'https://192.168.1.9:53840';
    assert.equal(chooseShareBaseUrl(nasViewer, null, nasHttps), nasHttps);
    assert.equal(chooseShareBaseUrl(nasViewer, nasHttps), nasHttps);
    assert.equal(isUnencryptedRemoteUrl(nasViewer), false);
    assert.equal(chooseShareBaseUrl('http://[::1]:3840', null), 'http://[::1]:3840');
    assert.equal(shareQrMatchesLink('https://photos.example', lan), false);
    assert.equal(shareQrMatchesLink(lan, lan), true);
    assert.equal(shareQrMatchesLink(lan, null), false);
    assert.equal(shareQrMatchesLink(lan, 'invalid'), false);
    assert.equal(isUnencryptedRemoteUrl(lan), true);
    assert.equal(isUnencryptedRemoteUrl('http://localhost:3840'), false);
    assert.equal(isUnencryptedRemoteUrl('https://photos.example'), false);
  });

  it('traverses and flattens folder album trees cleanly', () => {
    const trees: LibraryFolderTree[] = [
      {
        libraryId: 1,
        libraryName: '家庭相册',
        rootPath: '/photos',
        totalCount: 5,
        directCount: 1,
        children: [
          {
            libraryId: 1,
            folderPath: '2025',
            name: '2025',
            directCount: 2,
            totalCount: 4,
            coverMediaId: 11,
            children: [
              {
                libraryId: 1,
                folderPath: '2025/京都',
                name: '京都',
                directCount: 2,
                totalCount: 2,
                coverMediaId: 12,
                children: [],
              },
            ],
          },
        ],
      },
    ];

    const found = findFolderNode(trees, 1, '2025/京都');
    assert.equal(found?.node?.name, '京都');
    const flat = flattenFolderTrees(trees);
    assert.equal(flat.length, 3);
    assert.equal(flat[2].folderPath, '2025/京都');
    assert.equal(flat[2].isLockedSealed, false);

    // Sealed locked folder marks isLockedSealed=true and suppresses children
    const lockedTrees: LibraryFolderTree[] = [
      {
        ...trees[0],
        children: [
          {
            ...trees[0].children[0],
            isLocked: true,
            effectiveLocked: true,
            isUnlocked: false,
          },
        ],
      },
    ];
    const flatLocked = flattenFolderTrees(lockedTrees);
    assert.equal(flatLocked.length, 2);
    assert.equal(flatLocked[1].folderPath, '2025');
    assert.equal(flatLocked[1].isLockedSealed, true);
  });

  it('validates user preferences, theme resolution, and safe tile URL templates', () => {
    assert.equal(
      validateTileUrlTemplate('https://tile.openstreetmap.org/{z}/{x}/{y}.png'),
      'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    );
    assert.equal(validateTileUrlTemplate('javascript:alert(1)/{z}/{x}/{y}'), null);
    assert.equal(validateTileUrlTemplate('https://example.com/missing-xyz.png'), null);

    assert.equal(resolveThemeIsDark('system', true), true);
    assert.equal(resolveThemeIsDark('system', false), false);
    assert.equal(resolveThemeIsDark('dark', false), true);
    assert.equal(resolveThemeIsDark('oled', false), true);
    assert.equal(resolveThemeIsDark('light', true), false);
    assert.equal(resolveThemeIsDark('paper', true), false);
    assert.equal(resolveTheme('paper', true), 'paper');
    assert.equal(resolveTheme('oled', false), 'oled');
    assert.equal(resolveTheme('system', true), 'dark');
    assert.equal(resolveThemeColor('oled'), '#000000');
    assert.equal(resolveThemeColor('paper'), '#faf8f4');

    const normalized = normalizeUserPreferences({
      themeMode: 'oled',
      tileStyle: 'sharp',
      ambientLightbox: false,
      mapBasemap: 'custom',
      mapCustomTileUrl: 'javascript:bad/{z}/{x}/{y}',
      slideshowIntervalSec: 8,
      showFaceBoxesDefault: true,
    });
    assert.equal(normalized.themeMode, 'oled');
    assert.equal(normalized.tileStyle, 'sharp');
    assert.equal(normalized.ambientLightbox, false);
    assert.equal(normalized.mapBasemap, 'offline');
    assert.equal(normalized.slideshowIntervalSec, 8);
    assert.equal(normalized.showFaceBoxesDefault, true);
  });

  it('projects Web Mercator coordinates, generates visible tiles, and checks antimeridian viewport bounds', () => {
    const world = latLngToWorldPx(35.6762, 139.6503, 6);
    const back = worldPxToLatLng(world.x, world.y, 6);
    assert.ok(Math.abs(back.lat - 35.6762) < 1e-4);
    assert.ok(Math.abs(back.lng - 139.6503) < 1e-4);

    const bounds = computeViewportBounds(35.6762, 139.6503, 6, 800, 400);
    assert.equal(isPointInBounds(35.6762, 139.6503, bounds), true);
    assert.equal(isPointInBounds(-33.8688, 151.2093, bounds), false);

    // Antimeridian crossing viewport (e.g. Fiji / Pacific 170°E .. -170°W)
    const pacific = { minLat: -25, maxLat: 25, minLng: 170, maxLng: -170 };
    assert.equal(isPointInBounds(0, 179.5, pacific), true);
    assert.equal(isPointInBounds(0, -175, pacific), true);
    assert.equal(isPointInBounds(0, 120, pacific), false);

    const tiles = getVisibleTiles(35.6762, 139.6503, 5, 800, 400);
    assert.ok(tiles.length >= 6);
    assert.equal(formatTileUrl('offline', '', 5, 1, 1), null);
    assert.equal(
      formatTileUrl('osm', '', 5, 28, 12),
      'https://tile.openstreetmap.org/5/28/12.png',
    );
    assert.ok(
      formatTileUrl('carto-dark', '', 5, 28, 12)?.includes('basemaps.cartocdn.com/dark_all/5/28/12.png'),
    );

    const fit = computeFitView(
      [
        { lat: 31.23, lng: 121.47 },
        { lat: 39.9, lng: 116.4 },
      ],
      800,
      400,
    );
    assert.ok(fit.centerLat > 34 && fit.centerLat < 37);
    assert.ok(fit.centerLng > 118 && fit.centerLng < 120);
    assert.ok(fit.zoom >= 3 && fit.zoom <= 10);
  });

  it('fingerprints each upload part and separates equal-sized files with different middle bytes', async () => {
    const a = new Blob(['aabbcc']),
      b = new Blob(['aaxxcc']);
    const first = await fingerprintUpload(a, 2),
      second = await fingerprintUpload(b, 2);
    assert.deepEqual(
      first.chunkHashes,
      ['aa', 'bb', 'cc'].map((part) => createHash('sha256').update(part).digest('hex')),
    );
    assert.notEqual(first.fingerprint, second.fingerprint);
    assert.deepEqual(first, await fingerprintUpload(a, 2));
  });
});

it('intersects toolbar conditions without widening the saved album or mutating it', () => {
  const saved = { mediaType: 'photo', minRating: 5, search: '京都', personId: 3 } as const;
  assert.deepEqual(intersectToolbarFilter(saved, { mediaType: 'video', minRating: 2, search: '秋' }), {
    ...saved, matchNone: true, search: '京都 秋',
  });
  assert.deepEqual(intersectToolbarFilter(saved, { mediaType: 'photo', minRating: 1 }), saved);
  assert.equal(saved.search, '京都');
});

it('refreshes metadata independently, discards superseded responses and clears outstanding requests on reset', async () => {
  const { ResourceRefresh } = await import('../src/lib/resourceRefresh.ts');
  const requests = new ResourceRefresh();
  const values: string[] = [], errors: unknown[] = [];
  const apply = (value: string) => values.push(value);
  const fail = (error: unknown) => errors.push(error);
  let resolveOld!: (value: string) => void;
  let oldSignal!: AbortSignal;
  const old = requests.load('albums', signal => {
    oldSignal = signal;
    return new Promise<string>(resolve => { resolveOld = resolve; });
  }, apply, fail);
  await Promise.all([
    requests.load('albums', async () => 'new albums', apply, fail),
    requests.load('folders', async () => { throw new Error('temporarily offline'); }, apply, fail),
    requests.load('tags', async () => 'tags', apply, fail),
  ]);
  assert.ok(oldSignal.aborted);
  resolveOld('stale albums');
  await old;
  assert.deepEqual(values, ['new albums', 'tags']);
  assert.equal(errors.length, 1);
  let rejectOld!: (error: Error) => void;
  const pending = requests.load('tags', () => new Promise<string>((_, reject) => { rejectOld = reject; }), apply, fail);
  requests.cancelAll();
  rejectOld(new Error('response from previous account'));
  await pending;
  assert.equal(errors.length, 1);
});

it('uses the proof issued during setup for the first gallery request', async t => {
  const proof = '3b'.repeat(32);
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/auth/setup') return new Response('{}', { headers: { 'x-lumina-session-proof': proof } });
    if (url === '/api/libraries') assert.equal(new Headers(options.headers).get('x-lumina-session-proof'), proof);
    return new Response('{}');
  });
  try {
    await galleryFetch('/api/auth/setup', { method: 'POST' });
    await galleryFetch('/api/libraries', {});
  } finally {
    await galleryFetch('/api/auth/logout', { method: 'POST' });
  }
});

it('keeps the session proof for a failed logout retry, clearing it only after success', async t => {
  const proof = '8e'.repeat(32);
  const sent: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/auth/login') return new Response('{}', { headers: { 'x-lumina-session-proof': proof } });
    sent.push(new Headers(options.headers).get('x-lumina-session-proof'));
    return new Response('{}', { status: sent.length === 1 ? 503 : 200 });
  });
  await galleryFetch('/api/auth/login', { method: 'POST' });
  await galleryFetch('/api/auth/logout', { method: 'POST' });
  await galleryFetch('/api/auth/logout', { method: 'POST' });
  await galleryFetch('/api/auth/status', {});
  assert.deepEqual(sent, [proof, proof, null]);
});

it('keeps the browser proof out of media URLs and private API redirects', async t => {
  const proof = '61'.repeat(32);
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_path: string, options: RequestInit) => {
    calls.push(options);
    return new Response('{}', { headers: { 'x-lumina-session-proof': proof } });
  });
  await galleryFetch('/api/auth/login', { method: 'POST' });
  try {
    await galleryFetch('/api/system/info', {});
    assert.equal(new Headers(calls[1].headers).get('x-lumina-session-proof'), proof);
    assert.equal(calls[1].redirect, 'error');
    const thumb = galleryReadUrl('/api/media/42/thumb/sm?v=7');
    const signature = createHmac('sha256', proof).update('GET /api/media/42/thumb/sm?v=7').digest('hex');
    assert.equal(thumb, '/api/media/42/thumb/sm?v=7&lumina_sig=' + signature);
    assert.equal(galleryReadUrl('/api/public/shares/fixture'), '/api/public/shares/fixture');
  } finally {
    await galleryFetch('/api/auth/logout', { method: 'POST' });
  }
});

it('uses the same timeline key for exact days and estimated periods in a mixed list', () => {
  const exact = { dayBucket: '2026-01-05', monthBucket: '2026-01', estimatedDate: null };
  const estimated = { ...exact, monthBucket: '1980-1989', estimatedDate: { startYear: 1980, endYear: 1989, season: null, basis: null } };
  assert.equal(timelineGroupKey(exact, 'day'), exact.dayBucket);
  assert.equal(timelineGroupKey(exact, 'month'), exact.monthBucket);
  assert.equal(timelineGroupKey(estimated, 'day'), estimated.monthBucket);
});

it('exports an oversized selection in stable non-overlapping batches without losing a partial tail', () => {
  const ids = Array.from({ length: 200_001 }, (_, index) => 500_000 - index);
  const batches = [0, 1, 2].map(page => selectionBatch(ids, page));
  assert.deepEqual(batches.map(b => b.ids.length), [100_000, 100_000, 1]);
  assert.deepEqual(batches.flatMap(b => b.ids), ids);
  assert.equal(selectionBatch(ids.slice(0, 100_000), 0).count, 1);
});
