import { useConfirm } from './shared/Confirmation';
import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, Link2, Lock, Share2, ShieldCheck, Trash2 } from 'lucide-react';
import { useAsyncAction, useCopyText } from '../hooks/useAsync';
import { api } from '../lib/api';
import { MIN_SHARE_PASSCODE, newSharePasscodeError } from '../../../shared/sharePasscode';
import { svgToDataUrl } from '../lib/format';
import { getUserPermissions } from '../lib/permissions';
import {
  chooseShareBaseUrl, isLoopbackHost, isUnencryptedRemoteUrl, shareQrMatchesLink,
} from '../lib/shareUrl';
import type { AuthStatusResponse, ShareItem } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { Field, INPUT_CLS, Notice } from './shared/ui';

type ShareTarget =
  | { shareType: 'album'; albumId: number; defaultTitle: string }
  | { shareType: 'folder'; libraryId: number; folderPath: string; defaultTitle: string }
  | { shareType: 'selection'; mediaIds: number[]; defaultTitle: string }
  | null;

export const ShareModal: React.FC<{
  open: boolean;
  embedded?: boolean;
  target: ShareTarget;
  authStatus: AuthStatusResponse | null;
  onOpenSecurity: () => void;
  onClose: () => void;
}> = ({ open, embedded, target, authStatus, onOpenSecurity, onClose }) => {
  const ask = useConfirm(open);
  const [title, setTitle] = useState('');
  const [passcode, setPasscode] = useState('');
  const [allowDownload, setAllowDownload] = useState(true);
  const [stripExif, setStripExif] = useState(true);
  const [expiresInHours, setExpiresInHours] = useState('168');
  const [createdShare, setCreatedShare] = useState<ShareItem | null>(null);
  const [listing, setListing] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [lanBaseUrl, setLanBaseUrl] = useState<string | null>(null);
  const [publicOrigin, setPublicOrigin] = useState<string | null>(null);

  const act = useAsyncAction('生成分享链接失败');
  const { clearError } = act;
  const { copiedKey, copy } = useCopyText();

  const { isGlobalAdmin } = getUserPermissions(authStatus);
  const requestRef = React.useRef<AbortController | null>(null);
  const loadExisting = useCallback(async () => {
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    setListing('loading');
    const [sharesRes, netRes] = await Promise.all([
      api.getShares(request.signal).catch(() => null),
      isGlobalAdmin ? api.getNetworkInfo(request.signal).catch(() => null) : null,
    ]);
    if (request.signal.aborted) return;
    setListing(sharesRes ? 'ready' : 'failed');
    setShares(sharesRes?.shares ?? []);
    setLanBaseUrl(netRes?.lanAddresses[0]?.url ?? netRes?.localUrl ?? null);
    setPublicOrigin(netRes?.publicUrl ?? null);
  }, [isGlobalAdmin]);

  useEffect(() => {
    if (!open) return;
    setCreatedShare(null); setPasscode(''); setAllowDownload(true); setStripExif(true);
    setLanBaseUrl(null); setPublicOrigin(null); clearError();
    setTitle(target?.defaultTitle ?? '精选照片分享');
    setShares([]);
    void loadExisting();
    return () => { requestRef.current?.abort(); };
  }, [clearError, open, target, loadExisting, authStatus?.currentUser?.id]);

  if (!open) return null;

  const baseFor = (share?: ShareItem | null) =>
    chooseShareBaseUrl(window.location.origin, share?.qrBaseUrl ?? lanBaseUrl, publicOrigin);
  const shareBaseUrl = baseFor(createdShare ?? shares[0]);
  const fullShareUrl = (share: ShareItem) => `${baseFor(share)}${share.sharePath}`;

  // A write can finish after its modal has closed. Suppress both its result
  // and its error in the next view without cancelling a submitted mutation.
  const runAction = (action: (signal: AbortSignal) => Promise<void>, fallback?: string) => {
    const signal = requestRef.current?.signal;
    if (!signal || signal.aborted) return;
    void act.run(async () => {
      try { await action(signal); }
      catch (error) { if (!signal.aborted) throw error; }
    }, fallback);
  };

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!target) return;
    runAction(async signal => {
      const error = newSharePasscodeError(passcode);
      if (error) throw new Error(error);
      const res = await api.createShare({
        title: title.trim() || '我的共享相册',
        shareType: target.shareType,
        albumId: target.shareType === 'album' ? target.albumId : undefined,
        libraryId: target.shareType === 'folder' ? target.libraryId : undefined,
        folderPath: target.shareType === 'folder' ? target.folderPath : undefined,
        mediaIds: target.shareType === 'selection' ? target.mediaIds : undefined,
        passcode: passcode.trim() || undefined,
        allowDownload, stripExif,
        expiresInHours: expiresInHours === 'never' ? null : Number(expiresInHours),
      });
      if (signal.aborted) return;
      setPasscode('');
      setCreatedShare(res.share);
      await loadExisting();
    });
  };

  return (
    <ModalShell
      open={open} embedded={embedded} onClose={onClose} disableClose={act.busy} onEscape={onClose}
      ariaLabel="分享相册" title="分享链接与二维码" icon={<Share2 className="w-5 h-5 text-indigo-500" />} maxWidthClass="max-w-lg"
    >
      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {isGlobalAdmin && authStatus && !authStatus.hasPasscode && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/30 p-3 flex items-center justify-between gap-3 text-xs">
            <div className="flex items-start gap-2 text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <span>局域网设备访问主相册需要管理员口令或家庭成员账号。分享访客使用本链接访问选定内容。</span>
            </div>
            <button type="button" onClick={onOpenSecurity} className="px-2.5 py-1.5 rounded-lg bg-amber-600 text-white font-medium shrink-0 hover:bg-amber-700">
              去设口令
            </button>
          </div>
        )}

        <Notice tone="error">{act.error}</Notice>

        {(target || shares.length > 0) && isUnencryptedRemoteUrl(shareBaseUrl) && (
          <Notice tone="warn" role="note" className="p-3">
            分享地址使用 HTTP，本身不加密口令和照片；请使用可信 HTTPS，或确认双方通过 Tailscale 等加密网络连接。
          </Notice>
        )}
        {(target || shares.length > 0) && isLoopbackHost(new URL(shareBaseUrl).hostname) && (
          <p className="text-xs text-zinc-500">
            此链接仅在本机可用。供其他设备访问时，请在「家庭与共享 → 手机浏览相册」按向导配置 HTTPS（或内网显式启用 LUMINA_ALLOW_INSECURE_LAN=1）并以 HOST=0.0.0.0 启动。
          </p>
        )}

        {createdShare ? (
          <div className="rounded-2xl border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/60 dark:bg-indigo-950/30 p-4 flex flex-col items-center gap-3 text-center">
            <div className="text-sm font-semibold">{createdShare.title}</div>
            {createdShare.qrSvg && shareQrMatchesLink(shareBaseUrl, createdShare.qrBaseUrl ?? null) ? (
              <div className="w-44 h-44 rounded-xl bg-white p-2 shadow-xs">
                <img src={svgToDataUrl(createdShare.qrSvg)} alt="分享二维码" className="w-full h-full object-contain" />
              </div>
            ) : (
              <p className="text-xs text-zinc-500">当前没有与分享地址一致的二维码。可复制下面的链接，或配置与证书匹配的 HTTPS 访问地址。</p>
            )}
            <div className="text-xs font-mono break-all bg-white dark:bg-zinc-900 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 w-full">
              {fullShareUrl(createdShare)}
            </div>
            <div className="flex items-center gap-2 w-full">
              <button
                type="button" onClick={() => void copy(fullShareUrl(createdShare), 'created')}
                className="flex-1 py-2 rounded-xl text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-700 flex items-center justify-center gap-1.5"
              >
                {copiedKey === 'created' ? <><Check className="w-3.5 h-3.5" />已复制分享链接</> : <><Copy className="w-3.5 h-3.5" />复制分享链接</>}
              </button>
              <a href={createdShare.sharePath} target="_blank" rel="noreferrer" className="px-4 py-2 rounded-xl text-xs font-medium border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                打开预览
              </a>
            </div>
          </div>
        ) : target ? (
          <form onSubmit={handleCreate} className="space-y-3">
            <Field label="分享标题">
              <input value={title} onChange={(e) => setTitle(e.target.value)} className={`${INPUT_CLS} focus:border-indigo-500`} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="访问口令（可选）">
                <input value={passcode} onChange={(e) => setPasscode(e.target.value)} type="password" autoComplete="new-password" placeholder={`至少 ${MIN_SHARE_PASSCODE} 个字符，留空则免密访问`} className={`${INPUT_CLS} focus:border-indigo-500`} />
              </Field>
              <Field label="有效期">
                <select value={expiresInHours} onChange={(e) => setExpiresInHours(e.target.value)} className={INPUT_CLS}>
                  <option value="24">24 小时</option>
                  <option value="168">7 天</option>
                  <option value="720">30 天</option>
                  <option value="never">长期有效</option>
                </select>
              </Field>
            </div>
            <div className="space-y-2 pt-1">
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={allowDownload} onChange={(e) => setAllowDownload(e.target.checked)} className="rounded" />
                允许访客下载照片和打包 ZIP
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer text-zinc-600 dark:text-zinc-300 pl-5">
                <input type="checkbox" checked={stripExif} onChange={(e) => setStripExif(e.target.checked)} className="rounded" />
                <span className="flex items-center gap-1"><ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />移除分享照片和视频中的位置与设备信息</span>
              </label>
            </div>
            <button type="submit" disabled={act.busy} className="w-full py-2.5 rounded-xl text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
              {act.busy ? '生成中...' : '生成分享链接与二维码'}
            </button>
          </form>
        ) : null}

        {listing === 'loading' && <p role="status" className="text-sm">正在读取分享链接…</p>}
        {listing === 'failed' && <p className="text-sm" role="alert">分享链接读取失败。<button type="button" disabled={act.busy} className="underline" onClick={() => void loadExisting()}>重试</button></p>}
        {embedded && listing === 'ready' && !shares.length && <p className="text-sm">暂无分享链接。请在照片墙选中照片，点击「分享」创建链接。</p>}
        {shares.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
            <div className="text-xs font-semibold text-zinc-500">已创建的分享 ({shares.length})</div>
            <div className="space-y-2">
              {shares.map((s) => (
                <div key={s.id} className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium truncate flex items-center gap-1.5">
                      {s.hasPasscode && <Lock className="w-3 h-3 text-amber-500 shrink-0" />}{s.title}
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      {s.itemCount} 项 · {s.allowDownload ? (s.stripExif ? '允许脱敏下载' : '允许原图下载') : '仅浏览'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button type="button" onClick={() => void copy(fullShareUrl(s), `share-${s.id}`)} className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label={`复制「${s.title}」分享链接`} title="复制链接">
                      {copiedKey === `share-${s.id}` ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Link2 className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button" aria-label={`撤销「${s.title}」的分享`} title="撤销分享" disabled={act.busy}
                      onClick={async () => {
                        const view = requestRef.current;
                        if (!await ask(`确定撤销分享「${s.title}」？原有链接和二维码将立即失效。`)) return;
                        if (view?.signal.aborted) return;
                        runAction(async signal => {
                          await api.deleteShare(s.id);
                          if (signal.aborted) return;
                          setCreatedShare((current) => current?.id === s.id ? null : current);
                          setShares((current) => current.filter((share) => share.id !== s.id));
                        }, '撤销分享失败');
                      }}
                      className="p-1.5 rounded-lg hover:bg-red-100 dark:hover:bg-red-950/60 text-zinc-400 hover:text-red-500"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
};
