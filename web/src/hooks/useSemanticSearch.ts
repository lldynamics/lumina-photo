import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { ResourceRefresh } from '../lib/resourceRefresh';
import type { MediaItem, SemanticSearchResponse } from '../lib/types';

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

export function useSemanticSearch(onResults: (result: SemanticSearchResponse) => void) {
  const [search, setSearch] = useState(EMPTY_SEARCH);
  const [requests] = useState(() => new ResourceRefresh());
  useEffect(() => () => requests.cancelAll(), [requests]);

  const reset = useCallback(() => {
    requests.cancelAll();
    setSearch(EMPTY_SEARCH);
  }, [requests]);

  const run = useCallback(async (target: SemanticSearchTarget) => {
    const source = 'source' in target ? target.source : null;
    const query = 'query' in target ? target.query.trim() : '';
    if (!source && !query) {
      reset();
      return;
    }

    const started = { ...EMPTY_SEARCH, source, query, loading: true };
    setSearch(started);

    await requests.load(
      'semantic-search',
      signal => source ? api.findSimilarVisual(source.id, 30, signal) : api.semanticSearch(query, 60, signal),
      result => {
        setSearch({ ...started, loading: false, result });
        onResults(result);
      },
      error => {
        const fallback = source ? '以图搜图失败' : 'AI 语义搜索失败';
        const message = error instanceof Error && error.message ? error.message : fallback;
        setSearch({ ...started, loading: false, error: error instanceof Error && error.name === 'AbortError' ? null : message });
      },
    );
  }, [onResults, requests, reset]);

  const patchMedia = useCallback((media: MediaItem) => {
    setSearch(current => {
      if (!current.result) return current;
      const items = current.result.items.map(item => item.media.id === media.id
        ? { ...item, media: { ...item.media, ...media } }
        : item);
      return { ...current, result: { ...current.result, items } };
    });
  }, []);

  const removeMedia = useCallback((id: number) => {
    setSearch(current => {
      if (!current.result) return current;
      const items = current.result.items.filter(item => item.media.id !== id);
      return { ...current, result: { ...current.result, items } };
    });
  }, []);

  return { search, run, reset, patchMedia, removeMedia };
}
