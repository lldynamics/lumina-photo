// Hold back the rest of a silent, synthetic MP4 until AVFoundation has
// decoded the leading fragment. No real accounts, libraries or NAS access.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../server/package.json', import.meta.url));
const ffmpegBin = require('ffmpeg-static');
const movie = execFileSync(ffmpegBin, [
  '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15',
  '-t', '18', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30',
  '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
]);
const hlsSegments = {
  'seg-00000.ts': execFileSync(ffmpegBin, [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=15',
    '-t', '4', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-output_ts_offset', '0', '-f', 'mpegts', 'pipe:1',
  ]),
  'seg-00001.ts': execFileSync(ffmpegBin, [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=15',
    '-t', '4', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-output_ts_offset', '4', '-f', 'mpegts', 'pipe:1',
  ]),
};
const hlsPlaylist = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:4.000,',
  'seg-00000.ts?quality=1080',
  '#EXTINF:4.000,',
  'seg-00001.ts?quality=1080',
  '#EXT-X-ENDLIST',
  '',
].join('\n');
const mdat = movie.indexOf('mdat') - 4;
assert.ok(mdat > 0);
const boundary = mdat + movie.readUInt32BE(mdat);
assert.ok(boundary < movie.length / 2);
const streams = new Map();
let canceled = false;
const live = {};
const hlsHits = {};
const server = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
  if (pathname.startsWith('/release/')) {
    const key = Number(pathname.split('/').pop());
    assert.ok(streams.has(key));
    streams.get(key).end(movie.subarray(boundary));
    streams.delete(key);
    response.end('released');
    return;
  }
  const hlsMatch = pathname.match(/^\/api\/media\/(\d+)\/hls\/(index\.m3u8|seg-\d{5}\.ts)$/);
  if (hlsMatch) {
    const [, hlsId, leaf] = hlsMatch;
    assert.equal(hlsId, '20');
    assert.equal(request.headers['x-lumina-session-proof'], 'fixture');
    assert.equal(request.headers.cookie, 'synthetic=1');
    assert.equal(searchParams.get('quality'), '1080');
    hlsHits[leaf] = (hlsHits[leaf] ?? 0) + 1;
    if (leaf === 'index.m3u8') {
      response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      response.end(hlsPlaylist);
      return;
    }
    const seg = hlsSegments[leaf];
    if (!seg) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(seg.length) });
    response.end(seg);
    return;
  }
  const [, id, resource] = pathname.match(/^\/api\/media\/(\d+)\/(video|live-video)$/);
  assert.equal(request.headers['x-lumina-session-proof'], 'fixture');
  assert.equal(request.headers.cookie, id === '14' ? 'synthetic=1; private=1' : 'synthetic=1');
  if (resource === 'live-video') {
    assert.equal(searchParams.get('download'), '1');
    live[id] = (live[id] ?? 0) + 1;
    response.end('validated live pair');
    return;
  }
  assert.equal(searchParams.get('transcode'), '1');
  assert.equal(searchParams.get('quality'), id === '2' ? '1080' : '720');
  if (id === '4') return response.writeHead(401).end();
  if (id === '5') return response.writeHead(302, { Location: '/forbidden' }).end();
  if (id === '6') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('invalid');
  response.writeHead(200, { 'Content-Type': 'video/mp4' });
  if (id === '3') return response.end(movie.subarray(0, boundary - 1));
  if (id === '7') {
    response.once('close', () => { canceled = true; });
    response.write(movie.subarray(0, boundary));
    return;
  }
  assert.equal(searchParams.get('start'), '1.25');
  streams.set(Number(id), response);
  response.write(movie.subarray(0, boundary));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const child = spawn(process.argv[2], ['--movie-fixture', 'http://127.0.0.1:' + server.address().port],
    { stdio: 'inherit', timeout: 50000 });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, signal ?? 'movie fixture');
  assert.equal(streams.size, 0);
  assert.ok(canceled);
  assert.deepEqual(live, { 10: 5, 11: 1, 12: 1, 13: 1, 14: 2, 15: 2, 16: 2, 17: 2 });
  assert.ok(hlsHits['index.m3u8'] >= 1, 'HLS playlist must be fetched');
  assert.ok(hlsHits['seg-00000.ts'] >= 1, 'HLS segment 0 must be fetched');
  assert.ok(hlsHits['seg-00001.ts'] >= 1, 'HLS segment 1 must be fetched on seek');
} finally {
  server.closeAllConnections();
  server.close();
}
