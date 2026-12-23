import React, { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sessionProof, subscribeSessionProofVersion } from '../../lib/gallerySession';
import { ModalShell } from './ModalShell';

type Request = { owner: object; message: string; label: string; finish: (ok: boolean) => void };
type Host = { ask: (request: Request) => void; cancel: (owner: object) => void };
const Context = createContext<Host | null>(null);

export function useConfirm(scope?: unknown) {
  const host = useContext(Context);
  const owner = useRef<object | null>(null);
  useLayoutEffect(() => {
    const id = {};
    owner.current = id;
    return () => { owner.current = null; host?.cancel(id); };
  }, [host, scope]);
  return useCallback((message: string, label = '确认') => new Promise<boolean>(resolve => {
    const id = owner.current;
    if (!host || !id) return resolve(false);
    const proof = sessionProof();
    host.ask({ owner: id, message, label, finish: ok => resolve(ok && id === owner.current && proof === sessionProof()) });
  }), [host]);
}

export function ConfirmationProvider({ children }: { children: React.ReactNode }) {
  const pending = useRef<Request | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const settle = useCallback((ok: boolean) => {
    const current = pending.current;
    if (!current) return;
    pending.current = null;
    setRequest(null);
    current.finish(ok);
  }, []);
  const host = React.useMemo<Host>(() => ({
    ask(next) {
      // Ignore duplicate actions while the first decision is pending.
      if (pending.current) return next.finish(false);
      pending.current = next;
      setRequest(next);
    },
    cancel(id) { if (pending.current?.owner === id) settle(false); },
  }), [settle]);
  useLayoutEffect(() => {
    const cancel = () => settle(false);
    window.addEventListener('popstate', cancel);
    const unsubscribe = subscribeSessionProofVersion(cancel);
    return () => {
      window.removeEventListener('popstate', cancel);
      unsubscribe();
      cancel();
    };
  }, [settle]);
  const dismiss = () => settle(false);
  return <Context.Provider value={host}>
    {children}
    {request && createPortal(
      <div onKeyDown={event => event.stopPropagation()} data-confirmation="">
        <ModalShell open title="确认操作" ariaLabel="确认操作" onClose={dismiss} onEscape={dismiss}
          backdropClass="z-[1000]" maxWidthClass="max-w-md"
          footer={<div className="flex justify-end gap-3 p-4">
            <button type="button" onClick={dismiss} className="min-h-11 px-4 rounded-xl border dark:border-zinc-700">取消</button>
            <button type="button" onClick={() => settle(true)} className="min-h-11 px-4 rounded-xl bg-rose-600 text-white hover:bg-rose-700">{request.label}</button>
          </div>}>
          <p className="overflow-y-auto p-5 text-sm whitespace-pre-wrap break-words">{request.message}</p>
        </ModalShell>
      </div>, document.body)}
  </Context.Provider>;
}
