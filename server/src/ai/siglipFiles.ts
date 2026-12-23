import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const MODEL_ID = 'onnx-community/siglip2-base-patch16-224-ONNX';
export const REVISION = 'dedd1e35000301332db9d8d769b3c0f9d5af72ad';
// Pinned upstream Git blobs and Git LFS SHA-256 objects.
const manifest: Record<string, { size: number; sha256: string }> = {
  "config.json": {
    "size": 435,
    "sha256": "e43a9f7692d3819886a82cb2097048258d444f123c67d37ec825f9345b019cf2"
  },
  "onnx/text_model_uint8.onnx": {
    "size": 283438275,
    "sha256": "07c4ce795c05b533774a0ca2dc9b73771ecb835e85ffbc025066e3a851d9b242"
  },
  "onnx/vision_model_uint8.onnx": {
    "size": 94553333,
    "sha256": "5f2b401c1a4fc095702a5d45348e17ad46c4f87064085365b43c6e8eaa5c0070"
  },
  "preprocessor_config.json": {
    "size": 394,
    "sha256": "9b36b57ebaf20f09bf4c22100ccc21877ea6bfe5aead0c00c59f8af8ccefacfc"
  },
  "tokenizer.json": {
    "size": 34363039,
    "sha256": "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322"
  },
  "tokenizer_config.json": {
    "size": 47240,
    "sha256": "7c3a247599e741bceba1a3fe0285aea88d1044dc1fad2caa1e48cdd9fd25f630"
  }
};

type Channel = 'vision' | 'text';
function files(channel: Channel) {
  return ['config.json', ...(channel === 'vision' ? ['preprocessor_config.json'] : ['tokenizer.json', 'tokenizer_config.json']),
    'onnx/' + channel + '_model_uint8.onnx'];
}

export function cacheStamp(root: string, channel: Channel): string {
  return files(channel).map(name => {
    const stat = fs.lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() && stat.size === BigInt(manifest[name].size)
      ? [stat.ino, stat.ctimeNs, stat.size].join(':') : '-';
  }).join('/');
}

export function isVerified(root: string, channel: Channel, stamp: string) {
  if (stamp.includes('-')) return false;
  try {
    return fs.readFileSync(path.join(root, '.' + channel + '.verified'), 'utf8') === REVISION + ':' + stamp;
  } catch { return false; }
}

export async function prepareModel(root: string, channel: Channel, mirror: boolean, localOnly: boolean,
  signal: AbortSignal, progress: (pct: number, name: string, received?: number) => void) {
  const names = files(channel);
  const total = names.reduce((sum,name) => sum + manifest[name].size, 0);
  let processed = 0;
  for (const name of names) {
    signal.throwIfAborted();
    const file = path.join(root, name);
    const { size, sha256 } = manifest[name];
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (stat?.isFile() && stat.size === size) {
      const hash = createHash('sha256');
      for await (const data of fs.createReadStream(file, {signal})) hash.update(data);
      if (hash.digest('hex') === sha256) {
        processed += size;
        progress(Math.round(100 * processed / total), name);
        continue;
      }
    }
    if (localOnly) throw new Error('本地模型缺失或校验失败，请管理员重新加载');
    const host = mirror ? 'https://hf-mirror.com' : 'https://huggingface.co';
    const res = await fetch([host, MODEL_ID, 'resolve', REVISION, name].join('/'), {signal});
    if (!res.ok || !res.body) throw new Error('模型下载失败 HTTP ' + res.status);
    await mkdir(path.dirname(file), {recursive:true});
    const tmp = file + '.tmp.' + randomUUID();
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      async function* checked() {
        for await (const chunk of res.body!) {
          bytes += chunk.length;
          if (bytes > size) throw new Error('模型文件过大');
          hash.update(chunk);
          progress(Math.round(100 * (processed + bytes) / total), name, chunk.length);
          yield chunk;
        }
      }
      await pipeline(checked(), fs.createWriteStream(tmp, {flags:'wx',mode:0o600}), {signal});
      if (bytes !== size || hash.digest('hex') !== sha256) throw new Error('模型文件 SHA-256 校验失败');
      signal.throwIfAborted();
      await rename(tmp, file);
      processed += bytes;
    } finally { await rm(tmp, {force:true}); }
  }
  // A marker speeds up UI inspection only. Every new session rehashes its files.
  const stamp = cacheStamp(root, channel);
  if (stamp.includes('-')) throw new Error('模型文件已变化');
  await writeFile(path.join(root, '.' + channel + '.verified'), REVISION + ':' + stamp);
}
