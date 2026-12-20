import React from 'react';
import { X } from 'lucide-react';
import { useModalFocus } from '../../hooks/useModalFocus';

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

  if (!open) return null;
  if (embedded) return <>{children}</>;

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      className={`fixed inset-0 safe-dialog ${backdropClass} flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs`}
    >
      <div
        className={`w-full ${maxWidthClass} ${maxHeightClass} flex flex-col rounded-t-2xl sm:rounded-2xl bg-white dark:bg-zinc-900 border-t sm:border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0 ${cardClassName}`}
      >
        <div
          className={`flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 shrink-0 ${headerClassName}`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {icon}
            <div className="min-w-0">
              <h2 className="text-base font-semibold truncate">{title}</h2>
              {subtitle && <p className="text-xs text-zinc-500">{subtitle}</p>}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {headerExtra}
            <button
              type="button"
              disabled={disableClose}
              onClick={onClose}
              aria-label="关闭窗口"
              className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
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
