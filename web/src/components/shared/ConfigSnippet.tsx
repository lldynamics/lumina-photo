import React from 'react';
import { Check, Copy } from 'lucide-react';
import { useCopyText } from '../../hooks/useAsync';

interface ConfigSnippetProps {
  value: string;
  label: string;
  onNotify: (message: string) => void;
}

export const ConfigSnippet: React.FC<ConfigSnippetProps> = ({ value, label, onNotify }) => {
  const { copy, copiedKey } = useCopyText();
  const handleCopy = async () => {
    if (!await copy(value, label)) onNotify('复制失败，请手动选择并复制下方内容');
  };

  return (
    <div className="min-w-0 space-y-2">
      <button type="button" onClick={() => void handleCopy()}
        className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium flex items-center gap-1">
        {copiedKey === label ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
        <span aria-live="polite">{copiedKey === label && '已'}{label}</span>
      </button>
      <pre className="select-all p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap break-all">{value}</pre>
    </div>
  );
};
