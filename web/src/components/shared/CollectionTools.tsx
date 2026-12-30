import { ArrowLeft, Menu, RefreshCw } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useNavigationActions } from '../../context/NavigationContext';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { ModalShell } from './ModalShell';

export function CollectionHeader({ title, back, reload, busy, children }: {
  title: string; back?: () => void; reload: () => void; busy?: boolean; children?: ReactNode;
}) {
  const nav = useNavigationActions();
  return (
    <header className="shrink-0 flex items-center gap-1 pl-2 pr-3 sm:px-5 pb-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] border-b border-zinc-200 dark:border-zinc-800">
      {back ? (
        <button type="button" aria-label="返回家庭相册" className="tool-icon" onClick={back}><ArrowLeft /></button>
      ) : (
        <button type="button" aria-label="打开菜单" className="tool-icon md:hidden" onClick={() => nav.setMobileMenuOpen(true)}><Menu /></button>
      )}
      <h1 className="min-w-0 flex-1 truncate text-base font-semibold" title={title}>{title}</h1>
      <button type="button" aria-label="刷新" title="刷新" className="tool-icon" disabled={busy} onClick={reload}>
        <RefreshCw className={busy ? 'animate-spin' : ''} />
      </button>
      {children}
    </header>
  );
}

export function LoadNotice({ error, retry, label = '正在加载…' }: { error?: string; retry: () => void; label?: string }) {
  return error ? (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-2 p-3 text-sm text-red-600 dark:text-red-400">
      {error}<button type="button" onClick={retry} className="tool-btn">重试</button>
    </div>
  ) : <div role="status" className="py-8 text-center text-sm text-zinc-500">{label}</div>;
}

export function ToolModal({ title, icon, children, footer, busy, large, onClose, headerExtra }: {
  title: string; icon?: ReactNode; children: ReactNode; footer?: ReactNode; busy?: boolean; large?: boolean;
  onClose?: () => void; headerExtra?: ReactNode;
}) {
  const { setToolDialog } = useOverlay();
  const { dismissToast } = useCatalog();
  const close = onClose ?? (() => setToolDialog(null));
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dismissToast();
    const viewport = window.visualViewport;
    const root = host.current;
    if (!viewport || !root) return;
    let frame = 0;
    const sync = () => {
      // Keep text fields and the submit row above the software keyboard.
      // Let the browser handle zoom and panning itself.
      const normal = viewport.scale === 1;
      root.style.setProperty('--visible-top', normal ? viewport.offsetTop + 'px' : '0px');
      root.style.setProperty('--visible-height', normal ? viewport.height + 'px' : '100dvh');
    };
    const resize = () => {
      sync();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const field = document.activeElement;
        if (viewport.scale === 1 && root.contains(field) && field?.matches('input:not([type="range"]), textarea, select')) {
          field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      });
    };
    sync();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', sync);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', sync);
    };
  }, [dismissToast]);
  return (
    <div ref={host} className="contents">
      <ModalShell open title={title} ariaLabel={title} icon={icon} headerExtra={headerExtra}
        onClose={close} onEscape={() => { if (!busy) close(); }} disableClose={busy}
        maxWidthClass={large ? 'max-w-4xl' : 'max-w-md'}
        maxHeightClass={large ? 'h-full sm:max-h-[52rem]' : 'max-h-full'}
        backdropClass="z-50 collection-dialog" cardClassName="@container"
        headerClassName="px-4 py-1 sm:py-2 [&_button]:min-h-11 [&_button]:min-w-11 [&_button]:grid [&_button]:place-items-center"
        footer={footer && <div className="shrink-0 max-h-[38%] overflow-y-auto border-t border-zinc-200 dark:border-zinc-800 px-3 py-2">{footer}</div>}>
        {children}
      </ModalShell>
    </div>
  );
}
