import { JSDOM } from 'jsdom';
import type { TestContext } from 'node:test';
import { act } from 'react';

/** Each React test uses a blank origin and restores every global it changes. */
export async function createTestDom(t: TestContext) {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'https://gallery.example.test/',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  function define(name: string, value: unknown) {
    if (!originals.has(name))
      originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  }
  define('IS_REACT_ACT_ENVIRONMENT', true);
  define('window', w);
  for (const name of [
    'document',
    'navigator',
    'location',
    'history',
    'localStorage',
    'sessionStorage',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLImageElement',
    'HTMLVideoElement',
    'HTMLMediaElement',
    'Node',
    'Element',
    'SVGElement',
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'MessageEvent',
    'MutationObserver',
    'DOMRect',
  ] as const)
    define(name, w[name]);
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'] as const)
    define(name, w[name].bind(w));
  Object.defineProperty(w, 'matchMedia', {
    value: (media: string) => Object.assign(new w.EventTarget(), { matches: false, media }),
  });
  define('matchMedia', w.matchMedia);
  const { createRoot } = await import('react-dom/client');
  const mount = document.getElementById('mount')!;
  const root = createRoot(mount);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      w.close();
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });
  return { mount, root, define, window: w };
}
