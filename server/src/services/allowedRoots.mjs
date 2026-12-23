// @ts-check
import path from 'node:path';

/**
 * JSON arrays preserve commas and path delimiters inside a single directory.
 * Existing deployments can keep using the original delimited list.
 * @param {string | undefined} raw
 * @param {string} [base]
 * @returns {string[]}
 */
export function parseAllowedRoots(raw, base = process.cwd()) {
  if (!raw?.trim()) return [];
  const value = raw.trim();
  const roots = value.startsWith('[')
    ? JSON.parse(value)
    : value.split(new RegExp('[' + path.delimiter + ',]')).map(s => s.trim()).filter(Boolean);
  if (!Array.isArray(roots) || !roots.length ||
      !roots.every(item => typeof item === 'string' && item.trim() && !/[\r\n\0]/.test(item))) {
    throw new Error('LUMINA_ALLOWED_ROOTS 需要有效的目录列表');
  }
  return roots.map(item => path.resolve(base, item));
}
