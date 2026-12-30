import React, { useState } from 'react';
import { Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { api } from '../lib/api';
import type { AuthStatusResponse } from '../lib/types';
import { INPUT_CLS, Notice } from './shared/ui';

export function AdminSetup({ allowed, onUnlocked }: {
  allowed: boolean;
  onUnlocked: (status: AuthStatusResponse) => void;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [visible, setVisible] = useState(false);
  const { busy, error, setError, run } = useAsyncAction('设置失败，请重试');
  const input = `${INPUT_CLS} text-base sm:text-sm py-2.5`;
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !allowed) return;
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username.trim())) {
      return setError('账号需为 2 至 32 位英文字母、数字、点、下划线或短横线');
    }
    if (password.length < 8 || password.length > 256 || password !== password.trim()) {
      return setError('密码需为 8 至 256 个字符，首尾不能有空格');
    }
    if (password !== confirmation) return setError('两次输入的密码不一致，请重新确认');
    void run(async () => onUnlocked((await api.setupAdmin(username.trim(), password)).status));
  };

  return (
    <div className="h-dvh overflow-y-auto safe-card flex flex-col lumina-mesh-bg text-zinc-900 dark:text-zinc-100">
      <form onSubmit={submit} onChange={() => setError(null)}
        className="lumina-modal-in m-auto w-full max-w-md rounded-3xl bg-[var(--lumina-surface)]/92 backdrop-blur-xl border border-[var(--lumina-border)] shadow-2xl p-6 sm:p-7 space-y-5 text-sm">
        <header className="flex items-center gap-3.5">
          <img src="/icon.svg?v=3" alt="" className="w-12 h-12 rounded-2xl shadow-md shrink-0" />
          <div>
            <h1 className="text-lg font-semibold tracking-tight">创建管理员账号</h1>
            <p className="text-xs mt-0.5 text-zinc-500 dark:text-zinc-400">首次使用，请设置以后登录相册的账号和密码。</p>
          </div>
        </header>
        {!allowed ? (
          <Notice tone="warn">请在相册主机上使用 127.0.0.1 打开相册，或通过内网 HTTPS 地址完成首次设置。</Notice>
        ) : (
          <>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="setup-username" className="font-medium">管理员账号</label>
                <input id="setup-username" name="username" autoComplete="username" autoCapitalize="none"
                  spellCheck={false} required value={username} onChange={e => setUsername(e.target.value)}
                  placeholder="设置登录账号" aria-describedby="setup-username-hint" className={input} />
                <p id="setup-username-hint" className="text-xs text-zinc-500 dark:text-zinc-400">
                  2 至 32 个字符，可用英文字母、数字和 . _ -
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="setup-password" className="font-medium">新密码</label>
                <div className="relative">
                  <input id="setup-password" name="password" autoComplete="new-password" required
                    type={visible ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
                    placeholder="至少 8 个字符" className={`${input} pr-11`} />
                  <button type="button" className="absolute inset-y-0 right-0 px-3 text-zinc-500"
                    aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(v => !v)}>
                    {visible ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </div>
              <label className="block space-y-1.5 font-medium">
                <span>确认密码</span>
                <input name="confirmation" autoComplete="new-password" required type={visible ? 'text' : 'password'}
                  value={confirmation} onChange={e => setConfirmation(e.target.value)} placeholder="再次输入新密码" className={input} />
              </label>
            </div>
            <Notice tone="error">{error}</Notice>
            <button type="submit" disabled={busy}
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-[var(--lumina-accent)] text-white font-medium hover:bg-[var(--lumina-accent-hover)] shadow-sm transition-colors disabled:opacity-50">
              <ShieldCheck size={17} />{busy ? '正在设置…' : '创建并进入相册'}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
