import type { AlbumNode, FolderAlbumNode, LibraryFolderTree } from './types';

export function hasUnlockedFolders(trees: LibraryFolderTree[]): boolean {
  const unlocked = (node: FolderAlbumNode): boolean => !!node.isUnlocked || node.children.some(unlocked);
  return trees.some(tree => !!tree.isUnlocked || tree.children.some(unlocked));
}

/** An unlocked descendant has no blocking lock, but can still inherit an ancestor's rule. */
export function unlockedRulePath(library: LibraryFolderTree | undefined, path: string): string {
  if (!library) return path;
  let rule = library.isLocked && library.isUnlocked ? '' : path;
  let children = library.children;
  while (children.length) {
    const node = children.find(item => path === item.folderPath || path.startsWith(item.folderPath + '/'));
    if (!node) break;
    if (node.isLocked && node.isUnlocked) rule = node.folderPath;
    children = node.children;
  }
  return rule;
}

export function formatFolderKey(libraryId: number, folderPath: string): string {
  return `${libraryId}::${folderPath}`;
}

export function parseFolderKey(
  key: string,
): { libraryId: number; folderPath: string } | null {
  const sep = key.indexOf('::');
  if (sep <= 0) return null;
  const libraryId = Number(key.slice(0, sep));
  if (!Number.isFinite(libraryId) || libraryId <= 0) return null;
  return { libraryId, folderPath: key.slice(sep + 2) };
}

export interface FlatFolderOption {
  libraryId: number;
  libraryName: string;
  folderPath: string;
  label: string;
  depth: number;
  totalCount: number;
  isLockedSealed?: boolean;
  isEffectiveLocked?: boolean;
}

export interface FlatAlbumOption {
  id: number;
  label: string;
  count: number;
}

export function flattenAlbumOptions(
  nodes: AlbumNode[],
  depth = 0,
): FlatAlbumOption[] {
  const out: FlatAlbumOption[] = [];
  for (const n of nodes) {
    out.push({
      id: n.id,
      label: `${'  '.repeat(depth)}${n.name}`,
      count: n.itemCount,
    });
    if (n.children.length > 0) {
      out.push(...flattenAlbumOptions(n.children, depth + 1));
    }
  }
  return out;
}

export function findAlbumById(nodes: AlbumNode[], id: number): AlbumNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findAlbumById(n.children, id);
    if (hit) return hit;
  }
  return null;
}

export function flattenFolderTrees(
  trees: LibraryFolderTree[],
): FlatFolderOption[] {
  const out: FlatFolderOption[] = [];

  const walk = (
    libId: number,
    libName: string,
    nodes: FolderAlbumNode[],
    depth: number,
  ) => {
    for (const n of nodes) {
      const sealed = Boolean(n.effectiveLocked && !n.isUnlocked);
      out.push({
        libraryId: libId,
        libraryName: libName,
        folderPath: n.folderPath,
        label: `${'  '.repeat(depth)}└ ${n.name}`,
        depth,
        totalCount: n.totalCount,
        isLockedSealed: sealed,
        isEffectiveLocked: Boolean(n.effectiveLocked),
      });
      if (n.children.length > 0 && !sealed) {
        walk(libId, libName, n.children, depth + 1);
      }
    }
  };

  for (const t of trees) {
    const rootSealed = Boolean(t.isLocked && !t.isUnlocked);
    out.push({
      libraryId: t.libraryId,
      libraryName: t.libraryName,
      folderPath: '',
      label: `${t.libraryName}（根目录）`,
      depth: 0,
      totalCount: t.totalCount,
      isLockedSealed: rootSealed,
      isEffectiveLocked: Boolean(t.isLocked),
    });
    if (!rootSealed) {
      walk(t.libraryId, t.libraryName, t.children, 1);
    }
  }

  return out;
}

export function findFolderNode(
  trees: LibraryFolderTree[],
  libraryId: number,
  folderPath: string,
): { libraryName: string; node: FolderAlbumNode | null } | null {
  const lib = trees.find((t) => t.libraryId === libraryId);
  if (!lib) return null;
  if (!folderPath) return { libraryName: lib.libraryName, node: null };

  const search = (nodes: FolderAlbumNode[]): FolderAlbumNode | null => {
    for (const n of nodes) {
      if (n.folderPath === folderPath) return n;
      const hit = search(n.children);
      if (hit) return hit;
    }
    return null;
  };

  return { libraryName: lib.libraryName, node: search(lib.children) };
}
