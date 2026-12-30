import React, { useCallback, useEffect, useState } from 'react';
import { Monitor, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import type { ActiveSessionInfo, AuditLogEntry } from '../lib/types';
import { BTN_SECONDARY, EmptyState, Notice } from './shared/ui';

function formatTime(msOrIso: number | string): string {
  const d = new Date(msOrIso);
  if (Number.isNaN(d.getTime())) return String(msOrIso);
  return d.toLocaleString();
}

export const ActiveSessionsPanel: React.FC = () => {
  const [sessions, setSessions] = useState<ActiveSessionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getActiveSessions();
      setSessions(res.sessions);
    } catch (err) {
      setError((err as Error).message || '加载活跃会话失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const revokeOne = async (tokenHash: string) => {
    setBusyKey(tokenHash);
    setError(null);
    setNotice(null);
    try {
      await api.revokeActiveSession(tokenHash);
      setNotice('已注销所选设备会话');
      await load();
    } catch (err) {
      setError((err as Error).message || '注销会话失败');
    } finally {
      setBusyKey(null);
    }
  };

  const revokeOthers = async () => {
    setBusyKey('others');
    setError(null);
    setNotice(null);
    try {
      const res = await api.revokeOtherSessions();
      setNotice(`已注销其他 ${res.revokedCount} 台设备的登录会话`);
      await load();
    } catch (err) {
      setError((err as Error).message || '批量注销失败');
    } finally {
      setBusyKey(null);
    }
  };

  const otherCount = sessions.filter((s) => !s.isCurrent).length;

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-zinc-500 dark:text-zinc-400">
          查看当前账号在各浏览器或客户端的有效登录会话，可随时远程注销异常设备。
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void load()} disabled={loading} className={`${BTN_SECONDARY} px-2.5 py-1.5 flex items-center gap-1`}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />刷新
          </button>
          {otherCount > 0 && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void revokeOthers()}
              className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-medium disabled:opacity-50"
            >
              注销其他设备 ({otherCount})
            </button>
          )}
        </div>
      </div>

      <Notice tone="error">{error}</Notice>
      <Notice tone="success">{notice}</Notice>

      {loading && sessions.length === 0 ? (
        <div className="py-6 text-center text-zinc-400">加载会话列表...</div>
      ) : sessions.length === 0 ? (
        <EmptyState compact title="暂无其他活跃会话" />
      ) : (
        <div className="space-y-2">
          {sessions.map((s) => (
            <div
              key={s.tokenHash}
              className="flex items-start justify-between gap-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <Monitor className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  <span className="font-medium text-zinc-800 dark:text-zinc-100 truncate max-w-[24rem]">
                    {s.userAgent || '未知客户端'}
                  </span>
                  {s.isCurrent && (
                    <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                      当前设备
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-zinc-500 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>IP: {s.ip || '未知'}</span>
                  <span>登录: {formatTime(s.createdAt)}</span>
                  <span>到期: {formatTime(s.expiresAt)}</span>
                </div>
              </div>
              {!s.isCurrent && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void revokeOne(s.tokenHash)}
                  className="shrink-0 px-2.5 py-1 rounded-lg border border-rose-200 dark:border-rose-900/60 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50 flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />注销此设备
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const ACTION_LABELS: Readonly<Record<string, string>> = {
  'auth.setup': '初始化管理员',
  'auth.login': '账号登录',
  'auth.login_failed': '登录失败',
  'auth.logout': '退出登录',
  'auth.session_revoke': '注销单个会话',
  'auth.session_revoke_others': '注销其他会话',
  'user.create': '新建成员',
  'user.update': '修改成员',
  'user.delete': '删除成员',
  'backup.snapshot_create': '创建整库快照',
  'backup.snapshot_delete': '删除整库快照',
};

export const AuditLogsPanel: React.FC = () => {
  const [items, setItems] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getAuditLogs({ limit: 80 });
      setItems(res.items);
    } catch (err) {
      setError((err as Error).message || '加载安全审计日志失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="text-zinc-500 dark:text-zinc-400">
          记录登录成败、会话注销、成员变更与数据库快照等关键安全操作（保留最近 10,000 条）。
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className={`${BTN_SECONDARY} px-2.5 py-1.5 flex items-center gap-1 shrink-0`}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />刷新
        </button>
      </div>

      <Notice tone="error">{error}</Notice>

      {loading && items.length === 0 ? (
        <div className="py-6 text-center text-zinc-400">加载审计记录...</div>
      ) : items.length === 0 ? (
        <EmptyState compact title="暂无安全审计记录" />
      ) : (
        <div className="max-h-80 overflow-y-auto divide-y divide-zinc-200/70 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800">
          {items.map((item) => (
            <div key={item.id} className="px-3 py-2 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <ShieldAlert className={`w-3.5 h-3.5 shrink-0 ${item.action.includes('failed') || item.action.includes('delete') ? 'text-rose-500' : 'text-blue-500'}`} />
                  <span className="font-medium text-zinc-800 dark:text-zinc-100">
                    {ACTION_LABELS[item.action] ?? item.action}
                  </span>
                  <span className="text-zinc-500">· {item.actorUsername} ({item.actorRole})</span>
                  {item.target && <span className="font-mono text-[11px] text-zinc-500 truncate max-w-[14rem]">{item.target}</span>}
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5 flex gap-3">
                  <span>{formatTime(item.createdAt)}</span>
                  {item.ip && <span>IP: {item.ip}</span>}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
