import type { SoftwareUpdateStatus } from '../types.js';

type Installation = Omit<SoftwareUpdateStatus, 'release'>;
type Release = NonNullable<SoftwareUpdateStatus['release']>;
const repository = 'lldynamics/lumina-photo';
const endpoint = `https://api.github.com/repos/${repository}/releases/latest`;
const maxBytes = 512 * 1024;
const cacheMs = 60_000;

export class UpdateCheckError extends Error {}

function parseVersion(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(value);
  if (!match) return null;
  const parts = match[1].split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? { version: match[1], parts } : null;
}

function compare(local: Installation, latest: number[], publishedAt: string): Release['comparison'] {
  const current = parseVersion(local.version);
  if (!current) return 'unknown';
  for (let i = 0; i < latest.length; i++) {
    if (current.parts[i] > latest[i]) return 'ahead';
    if (current.parts[i] < latest[i]) {
      // Development builds may still carry the previous release's version number.
      if (local.installation !== 'macos' && local.committedAt && Date.parse(local.committedAt) > Date.parse(publishedAt)) {
        return 'laterCommit';
      }
      return 'available';
    }
  }
  return 'current';
}

function downloadFor(local: Installation, tag: string, version: string, assets: unknown): Release['download'] {
  const base = `https://github.com/${repository}`;
  if (local.installation === 'source') {
    return { name: `${tag}.zip`, url: `${base}/archive/refs/tags/${tag}.zip`, sha256: null };
  }
  if (!Array.isArray(assets)) return null;
  const files = assets.filter(file => file?.state === 'uploaded' && typeof file.name === 'string');
  const stem = `LuminaPhoto-v${version}-macos-arm64`;
  const asset = local.installation === 'container'
    ? files.find(file => /^Lumina-Release-[0-9a-f]{16}\.zip$/.test(file.name))
    : local.arch === 'arm64' && (
      files.find(file => file.name.startsWith(stem) && /^(?:-min\d+\.\d+)?\.dmg$/.test(file.name.slice(stem.length))) ??
      files.find(file => file.name === stem + '.zip')
    );
  if (!asset) return null;
  // Construct links only from the fixed repository and approved package names.
  return {
    name: asset.name,
    url: `${base}/releases/download/${tag}/${asset.name}`,
    sha256: typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(asset.digest) ? asset.digest.slice(7) : null,
  };
}

async function fetchRelease(local: Installation): Promise<Release> {
  const response = await fetch(endpoint, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LuminaPhoto' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) throw new UpdateCheckError('GitHub 暂时限制了访问，请稍后再试。');
    if (response.status === 404) throw new UpdateCheckError('未找到公开的稳定版，请查看发布页。');
    throw new UpdateCheckError('暂时无法获取 GitHub 发布信息，请稍后再试。');
  }

  const invalid = new UpdateCheckError('发布信息格式异常，无法确认最新稳定版。');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw invalid;
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalid; }
  const tag = data?.tag_name;
  const latest = parseVersion(tag);
  if (!latest || data.draft !== false || data.prerelease !== false ||
      typeof data.published_at !== 'string' || !Number.isFinite(Date.parse(data.published_at))) throw invalid;
  const comparison = compare(local, latest.parts, data.published_at);
  const notes = typeof data.body === 'string' ? data.body.trim() : '';
  return {
    version: latest.version,
    publishedAt: data.published_at,
    checkedAt: new Date().toISOString(),
    comparison,
    notes: notes.length > 6000 ? notes.slice(0, 6000) + '…\n请到发布页查看完整说明。' : notes,
    url: `https://github.com/${repository}/releases/tag/${tag}`,
    download: comparison === 'available' ? downloadFor(local, tag, latest.version, data.assets) : null,
  };
}

export function createUpdateChecker(local: Installation) {
  let cached: Release | null = null;
  let pending: Promise<Release> | null = null;
  function status(): SoftwareUpdateStatus {
    if (cached && Date.now() - Date.parse(cached.checkedAt) >= cacheMs) cached = null;
    return { ...local, release: cached };
  }
  return {
    status,
    async check(): Promise<SoftwareUpdateStatus> {
      const current = status();
      if (current.release) return current;
      pending ??= fetchRelease(local).finally(() => { pending = null; });
      cached = await pending;
      return { ...local, release: cached };
    },
  };
}
