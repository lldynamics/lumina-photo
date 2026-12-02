import { pathToFileURL } from 'node:url';

export function isSupportedNodeVersion(version) {
  const [major, minor] = version.split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 16);
}

export async function requireSupportedRuntime() {
  const requirement = 'Lumina Photo 需要启用 SQLite FTS5 的 Node.js 22.16+（22.x）或 24+。';
  if (!isSupportedNodeVersion(process.versions.node)) {
    throw new Error(`${requirement} 当前版本为 ${process.version}。`);
  }

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const probe = new DatabaseSync(':memory:');
    try {
      probe.exec('CREATE VIRTUAL TABLE runtime_fts_check USING fts5(content)');
    } finally {
      probe.close();
    }
    return DatabaseSync;
  } catch (error) {
    throw new Error(requirement, { cause: error });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await requireSupportedRuntime();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
