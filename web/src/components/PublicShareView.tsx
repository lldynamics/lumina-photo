import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Lock, Moon, Sun } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { api, ApiHttpError } from '../lib/api';
import { debugFallback } from '../lib/debug';
import { loadUserPreferences, resolveTheme, resolveThemeIsDark } from '../lib/preferences';
import { isUnencryptedRemoteUrl } from '../lib/shareUrl';
import type { MediaItem, PublicShareResponse } from '../lib/types';
import { OfflineServiceIllustration } from './shared/Illustrations';
import { Notice } from './shared/ui';
import { VirtualTimeline } from './VirtualTimeline';

const Lightbox = lazy(() => import('./Lightbox').then((m) => ({ default: m.Lightbox })));

const ShareTimeline = React.memo(VirtualTimeline);
const emptyFilter = {};
const noSelection = new Set<number>();
const noop = () => {};

export const PublicShareView: React.FC<{ token: string }> = ({ token }) => <SharePage key={token} token={token} />;

const SharePage: React.FC<{ token: string }> = ({ token }) => {
  const [data, setData] = useState<PublicShareResponse | null>(null);
  const [error, setError] = useState<{ message: string; page: number; retryable: boolean } | null>(null);
  const [loadingPage, setLoadingPage] = useState<number | null>(null);
  const [passcode, setPasscode] = useState('');
  const [lightboxId, setLightboxId] = useState<number | null>(null);
  const [lightboxItems, setLightboxItems] = useState<MediaItem[]>([]);
  const lightboxHistoryPushedRef = useRef(false);
  const closingLightboxBackRef = useRef(false);

  useEffect(() => {
    const onPopState = () => {
      if (closingLightboxBackRef.current) {
        closingLightboxBackRef.current = false;
        lightboxHistoryPushedRef.current = false;
        return;
      }
      if (lightboxHistoryPushedRef.current) {
        lightboxHistoryPushedRef.current = false;
        setLightboxId(null);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const openShareLightbox = useCallback((item: MediaItem, list: MediaItem[]) => {
    setLightboxItems(list);
    setLightboxId(item.id);
    if (!lightboxHistoryPushedRef.current) {
      lightboxHistoryPushedRef.current = true;
      window.history.pushState({ luminaShareLightbox: true }, '');
    }
  }, []);

  const closeShareLightbox = useCallback(() => {
    setLightboxId(null);
    if (lightboxHistoryPushedRef.current) {
      lightboxHistoryPushedRef.current = false;
      closingLightboxBackRef.current = true;
      window.history.back();
    }
  }, []);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const unlockAct = useAsyncAction('验证失败');

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const [darkOverride, setDarkOverride] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem('lumina_share_theme_v1');
      if (saved === 'dark') return true;
      if (saved === 'light') return false;
    } catch {
      debugFallback('PublicShareView.readThemeOverride');
    }
    return null;
  });
  const [resolvedDark, setResolvedDark] = useState(false);

  const toggleShareTheme = () => {
    const next = !resolvedDark;
    setDarkOverride(next);
    try {
      localStorage.setItem('lumina_share_theme_v1', next ? 'dark' : 'light');
    } catch {
      debugFallback('PublicShareView.saveThemeOverride');
    }
  };

  useEffect(() => {
    const prefs = loadUserPreferences();
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = (sysDark: boolean) => {
      const isDark = darkOverride ?? resolveThemeIsDark(prefs.themeMode, sysDark);
      const preferredLight = prefs.themeMode === 'paper' ? 'paper' : 'light';
      const preferredDark = prefs.themeMode === 'oled' ? 'oled' : 'dark';
      const resolved = darkOverride === null
        ? resolveTheme(prefs.themeMode, sysDark)
        : (darkOverride ? preferredDark : preferredLight);
      const root = document.documentElement;
      root.classList.toggle('dark', isDark);
      root.dataset.theme = resolved;
      root.dataset.tileStyle = prefs.tileStyle;
      setResolvedDark(isDark);
      const color = resolved === 'oled' ? '#000000' : resolved === 'dark' ? '#0f1115' : resolved === 'paper' ? '#faf8f4' : '#ffffff';
      document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', color));
    };
    apply(mq?.matches ?? false);
    const onChange = (e: MediaQueryListEvent) => apply(e.matches);
    mq?.addEventListener?.('change', onChange);
    return () => mq?.removeEventListener?.('change', onChange);
  }, [darkOverride]);

  const httpWarning = isUnencryptedRemoteUrl(window.location.href) && (
    <Notice tone="warn" role="note" className="rounded-none border-x-0">
      当前 HTTP 连接本身不加密口令和照片。请联系分享者使用可信 HTTPS，或确认双方通过 Tailscale 等加密网络连接。
    </Notice>
  );

  const requestId = useRef(0);
  const loadShare = useCallback(async (page = 1) => {
    const id = ++requestId.current;
    setLoadingPage(page);
    setError(null);
    try {
      const res = await api.getPublicShare(token, page);
      if (id === requestId.current) setData(res);
    } catch (err) {
      if (id !== requestId.current) return;
      const retryable = !(err instanceof ApiHttpError) || err.status >= 500 || err.status === 408 || err.status === 429;
      if (!retryable) setData(null);
      setError({ message: (err as Error).message || '无法加载共享相册', page, retryable });
    } finally {
      if (id === requestId.current) setLoadingPage(null);
    }
  }, [token]);

  const invalidateRequests = useCallback(() => { requestId.current++; }, []);
  useEffect(() => {
    void loadShare();
    return invalidateRequests;
  }, [loadShare, invalidateRequests]);

  if (error && !data) {
    return (
      <div className="min-h-dvh safe-card flex flex-col items-center justify-center text-center lumina-mesh-bg gap-2">
        <OfflineServiceIllustration className="w-24 h-20 mb-1" />
        <div role="alert" className="text-base font-semibold">{error.message}</div>
        {error.retryable ? (
          <button type="button" className="mt-2 px-5 py-2.5 rounded-xl bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white text-xs font-medium shadow-sm transition-colors" onClick={() => void loadShare(error.page)}>重新加载</button>
        ) : (
          <div className="text-xs text-zinc-500 mt-1">请联系分享者确认链接是否在有效期内</div>
        )}
      </div>
    );
  }

  if (!data) {
    return (
      <div role="status" className="min-h-dvh safe-card flex flex-col items-center justify-center lumina-mesh-bg gap-3">
        <img src="/icon.svg?v=3" alt="" className="w-12 h-12 rounded-2xl shadow-md motion-safe:animate-pulse" />
        <div className="text-sm text-zinc-600 dark:text-zinc-300">正在加载共享相册…</div>
      </div>
    );
  }

  if (data.requiresPasscode && !data.unlocked) {
    return (
      <div className="min-h-dvh safe-card flex items-center justify-center lumina-mesh-bg">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (unlockAct.busy || !passcode.trim()) return;
            void unlockAct.run(async () => { await api.unlockPublicShare(token, passcode); setPasscode(''); await loadShare(); });
          }}
          className="lumina-modal-in w-full max-w-sm rounded-3xl bg-[var(--lumina-surface)]/92 backdrop-blur-xl border border-[var(--lumina-border)] shadow-2xl p-6 space-y-4"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-[var(--lumina-accent-soft)] flex items-center justify-center text-[var(--lumina-accent-text)] shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold wrap-anywhere">{data.title}</h1>
              <p className="text-xs text-zinc-500">
                {data.itemCount > 0 ? `共 ${data.itemCount} 张照片/视频 · 请输入访问口令` : '分享相册 · 请输入访问口令'}
              </p>
            </div>
          </div>

          {httpWarning}
          <input
            type="password" aria-label="分享访问口令" autoFocus value={passcode} onChange={(e) => setPasscode(e.target.value)}
            placeholder="输入访问口令..."
            className="w-full px-3.5 py-2.5 rounded-xl text-sm border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)] focus:border-[var(--lumina-accent)] transition-colors"
          />

          {(unlockAct.error || error) && <div role="alert" className="text-xs text-red-500">{unlockAct.error || error?.message}</div>}

          <button type="submit" disabled={unlockAct.busy || !passcode.trim()} className="w-full py-2.5 rounded-xl text-sm font-medium bg-[var(--lumina-accent)] text-white hover:bg-[var(--lumina-accent-hover)] shadow-sm transition-colors disabled:opacity-50">
            {unlockAct.busy ? '正在验证...' : '解锁查看'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-dvh safe-inline pb-[env(safe-area-inset-bottom)] flex flex-col bg-[var(--lumina-bg)]">
      <header className="border-b border-[var(--lumina-border)] bg-[var(--lumina-bg)]/90 backdrop-blur-md px-4 sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <img src="/icon.svg?v=3" alt="" className="w-8 h-8 rounded-xl shadow-xs shrink-0" />
          <div className="min-w-0">
            <h1 className="text-base font-semibold truncate">{data.title}</h1>
            <div className="text-xs text-zinc-500">Lumina 相册 局域网共享 · {data.itemCount} 项</div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {data.pageCount > 1 && (
            <nav aria-label="分享相册分页" aria-busy={loadingPage !== null} className="inline-flex items-center gap-1 p-1 rounded-full bg-[var(--lumina-surface-muted)] border border-[var(--lumina-border)] text-xs">
              <button
                type="button"
                disabled={loadingPage !== null || data.page <= 1}
                onClick={() => void loadShare(data.page - 1)}
                className="min-h-9 sm:min-h-7 px-2.5 rounded-full inline-flex items-center gap-1 hover:bg-[var(--lumina-surface)] disabled:opacity-40 transition-colors"
              >
                <ChevronLeft className="w-3.5 h-3.5" />上一页
              </button>
              <span className="px-2 font-medium tabular-nums text-zinc-600 dark:text-zinc-300">{data.page} / {data.pageCount}</span>
              <button
                type="button"
                disabled={loadingPage !== null || data.page >= data.pageCount}
                onClick={() => void loadShare(data.page + 1)}
                className="min-h-9 sm:min-h-7 px-2.5 rounded-full inline-flex items-center gap-1 hover:bg-[var(--lumina-surface)] disabled:opacity-40 transition-colors"
              >
                下一页<ChevronRight className="w-3.5 h-3.5" />
              </button>
            </nav>
          )}
          <button
            type="button"
            onClick={toggleShareTheme}
            aria-label={resolvedDark ? '切换浅色外观' : '切换深色外观'}
            title={resolvedDark ? '切换浅色外观' : '切换深色外观'}
            className="size-10 sm:size-9 rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] hover:bg-[var(--lumina-surface-muted)] flex items-center justify-center text-zinc-600 dark:text-zinc-300 transition-colors"
          >
            {resolvedDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          {data.allowDownload && data.items.length > 0 && (
            <a href={`/api/public/shares/${encodeURIComponent(token)}/download-zip`} className="min-h-10 sm:min-h-9 px-3.5 py-2 rounded-xl text-xs font-medium bg-[var(--lumina-accent)] text-white hover:bg-[var(--lumina-accent-hover)] shadow-xs transition-colors flex items-center gap-1.5 shrink-0">
              <Download className="w-3.5 h-3.5" />打包下载全部
            </a>
          )}
        </div>
      </header>

      {httpWarning}
      {error && (
        <Notice tone="warn" role="alert" className="rounded-none border-x-0 border-t-0 flex items-center gap-3">
          <span>{error.message}</span>
          <button type="button" className="font-medium underline" onClick={() => void loadShare(error.page)}>重试</button>
        </Notice>
      )}

      <ShareTimeline
        key={token + ":" + data.page} filter={emptyFilter} density="standard" reloadToken={0} selectedIds={noSelection}
        onToggleSelect={noop} onSelectMultiple={noop}
        onOpenLightbox={openShareLightbox}
        shareToken={token} staticItems={data.items}
      />

      {lightboxId !== null && (
        <Suspense fallback={<div className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center text-xs text-zinc-400">正在打开大图…</div>}>
          <Lightbox items={lightboxItems} currentId={lightboxId} onClose={closeShareLightbox} onChangeId={setLightboxId} onMutated={noop} onNotify={notify} shareToken={token} allowDownload={data.allowDownload} ambientBackdrop />
        </Suspense>
      )}

      {toast && (
        <div className="fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-50 max-w-[calc(100vw-2rem)] truncate px-4 py-2 rounded-full bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
};
