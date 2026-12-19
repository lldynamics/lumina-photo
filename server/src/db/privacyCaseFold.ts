// A conservative Unicode fold for privacy comparisons on case-insensitive
// filesystems. Overmatching is preferable to exposing a protected directory.
export function privacyCaseFold(value: string): string {
  return value.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFC');
}

export function privacyExactPath(value: string): string {
  return process.platform === 'darwin' ? value.normalize('NFC') : value;
}

/** Prefix equality is checked by the caller, potentially using normalized
 * spellings. Segment boundaries are stable even when Unicode lengths differ. */
export function replaceFolderPrefix(value: string, target: string, source: string): string {
  const suffix = value.split('/').slice(source.split('/').length).join('/');
  return suffix ? (target ? target + '/' + suffix : suffix) : target;
}
