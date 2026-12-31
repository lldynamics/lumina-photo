import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatFullDateTime } from '../lib/format';
import type { ReceiverSetup } from '../lib/types';
import { BTN_SECONDARY, Notice } from './shared/ui';

const messages = {
  unavailable: '请确认规则已启用，源目录和目标图库在线，服务账号能读写共享目录，并核对两端的 LUMINA_TRANSFER_INBOX_KEY 是否一致。',
  unseen: '未看到接收端状态。请在手机测试连接，核对两个服务是否挂载了同一收件箱。',
  unbound: '接收端未绑定目标。请配置配对页生成的 LUMINA_TRANSFER_TARGET_ID。',
  mismatch: '接收端绑定的是其他入库目标。请更新目标标识并重新配对。',
  stale: '上次状态已过期。请核对两端时钟，在手机测试连接后重查。',
  matched: '已读到接收端状态，共享目录和规则目标一致。',
};

export function ReceiverSetupCheck({ watcherId }: { watcherId: number }) {
  const request = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ReceiverSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!result?.observedAt || result.state === 'stale') return;
    const timer = setTimeout(() => setResult({ ...result, state: 'stale' }), Math.max(1, result.observedAt + 120_000 - Date.now()));
    return () => clearTimeout(timer);
  }, [result]);
  const check = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    setResult(null);
    setError(null);
    try {
      const status = await api.getReceiverSetup(watcherId, controller.signal);
      if (!controller.signal.aborted) setResult(status);
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message || '未读取到接收端状态');
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  };
  const ready = result?.state === 'matched' && result.primaryReady && result.backupMounted && !result.syntheticOnly;
  return (
    <section aria-label="收件箱连通检查" className="space-y-2 rounded-xl border border-zinc-200 dark:border-zinc-700 p-3">
      <h3 className="font-semibold">核对接收端和入库目标</h3>
      <p>在手机上测试连接后，两分钟内检查共享收件箱。此步骤只读取配置状态，不会上传照片。</p>
      <button type="button" disabled={checking} className={BTN_SECONDARY + ' min-h-9'} onClick={() => void check()}>
        {checking ? '检查中…' : '检查共享目录与目标'}
      </button>
      <Notice tone="error">{error}</Notice>
      {result && <Notice role="status" tone={ready ? 'success' : 'warn'}>
        <p>{messages[result.state]}</p>
        {result.observedAt !== null && <p>状态时间 {formatFullDateTime(new Date(result.observedAt).toISOString())}</p>}
        {result.state === 'matched' && <>
          <p>主存储{result.primaryReady ? '可读' : '不可用'} · 备份卷{result.backupMounted ? '已挂载' : '不可用'}</p>
          {result.syntheticOnly && <p>当前为合成测试，不能据此清理手机原件。</p>}
        </>}
      </Notice>}
      <p>独立副本由外部备份服务复制。挂载成功后，仍需核验回执并抽样读回原件。</p>
    </section>
  );
}
