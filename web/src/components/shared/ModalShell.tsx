import React from 'react';
import { X } from 'lucide-react';
import { useModalFocus } from '../../hooks/useModalFocus';
import { useSheetDrag } from '../../hooks/useSheetDrag';

// Settings renders one embedded panel at a time and owns its close controls.
export const EmbeddedCloseContext = React.createContext<((busy: boolean) => void) | null>(null);

export interface ModalShellProps {
  open: boolean;
  embedded?: boolean;
  onClose: () => void;
  onEscape?: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  ariaLabel: string;
  icon?: React.ReactNode;
  headerExtra?: React.ReactNode;
  maxWidthClass?: string;
  maxHeightClass?: string;
  backdropClass?: string;
  headerClassName?: string;
  cardClassName?: string;
  disableClose?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export const ModalShell: React.FC<ModalShellProps> = ({
  open,
  embedded = false,
  onClose,
  onEscape,
  title,
  subtitle,
  ariaLabel,
  icon,
  headerExtra,
  maxWidthClass = 'max-w-2xl',
  maxHeightClass = 'max-h-[min(92dvh,100%)] sm:max-h-[min(90dvh,100%)]',
  backdropClass = 'z-50',
  headerClassName = 'px-5 py-4',
  cardClassName = '',
  disableClose = false,
  footer,
  children,
}) => {
  const setParentBusy = React.useContext(EmbeddedCloseContext);
  React.useLayoutEffect(() => {
    if (!open || !embedded || !disableClose || !setParentBusy) return;
    setParentBusy(true);
    return () => setParentBusy(false);
  }, [open, embedded, disableClose, setParentBusy]);
  const modalRef = useModalFocus(open && !embedded, disableClose ? () => {} : onEscape);
  const sheetDrag = useSheetDrag(open && !embedded && !disableClose, onClose);

  if (!open) return null;
  if (embedded) return <>{children}</>;

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      style={sheetDrag.offset > 0 ? { backgroundColor: `rgba(0, 0, 0, ${(0.55 * (1 - sheetDrag.progress * 0.65)).toFixed(3)})` } : undefined}
      className={`lumina-fade-in fixed inset-0 safe-dialog ${backdropClass} flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm`}
    >
      <div
        style={sheetDrag.offset > 0 ? { transform: `translateY(${sheetDrag.offset}px)`, transition: 'none' } : undefined}
        className={`lumina-modal-in w-full ${maxWidthClass} ${maxHeightClass} flex flex-col rounded-t-3xl sm:rounded-2xl bg-[var(--lumina-surface)] border-t sm:border border-[var(--lumina-border)] shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0 transition-transform duration-150 ${cardClassName}`}
      >
        {!disableClose && (
          <div {...sheetDrag.handlers} className="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0 touch-none cursor-grab">
            <span aria-hidden="true" className="w-10 h-1 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          </div>
        )}
        <div
          {...(disableClose ? {} : sheetDrag.handlers)}
          className={`flex items-center justify-between border-b border-[var(--lumina-border)] shrink-0 ${headerClassName}`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {icon}
            <div className="min-w-0">
              <h2 className="text-base font-semibold truncate">{title}</h2>
              {subtitle && <p className="text-xs text-zinc-500 dark:text-zinc-400">{subtitle}</p>}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {headerExtra}
            <button
              type="button"
              disabled={disableClose}
              onClick={onClose}
              aria-label="关闭窗口"
              className="size-11 sm:size-8 grid place-items-center rounded-xl hover:bg-[var(--lumina-surface-muted)] disabled:opacity-40 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        {children}
        {footer}
      </div>
    </div>
  );
};

export const ErrorBanner: React.FC<{
  message: string | null | undefined;
  className?: string;
}> = ({ message, className = '' }) => {
  if (!message) return null;
  return (
    <div
      className={`text-xs text-red-500 bg-red-50 dark:bg-red-950/40 px-3 py-2 rounded-xl ${className}`}
    >
      {message}
    </div>
  );
};
