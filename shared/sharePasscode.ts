// Creation only. Old links must continue to unlock with their original passcode.
export const MIN_SHARE_PASSCODE = 8;

export function newSharePasscodeError(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value.length > 256) return '分享口令太长';
  if (Array.from(value).length < MIN_SHARE_PASSCODE)
    return `分享口令至少需要 ${MIN_SHARE_PASSCODE} 个字符`;
  return null;
}
