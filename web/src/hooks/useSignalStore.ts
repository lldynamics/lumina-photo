import { useState, useSyncExternalStore, type SetStateAction } from 'react';

/** Provider-local state. Only readers of the snapshot subscribe to updates. */
function createStore<T>(initial: T) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: SetStateAction<T>) {
      const value = typeof next === 'function' ? (next as (previous: T) => T)(current) : next;
      if (Object.is(current, value)) return;
      current = value;
      for (const notify of listeners) notify();
    },
  };
}

export function useSignalStore<T>(initial: T) {
  const [store] = useState(() => createStore(initial));
  return store;
}

const noSubscription = () => () => {};
const empty = () => null;

export function useSnapshot<T>(store: ReturnType<typeof createStore<T>>) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useOptionalSnapshot<T>(
  store: ReturnType<typeof createStore<T | null>>,
  enabled: boolean,
) {
  const read = enabled ? store.getSnapshot : empty;
  return useSyncExternalStore(enabled ? store.subscribe : noSubscription, read, read);
}
