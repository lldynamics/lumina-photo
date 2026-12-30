import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { removeSemanticItems } from '../lib/batchActions';
import { api } from '../lib/api';
import { ResourceRefresh } from '../lib/resourceRefresh';
import type { MediaItem, SemanticSearchFolder, SemanticSearchResponse } from '../lib/types';

export type SemanticSearchTarget = { query: string } | { source: MediaItem };

interface SearchState {
  query: string;
  source: MediaItem | null;
  result: SemanticSearchResponse | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_SEARCH: SearchState = {
  query: '',
  source: null,
  result: null,
  loading: false,
  error: null,
};

export function useSemanticSearch() {
  const [search, setSearch] = useState(EMPTY_SEARCH);
  const removed = useRef(new Set<number>());
  const [requests] = useState(() => new ResourceRefresh());
  useEffect(() => () => requests.cancelAll(), [requests]);

  const reset = useCallback(() => {
    requests.cancelAll();
    removed.current = new Set();
    setSearch(EMPTY_SEARCH);
  }, [requests]);

  const run = useCallback(async (target: SemanticSearchTarget, folder?: SemanticSearchFolder) => {
    const source = 'source' in target ? target.source : null;
    const query = 'query' in target ? target.query.trim() : '';
    if (!source && !query) {
      reset();
      return;
    }

    const started = { ...EMPTY_SEARCH, source, query, loading: true };
    const removedDuringRequest = new Set<number>();
    removed.current = removedDuringRequest;
    setSearch(started);

    await requests.load(
      'semantic-search',
      signal => source ? api.findSimilarVisual(source.id, 30, signal, folder) : api.semanticSearch(query, 60, signal, folder),
      result => {
        setSearch({ ...started, loading: false, result: removeSemanticItems(result, removedDuringRequest) });
      },
      error => {
        const fallback = source ? '以图搜图失败' : 'AI 语义搜索失败';
        const message = error instanceof Error && error.message ? error.message : fallback;
        setSearch({ ...started, loading: false, error: error instanceof Error && error.name === 'AbortError' ? null : message });
      },
    );
  }, [requests, reset]);

  const patchMedia = useCallback((media: MediaItem) => {
    setSearch(current => {
      if (!current.result || !current.result.items.some(item => item.media.id === media.id)) return current;
      const items = current.result.items.map(item => item.media.id === media.id
        ? { ...item, media: { ...item.media, ...media } }
        : item);
      return { ...current, result: { ...current.result, items } };
    });
  }, []);

  const removeMedia = useCallback((ids: number | number[]) => {
    const batch = new Set(Array.isArray(ids) ? ids : [ids]);
    for (const id of batch) removed.current.add(id);
    setSearch(current => {
      if (!current.result) return current;
      const result = removeSemanticItems(current.result, batch);
      return result === current.result ? current : { ...current, result };
    });
  }, []);

  return useMemo(() => ({ search, run, reset, patchMedia, removeMedia }), [search, run, reset, patchMedia, removeMedia]);
}
