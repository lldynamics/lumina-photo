// A conservative Unicode fold for privacy comparisons on case-insensitive
// filesystems. Overmatching is preferable to exposing a protected directory.
export function privacyCaseFold(value: string): string {
  // Compatibility folding must never turn a character inside a filename
  // into a path separator (notably the fullwidth slash).
  return value.split('/').map(segment =>
    segment.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFC').replaceAll('/', '／'),
  ).join('/');
}

export function privacyExactPath(value: string): string {
  return process.platform === 'darwin' ? value.normalize('NFC') : value;
}

// Mutations must keep compatibility characters and multi-character case
// expansions (e.g. ß and ss) distinct. Only normalize canonical spellings
// where the filesystem also treats them as aliases.
export function filesystemCaseFold(value: string): string {
  return privacyExactPath(value).toLowerCase();
}

/** Prefix equality is checked by the caller, potentially using normalized
 * spellings. Segment boundaries are stable even when Unicode lengths differ. */
export function replaceFolderPrefix(value: string, target: string, source: string): string {
  const suffix = value.split('/').slice(source.split('/').length).join('/');
  return suffix ? (target ? target + '/' + suffix : suffix) : target;
}
