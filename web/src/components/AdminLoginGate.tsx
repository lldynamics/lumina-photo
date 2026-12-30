import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { api } from '../lib/api';
import { isUnencryptedRemoteUrl } from '../lib/shareUrl';
import type { AuthStatusResponse } from '../lib/types';
import { AdminSetup } from './AdminSetup';
import { INPUT_CLS, Notice, SegmentedControl } from './shared/ui';

export const AdminLoginGate: React.FC<{
  authStatus?: AuthStatusResponse | null;
  onUnlocked: (status: AuthStatusResponse) => void;
}> = ({ authStatus, onUnlocked }) => {
  const [username, setUsername] = useState('');
  const [passcode, setPasscode] = useState('');
  const [memberMode, setMemberMode] = useState(Boolean(authStatus?.hasUsers));
  const { busy: submitting, error, setError, run } = useAsyncAction('验证失败');

  const namedLogin = Boolean(authStatus?.usernameRequired);
  const showUsername = namedLogin || memberMode;
  const adminPasscodeMissingOnLan = Boolean(!memberMode && authStatus && !authStatus.isLoopback && !authStatus.hasPasscode);
  const localOwner = !memberMode && authStatus?.isLoopback && !authStatus.hasPasscode;
  if (authStatus?.setupRequired) return <AdminSetup allowed={Boolean(authStatus.setupAllowed)} onUnlocked={onUnlocked} />;

  return (
    <div className="min-h-dvh safe-card flex items-center justify-center lumina-mesh-bg text-zinc-900 dark:text-zinc-100">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!passcode.trim() || (showUsername && !username.trim())) return;
          void run(async () => {
            const res = await api.loginAdmin(passcode.trim(), showUsername ? username.trim() : undefined);
            onUnlocked(res.status);
          });
        }}
        className="lumina-modal-in w-full max-w-sm rounded-3xl bg-[var(--lumina-surface)]/92 backdrop-blur-xl border border-[var(--lumina-border)] shadow-2xl p-6 sm:p-7 space-y-4"
      >
        <div className="flex items-center gap-3.5">
          <img src="/icon.svg?v=3" alt="Lumina 相册" className="w-12 h-12 rounded-2xl shadow-md shrink-0" />
          <div>
            <h1 className="text-base font-semibold tracking-tight">Lumina 相册 · 登录</h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{namedLogin ? '请输入账号和密码' : memberMode ? '请使用家庭成员账号登录' : localOwner ? '本机管理员登录' : '管理员账号 · admin'}</p>
          </div>
        </div>

        {isUnencryptedRemoteUrl(window.location.href) && (
          <Notice tone="warn" role="note">
            当前地址使用 HTTP。普通局域网连接的口令和照片未加密；请优先使用可信 HTTPS 或 Tailscale 加密网络。
          </Notice>
        )}

        {localOwner && (
          <div className="space-y-2 text-xs leading-relaxed">
            <p>尚未设置管理员密码。请在运行相册的电脑上用本机凭据登录，再到「安全与成员」设置密码。</p>
            <details className="space-y-2 break-words">
              <summary className="cursor-pointer font-medium text-[var(--lumina-accent-text)]">如何找到本机凭据</summary>
              <p>使用 Mac 菜单栏或 Linux 托盘时，选择「复制初次登录凭据」，在 60 秒内粘贴到下方登录。凭据仅本机可用一次，请勿分享。</p>
              <p>没有托盘入口时，可手动查找本机凭据。</p>
              <ol className="list-decimal pl-4 space-y-1">
                <li>打开相册数据目录，默认是 <code>~/.lumina-photo</code>。如果更改过存储位置，请使用实际目录。</li>
                <li>Mac 在访达按 ⇧⌘G 可前往该目录，按 ⇧⌘. 显示隐藏文件。在其他系统请打开文件管理器的“显示隐藏文件”。</li>
                <li>用文本编辑器打开 <code>.owner-access</code>，仅将文件内容粘贴到下方凭据框。请勿转发或分享截图。</li>
              </ol>
            </details>
          </div>
        )}

        {!namedLogin && (authStatus?.hasUsers || memberMode) && (
          <SegmentedControl
            fullWidth size="sm"
            value={memberMode ? 'member' : 'admin'}
            onChange={(m) => { setMemberMode(m === 'member'); setPasscode(''); setError(null); }}
            options={[
              { id: 'admin', label: '管理员口令' },
              { id: 'member', label: '家庭成员账号' },
            ]}
          />
        )}

        {adminPasscodeMissingOnLan ? (
          <Notice tone="warn">
            尚未设置远程管理员密码。{authStatus?.hasUsers && '可切换至「家庭成员账号」登录。'}请在相册主机本机浏览器（127.0.0.1）进入「安全与成员」设置管理员密码。
          </Notice>
        ) : (
          <div className="space-y-2.5">
            {showUsername ? (
              <>
                <label className="block text-xs font-medium" htmlFor="album-username">{namedLogin ? '账号' : '成员用户名'}</label>
                <input id="album-username" type="text" name="username" autoComplete="username" autoCapitalize="none"
                  spellCheck={false} autoFocus value={username} onChange={e => setUsername(e.target.value)}
                  placeholder={namedLogin ? '输入登录账号' : '成员用户名（如 mom）'} className={`${INPUT_CLS} text-sm py-2.5 px-3.5`} />
              </>
            ) : (
              <input type="hidden" name="username" autoComplete="username" value="admin" />
            )}
            <label className="block text-xs font-medium" htmlFor="album-passcode">{namedLogin ? '密码' : memberMode ? '成员访问口令' : localOwner ? '本机管理员凭据' : '管理员密码'}</label>
            <input id="album-passcode"
              name="password" autoComplete={localOwner ? 'off' : 'current-password'}
              type="password" autoFocus={!showUsername} value={passcode} onChange={(e) => setPasscode(e.target.value)}
              placeholder={namedLogin ? '输入密码' : memberMode ? '输入成员访问口令...' : localOwner ? '粘贴本机管理员凭据' : '输入管理员密码'}
              className={`${INPUT_CLS} text-sm py-2.5 px-3.5`}
            />
          </div>
        )}

        <Notice tone="error">{error}</Notice>

        <button
          type="submit"
          disabled={submitting || adminPasscodeMissingOnLan || !passcode.trim() || (showUsername && !username.trim())}
          className="w-full py-2.5 rounded-xl text-sm font-medium bg-[var(--lumina-accent)] text-white hover:bg-[var(--lumina-accent-hover)] shadow-sm transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5 active:scale-[0.98]"
        >
          <Lock className="w-4 h-4" />{submitting ? '验证中...' : '解锁进入相册'}
        </button>
      </form>
    </div>
  );
};
