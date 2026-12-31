import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement as h, type ComponentProps } from 'react';
import { createTestDom } from './fixtures/dom';
import { photo } from './fixtures/media';
import type { Lightbox as Viewer } from '../src/components/Lightbox';

type Props = ComponentProps<typeof Viewer>;
async function viewer(t: TestContext) {
  const { root, mount, define, window } = await createTestDom(t);
  define(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  define('Image', window.Image);
  const reads: string[] = [];
  const writes: unknown[] = [];
  let pending: Promise<void> | undefined;
  const changed: number[] = [];
  let closes = 0;
  const items = [photo(7), photo(8)];
  const detail = {
    ...items[0],
    notes: 'private-note',
    faces: [],
    tags: [],
    albums: [],
    sourceVersion: 'version-7',
  };
  define('fetch', async (url: string) => {
    reads.push(String(url));
    return Response.json({ photo: detail, readonly: false });
  });
  const { api } = await import('../src/lib/api');
  const { Lightbox } = await import('../src/components/Lightbox');
  t.mock.method(api, 'getMediaDetail', async () => {
    reads.push('detail');
    return detail;
  });
  t.mock.method(api, 'updateMedia', async (id: number, patch: object) => {
    writes.push([id, patch]);
    await pending;
    return { ...detail, ...patch };
  });
  for (const key of ['batchMedia', 'rotateMedia', 'transformMedia', 'splitLivePhoto'] as const) {
    t.mock.method(api, key, async () => {
      writes.push(key);
      throw new Error('Unexpected write');
    });
  }
  const props: Props = {
    items,
    currentId: 7,
    onClose: () => {
      closes++;
    },
    onMutated: () => {},
    onChangeId: (id) => {
      changed.push(id);
    },
  };
  const show = (patch: Partial<Props> = {}) =>
    act(async () => {
      root.render(h(Lightbox, { ...props, ...patch }));
    });
  const key = (key: string) =>
    act(async () => {
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    });
  const control = (label: string) =>
    mount.querySelector<HTMLElement>('[aria-label="' + label + '"]');
  return {
    mount,
    show,
    key,
    control,
    reads,
    writes,
    changed,
    closes: () => closes,
    holdWrites: (gate: Promise<void>) => {
      pending = gate;
    },
  };
}

test('public viewers can browse but cannot read details, edit, or download without permission', async (t) => {
  const v = await viewer(t);
  await v.show({ shareToken: 'demo', initialCropOpen: true });
  for (const key of ['f', '5', 'c', 'r', 'x', 'i', 'b', 'Delete', 'Backspace']) await v.key(key);
  for (const name of ['下载原文件', '照片信息与整理', '裁剪与翻转', '设为 5 星', '照片胶片条'])
    assert.equal(v.control(name) === null, true, name);
  assert.deepEqual(v.reads, []);
  assert.deepEqual(v.writes, []);
  await v.key('?');
  assert.match(v.mount.textContent!, /浏览与幻灯片/);
  assert.doesNotMatch(v.mount.textContent!, /挑片与标注|取消收藏/);
  await v.key('Escape');
  await v.key('ArrowRight');
  assert.deepEqual(v.changed, [8]);
  await v.show({ shareToken: 'demo', allowDownload: true });
  assert.match(v.control('下载原文件')!.getAttribute('href')!, /demo/);
  await v.key('Escape');
  assert.equal(v.closes(), 1);
});

test('private clicks and keyboard edits are serialized, and a role change dismisses the active editor', async (t) => {
  const v = await viewer(t);
  await v.show();
  assert.ok(v.reads.includes('detail'));
  assert.ok(v.control('照片胶片条'));
  const more = v.control('更多照片操作')!;
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  await act(async () => more.click());
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.equal(v.control('照片操作')!.contains(v.control('顺时针旋转 90° (R)')), true);
  await act(async () => {
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(v.closes(), 0);
  await act(async () => v.control('设为 5 星')!.click());
  await v.key('f');
  assert.deepEqual(v.writes, [
    [7, { rating: 5 }],
    [7, { isFavorite: true }],
  ]);
  await v.key('c');
  assert.ok(v.mount.querySelector('[role="dialog"][aria-label="裁剪与翻转"]'));
  await v.show({ readOnly: true });
  assert.equal(v.control('裁剪与翻转') === null, true);
  assert.equal(v.control('设为 5 星') === null, true);
  assert.ok(v.control('照片信息与整理'));
  for (const key of ['c', 'f', '0', 'r', 'Delete']) await v.key(key);
  assert.equal(v.writes.length, 2);
  await v.show({ shareToken: 'demo', allowDownload: false });
  assert.equal(v.control('照片信息与整理') === null, true);
  assert.equal(v.control('下载原文件') === null, true);
  assert.doesNotMatch(v.mount.textContent!, /private-note/);
});

test('an undispatched edit cannot follow an outstanding save into a new viewer session', async (t) => {
  const v = await viewer(t);
  let release!: () => void;
  v.holdWrites(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await v.show();
  await v.key('f');
  await v.key('4');
  assert.equal(v.writes.length, 1);
  await v.show({ shareToken: 'demo', allowDownload: false });
  await act(async () => {
    release();
  });
  assert.deepEqual(v.writes, [[7, { isFavorite: true }]]);
  assert.equal(v.control('照片信息与整理') === null, true);
});

test('public video playback keeps the share URL and controls when switching quality and seeking', async (t) => {
  const v = await viewer(t);
  const movie = photo(7, { mediaType: 'video', filename: 'clip.mp4', durationMs: 60_000 });
  const selections: string[] = [];
  await v.show({
    items: [movie],
    shareToken: 'demo',
    allowDownload: false,
    onVideoQualityChange: (q) => selections.push(q),
  });
  const video = () => v.control('视频播放器') as HTMLVideoElement;
  assert.equal(video().getAttribute('controlslist'), 'nodownload');
  assert.match(video().src, /public\/shares\/demo\/media\/7\/video/);
  await v.key('l');
  assert.equal(video().currentTime, 10);
  const low = Array.from(v.mount.querySelectorAll('button')).find(
    (button) => button.textContent === '720p 省流',
  )!;
  await act(async () => low.click());
  assert.deepEqual(selections, ['720']);
  assert.equal(new URL(video().src).searchParams.get('quality'), '720');
  await v.key('l');
  assert.equal(Number(new URL(video().src).searchParams.get('start')), 10);
  assert.match(video().src, /public\/shares\/demo/);
  assert.equal(v.control('下载原文件') === null, true);
  assert.deepEqual(v.reads, []);
  assert.deepEqual(v.writes, []);
});

test('HLS keyboard seeks adjust the attached media timeline without reloading it', async (t) => {
  const v = await viewer(t);
  t.mock.method(HTMLMediaElement.prototype, 'canPlayType', () => 'probably');
  const reload = t.mock.method(HTMLMediaElement.prototype, 'load', () => {});
  const movie = photo(7, { mediaType: 'video', filename: 'clip.mp4', durationMs: 60_000 });
  await v.show({ items: [movie], shareToken: 'demo', defaultVideoQuality: '720' });
  const video = v.control('视频播放器') as HTMLVideoElement;
  assert.match(video.src, /m3u8/);
  await v.key('l');
  assert.equal(video.currentTime, 10);
  await v.key('j');
  assert.equal(video.currentTime, 0);
  assert.equal(reload.mock.callCount(), 0);
  assert.equal(video, v.control('视频播放器'));
});
