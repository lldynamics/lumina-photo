// A conservative Unicode fold for privacy comparisons on case-insensitive
// filesystems. Overmatching is preferable to exposing a protected directory.
export function privacyCaseFold(value: string): string {
  return value.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFC');
}
