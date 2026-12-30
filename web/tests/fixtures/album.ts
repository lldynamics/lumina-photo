import type { TestContext } from 'node:test';
import { act, createElement as h } from 'react';
import { createTestDom } from './dom';
import { photo } from './media';
import { buildStaticSkeleton } from '../../src/lib/timelineLayoutEngine';

export async function setupAlbum(t: TestContext) {
  const { root, mount, define, window } = await createTestDom(t);
  // jsdom has no layout engine. Keep the real selection and focus transitions.
  window.HTMLElement.prototype.scrollIntoView = () => {};
  define(
    'EventSource',
    class extends window.EventTarget {
      close() {}
    },
  );
  define(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  define(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const requests: string[] = [];
  define('fetch', async (url: string) => {
    requests.push(String(url));
    throw new Error('Unexpected network request');
  });
  const { api } = await import('../../src/lib/api');
  const { IDLE_SCAN } = await import('../../src/hooks/useLibraryRealtime');
  const library = {
    libraryId: 1,
    libraryName: 'Test',
    rootPath: '/photos',
    totalCount: 0,
    directCount: 0,
    children: [],
  };
  t.mock.method(api, 'getAuthStatus', async () => ({
    authenticated: true,
    authRequired: true,
    currentUser: {
      id: 1,
      role: 'member',
      username: 'fixture',
      displayName: 'Fixture',
      allowedLibraryIds: [1],
    },
  }));
  t.mock.method(api, 'getSystemInfo', async () => ({
    stats: { totalMedia: 0 },
    scan: IDLE_SCAN,
    diskLevel: 'ok',
  }));
  t.mock.method(api, 'getLibraries', async () => ({ libraries: [{ id: 1, name: 'Test' }] }));
  t.mock.method(api, 'getFolderAlbumTree', async () => ({ libraries: [library] }));
  t.mock.method(api, 'getAlbums', async () => ({ albums: [] }));
  t.mock.method(api, 'getSmartAlbums', async () => ({ smartAlbums: [] }));
  t.mock.method(api, 'getTags', async () => ({ tags: [] }));
  t.mock.method(api, 'getMemories', async () => ({ memories: [] }));
  t.mock.method(api, 'getAiStatus', async () => null);
  return { root, mount, define, window, library, requests, api };
}

export async function renderAlbum(t: TestContext) {
  const dom = await setupAlbum(t);
  const { api, root, mount } = dom;
  const { MainAlbumApp } = await import('../../src/MainAlbumApp');
  const { sharedSmallThumbCache } = await import('../../src/lib/thumbCache');
  const item = photo(77, { isFavorite: true });
  t.mock.method(api, 'getTimelineSkeleton', async () => buildStaticSkeleton([item]).skeleton);
  t.mock.method(api, 'getTimelineItemsByIds', async () => ({ items: [item] }));
  t.mock.method(sharedSmallThumbCache, 'requestBatch', () => {});
  await act(async () => root.render(h(MainAlbumApp)));
  function button(label: string, container: ParentNode = mount) {
    const match = Array.from(container.querySelectorAll('button')).find(
      (node) => node.getAttribute('aria-label') === label || node.textContent?.trim() === label,
    );
    if (!match) throw new Error('Missing button ' + label);
    return match;
  }
  const click = (label: string, container?: ParentNode) =>
    act(async () => button(label, container).click());
  return { ...dom, button, click };
}
