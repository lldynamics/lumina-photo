import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import type { VirtualTimelineProps } from '../src/components/VirtualTimeline';
import { createTestDom } from './fixtures/dom';
import { photo } from './fixtures/media';
import { buildStaticSkeleton } from '../src/lib/timelineLayoutEngine';

test('scroll and callback updates reuse the index, filter reload uses the latest callbacks', async (t) => {
  const { root, mount, define } = await createTestDom(t);
  define(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const { api } = await import('../src/lib/api');
  const { VirtualTimeline } = await import('../src/components/VirtualTimeline');
  const requested = t.mock.method(
    api,
    'getTimelineSkeleton',
    async () => buildStaticSkeleton([]).skeleton,
  );
  const seen: string[] = [];
  const show = (name: string, reloadToken: number) =>
    act(async () => {
      root.render(
        h(VirtualTimeline, {
          filter: {},
          density: 'standard',
          reloadToken,
          selectedIds: new Set<number>(),
          onToggleSelect: () => {},
          onSelectMultiple: () => {},
          onOpenLightbox: () => {},
          onTotalCountChange: (count: number) => {
            seen.push(name + count);
          },
        }),
      );
    });
  await show('first', 0);
  assert.deepEqual(seen, ['first0']);
  const scroll = mount.querySelector<HTMLElement>('[data-scroll-container]');
  assert.ok(scroll);
  await act(async () => {
    scroll.scrollTop = 150;
    scroll.dispatchEvent(new Event('scroll'));
  });
  await show('updated', 0);
  assert.equal(requested.mock.callCount(), 1);
  await show('updated', 1);
  assert.equal(requested.mock.callCount(), 2);
  assert.deepEqual(seen, ['first0', 'updated0']);
});

test('timeline reacts to selection changes, keeps navigation order, and removes private shortcuts in shared mode', async (t) => {
  const { root, mount, define } = await createTestDom(t);
  define(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const { VirtualTimeline } = await import('../src/components/VirtualTimeline');
  const opened: number[][] = [];
  const selected: [number, boolean, number[]][] = [];
  const counts: number[] = [];
  const items = [photo(7), photo(8), photo(9)];
  const props: VirtualTimelineProps = {
    filter: {},
    density: 'standard',
    reloadToken: 0,
    selectedIds: new Set(),
    staticItems: items,
    onToggleSelect: (id, shift, order) => {
      selected.push([id, shift, order]);
    },
    onSelectMultiple: () => {},
    onOpenLightbox: (item, order) => {
      opened.push([item.id, ...order.map((it) => it.id)]);
    },
    onTotalCountChange: (value) => {
      counts.push(value);
    },
  };
  const show = (patch?: Partial<VirtualTimelineProps>) =>
    act(async () => {
      root.render(h(VirtualTimeline, { ...props, ...patch }));
    });
  const button = (id: number) => {
    const tile = mount.querySelector<HTMLButtonElement>('[data-tile-id="' + id + '"]');
    assert.ok(tile, 'missing tile ' + id + ': ' + mount.textContent);
    return tile;
  };
  const selectBySpace = (id: number) =>
    act(async () => {
      button(id).dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true }),
      );
    });
  await show();
  assert.deepEqual(counts, [3]);
  assert.equal(button(8).getAttribute('aria-label'), '打开 photo-8.jpg');
  await act(async () => button(8).click());
  assert.deepEqual(opened, [[8, 7, 8, 9]]);
  // A private read URL must change even if the photo and its mtime stay unchanged.
  const { galleryFetch, clearSessionProof } = await import('../src/lib/gallerySession');
  let proof = 'd'.repeat(64);
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('{}', {
        headers: { 'x-lumina-session-proof': proof },
      }),
  );
  const signIn = async () =>
    act(async () => {
      await galleryFetch('/api/auth/login', { method: 'POST' });
    });
  await show({ filter: { trashedOnly: true } });
  const thumbnail = () => button(8).querySelector('img[src*="/thumb/sm"]')?.getAttribute('src');
  try {
    await signIn();
    const previous = thumbnail();
    assert.match(previous ?? '', /lumina_sig=/);
    proof = 'e'.repeat(64);
    await signIn();
    assert.match(thumbnail() ?? '', /lumina_sig=/);
    assert.notEqual(thumbnail(), previous);
  } finally {
    await act(async () => clearSessionProof());
  }
  await show();
  await selectBySpace(9);
  assert.deepEqual(selected, [[9, true, [7, 8, 9]]]);
  await show({ selectedIds: new Set([9]) });
  assert.equal(button(9).getAttribute('aria-pressed'), 'true');
  await act(async () => button(8).click());
  assert.equal(selected[1][0], 8);
  assert.equal(opened.length, 1);
  await show({ shareToken: 'demo', browseOnly: true });
  assert.equal(mount.querySelector('[aria-label^="选择 photo-"]'), null);
  await selectBySpace(7);
  assert.equal(selected.length, 2);
  await act(async () => button(7).click());
  assert.deepEqual(opened.at(-1), [7, 7, 8, 9]);
  await show({ staticItems: [], emptyTitle: '没有匹配的照片' });
  assert.equal(counts.at(-1), 0);
  assert.ok(!mount.querySelector('[data-tile-id]'));
  assert.match(mount.textContent!, /没有匹配的照片/);
});
