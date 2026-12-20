import { useState } from 'react';
import { UserMinus, UserPlus, Users } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useAsyncAction } from '../../hooks/useAsync';
import { family, type FamilyAlbum, type MemberRole } from '../../lib/family';
import { ToolModal } from '../shared/CollectionTools';
import { ErrorBanner } from '../shared/ModalShell';

function RolePicker({ value, onChange, label, busy }: {
  value: MemberRole; onChange: (role: MemberRole) => void; label: string; busy: boolean;
}) {
  return (
    <select aria-label={label} value={value} disabled={busy} className="tool-field shrink-0 px-2"
      onChange={e => onChange(e.target.value as MemberRole)}>
      <option value="read">只读</option>
      <option value="add">可添加</option>
    </select>
  );
}

export function MemberModal({ album, reload }: { album: FamilyAlbum; reload: () => void }) {
  const { showToast } = useCatalog();
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<MemberRole>('read');
  const [remove, setRemove] = useState<string | null>(null);
  const { busy, error, run } = useAsyncAction();
  const duplicate = album.members.some(m => m.username === username.trim());
  const save = (name: string, action: MemberRole | 'remove', adding = false) => run(async () => {
    await family.member(album.id, name, action);
    if (adding) { setUsername(''); setRole('read'); }
    setRemove(null);
    reload();
    showToast(adding ? '已添加成员' : action === 'remove' ? '已移除成员' : '成员权限已更新');
  });

  return (
    <ToolModal title="管理成员" icon={<Users className="size-5 text-blue-500" />} busy={busy}
      footer={error && <ErrorBanner message={error} />}>
      <div className="min-h-0 overflow-y-auto p-4 space-y-4 text-sm">
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); if (username.trim() && !duplicate) void save(username, role, true); }}>
          <h3 className="font-medium break-all">{album.name}</h3>
          <p className="tool-muted">输入已有账号的用户名。成员只能看到有权访问的照片。「可添加」还允许点赞、评论、投票和共同制作。</p>
          <div className="flex gap-2">
            <input aria-label="成员用户名" placeholder="成员用户名" autoComplete="off" autoCapitalize="none" autoCorrect="off"
              className="tool-field flex-1" value={username} onChange={e => setUsername(e.target.value)} disabled={busy} />
            <RolePicker label="新成员权限" value={role} onChange={setRole} busy={busy} />
          </div>
          <button className="tool-primary w-full" disabled={busy || !username.trim() || duplicate}>
            <UserPlus />{duplicate ? '已是成员' : '添加成员'}
          </button>
        </form>
        <div className="space-y-1">
          <h3 className="font-semibold">已加入 · {album.members.length}</h3>
          {!album.members.length && <p className="tool-muted">目前只有你可以查看这个相册。</p>}
          {album.members.map(member => (
            <div key={member.username} className="flex gap-1 items-center py-1 border-b last:border-0 border-zinc-100 dark:border-zinc-800">
              <span className="flex-1 min-w-0 break-all">{member.username}</span>
              {remove === member.username ? <>
                <button type="button" className="tool-btn" disabled={busy} onClick={() => setRemove(null)}>取消</button>
                <button type="button" className="tool-btn text-red-600 dark:text-red-400" disabled={busy}
                  onClick={() => void save(member.username, 'remove')}>确认移除</button>
              </> : <>
                <RolePicker label={member.username + ' 的权限'} value={member.role} busy={busy}
                  onChange={next => void save(member.username, next)} />
                <button type="button" aria-label={'移除 ' + member.username} className="tool-icon" disabled={busy}
                  onClick={() => setRemove(member.username)}><UserMinus /></button>
              </>}
            </div>
          ))}
        </div>
      </div>
    </ToolModal>
  );
}
