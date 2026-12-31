import { useConfirm } from './shared/Confirmation';
import React, { useCallback, useEffect, useState } from 'react';
import {
  DownloadCloud, Lock, LogOut, Monitor, Pencil, Plus, ShieldAlert, ShieldCheck, Trash2, UserCheck, Users,
} from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { getUserPermissions } from '../lib/permissions';
import { api } from '../lib/api';
import type { AuthStatusResponse, FamilyUser, Library, UserRole } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { ActiveSessionsPanel, AuditLogsPanel } from './SecurityGovernanceSection';
import {
  BTN_PRIMARY, BTN_SECONDARY, EmptyState, Field, INPUT_CLS, Notice, UnderlineTabs,
} from './shared/ui';

export { AdminLoginGate } from './AdminLoginGate';

const ROLE_LABELS: Record<UserRole, string> = {
  admin: '管理员',
  member: '家庭成员 (可整理/上传)',
  viewer: '只读访客 (仅查看/导出)',
};

const LibraryRestrictionPicker: React.FC<{
  libraries: Library[];
  restrict: boolean;
  onToggleRestrict: (next: boolean) => void;
  selectedIds: number[];
  onChangeSelected: (next: number[]) => void;
  label: string;
}> = ({ libraries, restrict, onToggleRestrict, selectedIds, onChangeSelected, label }) =>
  libraries.length === 0 && !restrict ? null : (
    <div className="space-y-1.5">
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={restrict} onChange={(e) => onToggleRestrict(e.target.checked)} />
        <span>{label}</span>
      </label>
      {restrict && (
        <div className="flex flex-wrap gap-2 pl-5">
          {libraries.map((lib) => {
            const checked = selectedIds.includes(lib.id);
            return (
              <label key={lib.id} className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 cursor-pointer">
                <input
                  type="checkbox" checked={checked}
                  onChange={() => onChangeSelected(checked ? selectedIds.filter((id) => id !== lib.id) : [...selectedIds, lib.id])}
                />
                <span>{lib.name}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );

export const AdminSecurityModal: React.FC<{
  open: boolean;
  authStatus: AuthStatusResponse | null;
  libraries?: Library[];
  onLogout?: () => void;
  onOpenAiSettings?: () => void;
  onClose: () => void;
  onUpdated: (status: AuthStatusResponse) => void;
  embedded?: boolean;
}> = ({ open, authStatus, libraries = [], onLogout, onOpenAiSettings, onClose, onUpdated, embedded = false }) => {
  const ask = useConfirm(open);
  const availableLibraries = new Set(libraries.map(library => library.id));
  const validLibraryIds = (ids: number[]) => ids.filter(id => availableLibraries.has(id));
  const [tab, setTab] = useState<'passcode' | 'users' | 'sessions' | 'audit'>('passcode');
  const [currentPasscode, setCurrentPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [requireOnLoopback, setRequireOnLoopback] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const act = useAsyncAction('操作失败');
  const { clearError } = act;

  const [users, setUsers] = useState<FamilyUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newUserPasscode, setNewUserPasscode] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('viewer');
  const [restrictLibs, setRestrictLibs] = useState(false);
  const [selectedLibIds, setSelectedLibIds] = useState<number[]>([]);

  const [editingUserId, setEditingUserId] = useState<number | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('viewer');
  const [editPasscode, setEditPasscode] = useState('');
  const [editRestrictLibs, setEditRestrictLibs] = useState(false);
  const [editSelectedLibIds, setEditSelectedLibIds] = useState<number[]>([]);
  const editAct = useAsyncAction('保存成员配置失败');
  const { clearError: clearEditError } = editAct;

  const isAdmin = getUserPermissions(authStatus).isGlobalAdmin;
  const needCurrentPasscode = Boolean(authStatus?.hasPasscode);

  const [usersError, setUsersError] = useState(false);
  const userRequest = React.useRef<AbortController | null>(null);
  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    userRequest.current?.abort();
    const ctrl = userRequest.current = new AbortController();
    setLoadingUsers(true);
    setUsersError(false);
    try {
      const result = await api.getUsers(ctrl.signal);
      if (!ctrl.signal.aborted) setUsers(result.users);
    } catch { if (!ctrl.signal.aborted) setUsersError(true); }
    finally { if (!ctrl.signal.aborted) setLoadingUsers(false); }
  }, [isAdmin]);

  useEffect(() => {
    setUsers([]); setUsersError(false); setEditingUserId(null);
    setCurrentPasscode(''); setNewPasscode(''); setNewUserPasscode(''); setEditPasscode('');
    setNewUsername(''); setNewDisplayName(''); setEditDisplayName('');
    setNewRole('viewer'); setEditRole('viewer');
    setRestrictLibs(false); setSelectedLibIds([]); setEditRestrictLibs(false); setEditSelectedLibIds([]);
    clearError(); clearEditError(); setSuccess(null);
    if (open && isAdmin) void loadUsers();
    return () => userRequest.current?.abort();
  }, [open, authStatus?.currentUser?.id, authStatus?.currentUser?.username, isAdmin, loadUsers, clearError, clearEditError]);

  useEffect(() => {
    if (open) setRequireOnLoopback(authStatus?.requireOnLoopback ?? false);
  }, [open, authStatus?.currentUser?.id, authStatus?.requireOnLoopback]);

  if (!open) return null;

  const refreshAuth = async () => onUpdated(await api.getAuthStatus());

  const handleSavePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (needCurrentPasscode && !currentPasscode.trim()) {
      act.setError('修改安全设置前请先输入当前管理员口令');
      return;
    }
    setSuccess(null);
    const res = await act.run(() => api.updateAdminPasscode({
      requireOnLoopback,
      ...(newPasscode.trim() ? { newPasscode: newPasscode.trim() } : {}),
      ...(needCurrentPasscode ? { currentPasscode: currentPasscode.trim() } : {}),
    }));
    if (res) {
      onUpdated(res.status); setCurrentPasscode(''); setNewPasscode(''); setSuccess('安全设置已保存生效');
    }
  };

  const handleClearPasscode = async () => {
    if (needCurrentPasscode && !currentPasscode.trim()) {
      act.setError('关闭管理员口令保护前请先输入当前管理员口令');
      return;
    }
    const msg = users.length > 0 || authStatus?.hasUsers
      ? '确认清除独立管理员口令吗？局域网设备将只能使用家庭成员账号登录。'
      : '确认清除管理员口令吗？重新设置口令或添加家庭成员前，只有本机可以访问主相册。';
    if (!await ask(msg)) return;
    setSuccess(null);
    const res = await act.run(() => api.updateAdminPasscode({
      newPasscode: null, requireOnLoopback: false,
      ...(needCurrentPasscode ? { currentPasscode: currentPasscode.trim() } : {}),
    }));
    if (res) { onUpdated(res.status); setCurrentPasscode(''); setSuccess('已关闭管理口令保护'); }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const allowed = validLibraryIds(selectedLibIds);
    if (restrictLibs && allowed.length === 0) {
      act.setError('请至少勾选一个允许该成员访问的图库目录');
      return;
    }
    setSuccess(null);
    const created = await act.run(async () => {
      await api.createUser({
        username: newUsername.trim(),
        displayName: newDisplayName.trim() || newUsername.trim(),
        role: newRole,
        passcode: newUserPasscode.trim(),
        allowedLibraryIds: restrictLibs ? allowed : null,
      });
      await loadUsers();
      await refreshAuth();
      return true;
    });
    if (created) {
      setNewUsername(''); setNewDisplayName(''); setNewUserPasscode('');
      setRestrictLibs(false); setSelectedLibIds([]);
      setSuccess('已添加家庭成员账号');
    }
  };

  return (
    <ModalShell
      open={open} embedded={embedded} onClose={onClose}
      disableClose={act.busy || editAct.busy} onEscape={onClose}
      ariaLabel="安全与成员" title="访问安全与家庭成员权限"
      subtitle="支持独立管理口令与家庭多成员（管理员 / 可整理成员 / 只读访客）角色隔离"
      icon={<ShieldCheck className="w-5 h-5 text-emerald-500" />}
      maxWidthClass="max-w-xl"
    >
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200 dark:border-zinc-800 pr-4 shrink-0">
        <UnderlineTabs
          className="border-b-0 flex-1"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'passcode', label: '管理员口令', icon: <Lock className="w-3.5 h-3.5" /> },
            { id: 'users', label: `家庭成员与权限 (${users.length})`, icon: <Users className="w-3.5 h-3.5" />, hidden: !isAdmin },
            { id: 'sessions', label: '活跃会话', icon: <Monitor className="w-3.5 h-3.5" /> },
            { id: 'audit', label: '审计日志', icon: <ShieldAlert className="w-3.5 h-3.5" />, hidden: !isAdmin },
          ]}
        />
        <div className="flex items-center gap-1.5 shrink-0">
          {!embedded && isAdmin && onOpenAiSettings && (
            <button type="button" onClick={onOpenAiSettings} title="前往本地离线 AI 设置，一键下载或管理 SigLIP2 模型" className="px-2.5 py-1 rounded-lg text-[11px] font-medium text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/30 flex items-center gap-1">
              <DownloadCloud className="w-3 h-3" />AI 模型下载
            </button>
          )}
          {onLogout && authStatus?.currentUser && (
            <button type="button" onClick={onLogout} className="px-2.5 py-1 rounded-lg text-[11px] text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 flex items-center gap-1">
              <LogOut className="w-3 h-3" />退出 ({authStatus.currentUser.displayName})
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        {tab === 'passcode' && (
          <>
            <Notice tone={authStatus?.hasPasscode ? 'success' : 'warn'}>
              {authStatus?.hasPasscode
                ? authStatus.envManaged
                  ? '管理员口令由服务端统一管理，请在服务端修改。'
                  : '当前已启用管理员口令保护：公开分享链接 /s/... 独立受控，局域网设备访问主相册需先验证口令。'
                : '尚未设置管理员口令。局域网设备访问主相册需要管理员口令或家庭成员账号。'}
            </Notice>

            {isAdmin && authStatus?.envManaged && (
              <details className="space-y-2 break-words">
                <summary className="cursor-pointer font-medium">高级配置 · 管理员口令</summary>
                <p>口令由 <code>LUMINA_ADMIN_PASSCODE</code> 设置，更新后请重启相册服务。</p>
              </details>
            )}

            {isAdmin && !authStatus?.envManaged && (
              <form onSubmit={handleSavePasscode} className="space-y-3.5">
                {needCurrentPasscode && (
                  <Field label="验证当前管理员口令">
                    <input type="password" value={currentPasscode} onChange={(e) => setCurrentPasscode(e.target.value)} placeholder="输入当前管理员口令..." className={INPUT_CLS} />
                  </Field>
                )}
                <Field label={authStatus?.hasPasscode ? '修改管理员口令（留空保持原口令不变）' : '设置管理员口令（至少 8 位）'}>
                  <input type="password" minLength={8} aria-label="新管理员口令" value={newPasscode} onChange={(e) => setNewPasscode(e.target.value)} placeholder={authStatus?.hasPasscode ? '输入新口令以更新...' : '输入至少 8 位的访问口令'} className={INPUT_CLS} />
                </Field>
                <label className="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" checked={requireOnLoopback} onChange={(e) => setRequireOnLoopback(e.target.checked)} className="mt-0.5" />
                  <span className="text-zinc-600 dark:text-zinc-300 leading-relaxed">本机管理工具也必须登录（关闭时可使用本机管理员凭据）</span>
                </label>

                <Notice tone="error">{act.error}</Notice>
                <Notice tone="success">{success}</Notice>

                <div className="flex items-center justify-between gap-2 pt-2">
                  {authStatus?.hasPasscode ? (
                    <button type="button" disabled={act.busy} onClick={() => void handleClearPasscode()} className="px-3 py-2 rounded-xl text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40">关闭口令保护</button>
                  ) : <span />}
                  <div className="flex items-center gap-2">
                    <button type="button" disabled={act.busy || editAct.busy} onClick={onClose} className={BTN_SECONDARY}>关闭</button>
                    <button type="submit" disabled={act.busy || (!authStatus?.hasPasscode && !newPasscode.trim())} className={BTN_PRIMARY}>
                      {act.busy ? '保存中...' : '保存安全设置'}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </>
        )}
        {tab === 'users' && isAdmin && (
          <div className="space-y-4">
            {!authStatus?.hasPasscode && (
              <Notice tone="warn">
                提示：启用家庭成员账号后，局域网设备将强制进入登录页。建议同时在「管理员口令」页签设置管理员口令，以便你在手机/平板等局域网设备上也能用管理员身份登录。
              </Notice>
            )}

            <form onSubmit={handleCreateUser} className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3.5 space-y-3 bg-zinc-50/70 dark:bg-zinc-800/30">
              <div className="font-semibold flex items-center gap-1.5"><Plus className="w-3.5 h-3.5 text-blue-500" />新建家庭成员账号</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input value={newUsername} onChange={(e) => setNewUsername(e.target.value)} placeholder="用户名（英文/数字，如 mom）" required className="px-2.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none" />
                <input value={newDisplayName} onChange={(e) => setNewDisplayName(e.target.value)} placeholder="称呼/昵称（如 妈妈）" className="px-2.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none" />
                <input type="password" minLength={8} aria-label="成员登录口令" value={newUserPasscode} onChange={(e) => setNewUserPasscode(e.target.value)} placeholder="成员登录口令（至少 8 位）" required className="px-2.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none" />
                <select value={newRole} onChange={(e) => setNewRole(e.target.value as UserRole)} className="px-2.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none">
                  <option value="viewer">只读访客（仅浏览/导出，禁止修改删图）</option>
                  <option value="member">家庭成员（可上传/收藏/建相册，禁止彻底清空）</option>
                  <option value="admin">联合管理员</option>
                </select>
              </div>

              <LibraryRestrictionPicker libraries={libraries} restrict={restrictLibs} onToggleRestrict={setRestrictLibs} selectedIds={selectedLibIds} onChangeSelected={setSelectedLibIds} label="限制该成员仅可查看指定的照片目录（图库）" />
              <Notice tone="error">{act.error || editAct.error}</Notice>
              <Notice tone="success">{success}</Notice>

              <div className="flex justify-end">
                <button type="submit" disabled={act.busy || !newUsername.trim() || !newUserPasscode.trim()} className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium disabled:opacity-50">
                  添加成员
                </button>
              </div>
            </form>

            <div className="space-y-2">
              <div className="font-medium text-zinc-500">已配置成员{!usersError && !loadingUsers && <> ({users.length})</>}</div>
              {loadingUsers ? (
                <div className="py-6 text-center text-zinc-400">加载中...</div>
              ) : usersError ? (
                <p role="alert">读取成员失败。<button type="button" className="underline" onClick={() => void loadUsers()}>重试</button></p>
              ) : users.length === 0 ? (
                <EmptyState compact title="暂无独立家庭成员账号，可在上方添加" className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800" />
              ) : (
                <div className="divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800">
                  {users.map((u) => {
                    const isEditing = editingUserId === u.id;
                    return (
                      <div key={u.id} className="px-3.5 py-2.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <UserCheck className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                              <span className="font-medium truncate">{u.displayName}</span>
                              <span className="text-zinc-400 font-mono">@{u.username}</span>
                              <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-[10px]">{ROLE_LABELS[u.role]}</span>
                            </div>
                            <div className="text-[11px] text-zinc-400 mt-0.5 pl-5">
                              {u.allowedLibraryIds ? `仅限 ${u.allowedLibraryIds.length} 个图库目录` : '可访问全部图库'} · {u.isActive ? '已启用' : '已停用'}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button" aria-label={`编辑成员「${u.username}」的权限或重置口令`} title="编辑成员权限或重置口令"
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30"
                              onClick={() => {
                                if (isEditing) { setEditingUserId(null); setEditPasscode(""); return; }
                                setEditingUserId(u.id); setEditDisplayName(u.displayName); setEditRole(u.role);
                                setEditPasscode(''); setEditRestrictLibs(u.allowedLibraryIds !== null);
                                setEditSelectedLibIds(validLibraryIds(u.allowedLibraryIds ?? []));
                                clearError(); clearEditError(); setSuccess(null);
                              }}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void act.run(async () => { await api.updateUser(u.id, { isActive: !u.isActive }); await loadUsers(); }, '更新成员状态失败')}
                              className="px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-[11px]"
                            >
                              {u.isActive ? '停用' : '启用'}
                            </button>
                            <button
                              type="button" aria-label={`删除成员「${u.username}」`} title="删除成员"
                              className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              onClick={async () => {
                                const count = u.ownedAlbumIds?.length ?? 0;
                                const transfer = count ? `其创建的 ${count} 个家庭相册将转给当前管理员，保留照片关联和评论。\n` : '';
                                if (!await ask(`确认删除成员「${u.displayName}」？\n${transfer}其分享链接将撤销，个人同步记录将删除。需要保留账号数据时请选择停用。`)) return;
                                void act.run(async () => {
                                  await api.deleteUser(u.id, u.ownedAlbumIds);
                                  if (editingUserId === u.id) setEditingUserId(null);
                                  await loadUsers();
                                  await refreshAuth();
                                }, '删除成员失败');
                              }}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {isEditing && (
                          <form
                            onSubmit={async (e) => {
                              e.preventDefault();
                              const allowed = validLibraryIds(editSelectedLibIds);
                              if (editRestrictLibs && allowed.length === 0) {
                                editAct.setError('请至少勾选一个允许该成员访问的图库目录');
                                return;
                              }
                              setSuccess(null);
                              const ok = await editAct.run(async () => {
                                await api.updateUser(u.id, {
                                  displayName: editDisplayName.trim() || u.username,
                                  role: editRole,
                                  passcode: editPasscode.trim() || undefined,
                                  allowedLibraryIds: editRestrictLibs ? allowed : null,
                                });
                                await loadUsers();
                                await refreshAuth();
                                return true;
                              });
                              if (ok) { setEditingUserId(null); setSuccess(`已更新成员「${editDisplayName.trim() || u.username}」的配置`); }
                            }}
                            className="rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 p-3 space-y-2.5"
                          >
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <input value={editDisplayName} onChange={(e) => setEditDisplayName(e.target.value)} placeholder="称呼/昵称" required className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none" />
                              <select value={editRole} onChange={(e) => setEditRole(e.target.value as UserRole)} className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none">
                                <option value="viewer">只读访客</option>
                                <option value="member">家庭成员</option>
                                <option value="admin">联合管理员</option>
                              </select>
                              <input type="password" minLength={8} aria-label="新的成员口令" value={editPasscode} onChange={(e) => setEditPasscode(e.target.value)} placeholder="新口令（留空不改）" className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none" />
                            </div>
                            <LibraryRestrictionPicker libraries={libraries} restrict={editRestrictLibs} onToggleRestrict={setEditRestrictLibs} selectedIds={editSelectedLibIds} onChangeSelected={setEditSelectedLibIds} label="限制仅可查看指定图库目录" />
                            <div className="flex justify-end gap-2">
                              <button type="button" onClick={() => setEditingUserId(null)} className="px-3 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300">取消</button>
                              <button type="submit" disabled={editAct.busy} className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium disabled:opacity-50">
                                {editAct.busy ? '保存中...' : '保存修改'}
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'sessions' && <ActiveSessionsPanel />}
        {tab === 'audit' && isAdmin && <AuditLogsPanel />}
      </div>
    </ModalShell>
  );
};
