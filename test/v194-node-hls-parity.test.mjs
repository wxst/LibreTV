import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  resolvePasswordHash
} from '../server-api/auth.mjs';
import {
  M3U8_CONTENT_TYPE,
  M3U8_MAX_BYTES,
  M3U8_MAX_CACHE_TTL,
  findFallbackPlaylistUrl,
  hasExtXMedia,
  inspectM3u8Prefix,
  isM3u8ContentType,
  isM3u8Payload,
  isM3u8Url,
  isMasterPlaylist,
  parseMasterVariants,
  pickHighestBandwidthVariant,
  pickVariant,
  rewriteM3u8Playlist,
  stripUtf8Bom,
  toProxyUrl
} from '../server-api/hls-rewrite.mjs';
import { absolutize, loadPlaylist } from '../server-api/stream.mjs';
import { onRequest as cfProxy } from '../functions/proxy/[[path]].js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return readFile(path.join(rootDir, relPath), 'utf8');
}

async function waitForServer(child, timeoutMs = 10000) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Server start timeout.\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    const check = () => {
      const m = stdout.match(/服务器运行在 http:\/\/([^:]+):(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ host: m[1], port: Number(m[2]), getLogs: () => ({ stdout, stderr }) });
      }
    };
    child.stdout.on('data', check);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}).\nstdout=${stdout}\nstderr=${stderr}`));
    });
  });
}

function rawHttpRequest({ port, host = '127.0.0.1', method = 'GET', path: reqPath = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), buffer: buf });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function startNodeServer(t, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: 'v194-test-password',
      SESSION_SECRET: 'v194-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, ...(await waitForServer(child)) };
}

async function loginCookie(port, password = 'v194-test-password') {
  const res = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(res.status, 200, `login failed: HTTP ${res.status} ${res.body}`);
  const rawSetCookie = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : (res.headers['set-cookie'] || '');
  return rawSetCookie.split(';')[0];
}

async function makeCfCookie(password = 'cf-v194-pw', sessionSecret = 'cf-v194-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function buildOversizedPlaylist(minBytes) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6'];
  let size = lines.join('\n').length + 1;
  let index = 0;
  while (size < minBytes) {
    const entry = `#EXTINF:6.000,\nseg-${String(index).padStart(6, '0')}-padding-segment-name.ts\n`;
    lines.push(entry.trimEnd());
    size += entry.length;
    index++;
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 1. Shared zero-dependency server-api/hls-rewrite.mjs unit & contract tests
// ---------------------------------------------------------------------------
test('v1.9.4 server-api/hls-rewrite.mjs is zero-dependency cross-runtime and handles BOM/CRLF, prefix sniffing, URI filtering, and variant helpers', async () => {
  const src = await readProjectFile('server-api/hls-rewrite.mjs');
  assert.doesNotMatch(src, /from\s+['"]node:/, 'hls-rewrite.mjs must not import node:* modules');
  assert.equal(M3U8_CONTENT_TYPE, 'application/vnd.apple.mpegurl; charset=utf-8');
  assert.equal(M3U8_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(M3U8_MAX_CACHE_TTL, 60);

  // BOM & CRLF payload detection
  assert.equal(stripUtf8Bom('\uFEFF#EXTM3U\r\n'), '#EXTM3U\r\n');
  assert.equal(isM3u8Payload('\uFEFF#EXTM3U\r\n#EXTINF:6,\r\n001.ts\r\n'), true);
  assert.equal(isM3u8Payload('  \n#EXTM3U'), true);
  assert.equal(isM3u8Payload('#EXTM3UFAKE\n001.ts'), false);
  assert.equal(isM3u8Payload('<html>not m3u8</html>'), false);
  assert.equal(isM3u8Url('https://cdn.example/live/index.m3u8?token=1'), true);
  assert.equal(isM3u8Url('https://cdn.example/video.mp4'), false);
  assert.equal(isM3u8ContentType('application/vnd.apple.mpegurl; charset=utf-8'), true);
  assert.equal(isM3u8ContentType('application/x-mpegurl'), true);
  assert.equal(isM3u8ContentType('video/mp2t'), false);

  // Streaming byte prefix sniffer
  assert.equal(inspectM3u8Prefix(Buffer.from('#EXTM3U\nseg.ts')), 'yes');
  assert.equal(inspectM3u8Prefix(Buffer.from('\uFEFF#EXTM3U\r\nseg.ts', 'utf8')), 'yes');
  assert.equal(inspectM3u8Prefix(Buffer.from('  \t\r\n#EXTM3U\n')), 'yes');
  assert.equal(inspectM3u8Prefix(Buffer.from([0xef])), 'need_more');
  assert.equal(inspectM3u8Prefix(Buffer.from([0xef, 0xbb])), 'need_more');
  assert.equal(inspectM3u8Prefix(Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x45])), 'need_more');
  assert.equal(inspectM3u8Prefix(Buffer.from('#EXTM3U')), 'need_more');
  assert.equal(inspectM3u8Prefix(Buffer.from('#EXTM3UFAKE\n')), 'no');
  assert.equal(inspectM3u8Prefix(Buffer.from([0xef, 0x01, 0x02])), 'no');
  assert.equal(inspectM3u8Prefix(Buffer.from('0123456789abcdef')), 'no');
  assert.equal(inspectM3u8Prefix(Buffer.from(' '.repeat(130) + '#EXTM3U\n')), 'no');

  // Custom rewriteUrl(absUrl) + BOM/CRLF + scheme filtering
  const raw = [
    '\uFEFF#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="../keys/aes.key",IV=0x01',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"',
    '#EXT-X-KEY:METHOD=AES-128,URI="javascript:alert(1)"',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,QUFBQQ=="',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
    '#EXT-X-MAP:URI="ftp://evil.test/init.mp4"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ZH",URI="audio/zh.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="BAD",URI="data:text/plain,evil"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="XSS",URI="JaVa\tScRiPt:alert(1)"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=86000,URI="iframe/index.m3u8"',
    '#EXTINF:5.0,',
    'file:///etc/shadow',
    '#EXTINF:4.0,',
    'javascript:alert(2)',
    '#EXTINF:3.0,',
    'data:text/plain,evil',
    '#EXTINF:6.0,Title with URI="not-an-attr"',
    'seg0.ts',
    '#EXTINF:6.0,',
    '/root/seg1.ts',
    '#EXTINF:6.0,',
    '//cdn2.example/seg2.ts',
    '#EXT-X-ENDLIST'
  ].join('\r\n') + '\r\n';

  const customOut = rewriteM3u8Playlist(raw, 'https://cdn.example/a/b/master.m3u8', {
    rewriteUrl: absUrl => `https://gw.test/?u=${encodeURIComponent(absUrl)}`
  });
  assert.ok(!customOut.startsWith('\uFEFF'), 'BOM must be stripped');
  assert.ok(!customOut.includes('\r'), 'CRLF must normalize to LF');
  assert.ok(customOut.includes('URI="https://gw.test/?u=https%3A%2F%2Fcdn.example%2Fa%2Fkeys%2Faes.key"'));
  assert.ok(customOut.includes('URI="data:text/plain;base64,QUFBQQ=="'), 'inline AES data: key preserved');
  assert.ok(customOut.includes('#EXT-X-MAP:URI="https://gw.test/?u=https%3A%2F%2Fcdn.example%2Fa%2Fb%2Finit.mp4",BYTERANGE="720@0"'));
  assert.ok(customOut.includes('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ZH",URI="https://gw.test/?u=https%3A%2F%2Fcdn.example%2Fa%2Fb%2Faudio%2Fzh.m3u8"'));
  assert.ok(customOut.includes('#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=86000,URI="https://gw.test/?u=https%3A%2F%2Fcdn.example%2Fa%2Fb%2Fiframe%2Findex.m3u8"'));
  assert.ok(customOut.includes('#EXTINF:6.0,Title with URI="not-an-attr"'), '#EXTINF title must remain untouched');
  assert.ok(customOut.includes('https://gw.test/?u=https%3A%2F%2Fcdn.example%2Fa%2Fb%2Fseg0.ts'));
  assert.ok(customOut.includes('https://gw.test/?u=https%3A%2F%2Fcdn.example%2Froot%2Fseg1.ts'));
  assert.ok(customOut.includes('https://gw.test/?u=https%3A%2F%2Fcdn2.example%2Fseg2.ts'));
  assert.doesNotMatch(customOut, /file:|javascript:|ftp:|data:text\/plain,evil/i);
  assert.doesNotMatch(customOut, /#EXTINF:[345]\.0/);
  assert.doesNotMatch(customOut, /NAME="BAD"|NAME="XSS"/);

  // Variant helpers
  const masterText = '\uFEFF#EXTM3U\r\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="ZH",URI="a.m3u8"\r\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9000000,BANDWIDTH=800000,RESOLUTION=1280x720\r\n720/i.m3u8\r\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\r\n1080/i.m3u8\r\n';
  assert.equal(isMasterPlaylist(masterText), true);
  assert.equal(hasExtXMedia(masterText), true);
  const variants = parseMasterVariants(masterText, 'https://cdn.example/v/master.m3u8');
  assert.equal(variants.length, 2);
  assert.equal(pickVariant(variants, 720).url, 'https://cdn.example/v/720/i.m3u8');
  assert.equal(pickHighestBandwidthVariant(variants).url, 'https://cdn.example/v/1080/i.m3u8');
  assert.equal(findFallbackPlaylistUrl('#EXTM3U\nsub/only.m3u8?k=1\n', 'https://cdn.example/m.m3u8'), 'https://cdn.example/sub/only.m3u8?k=1');
  assert.equal(toProxyUrl('https://cdn.example/a.ts'), '/proxy/https%3A%2F%2Fcdn.example%2Fa.ts');
});

// ---------------------------------------------------------------------------
// 2. Node server.mjs /proxy/ E2E M3U8 rewriting, 302 finalUrl, gzip/deflate/br,
//    Cache-Control, Range/?probe=1/HEAD passthrough, and > 2 MiB safe passthrough
// ---------------------------------------------------------------------------
test('v1.9.4 Node server.mjs /proxy/ rewrites M3U8 against redirected finalUrl, supports gzip/deflate/br, enforces cache policy, and safely passes through Range/probe/HEAD/oversize', async t => {
  const mediaPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.key",IV=0x1234',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,QUFBQQ=="',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="512@0"',
    '#EXTINF:5.0,',
    'javascript:alert(1)',
    '#EXTINF:4.0,',
    'data:text/plain,evil',
    '#EXTINF:6.0,',
    '001.ts',
    '#EXTINF:6.0,',
    '/abs/002.ts',
    '#EXT-X-ENDLIST'
  ].join('\n') + '\n';

  const masterWithMedia = [
    '\uFEFF#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ZH",URI="audio/zh.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="EN",URI="../subs/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="EVIL",URI="javascript:alert(1)"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,AUDIO="aud"',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"',
    '1080p/index.m3u8'
  ].join('\r\n') + '\r\n';

  const oversizedPlaylist = buildOversizedPlaylist(M3U8_MAX_BYTES + 64 * 1024);
  const oversizedBuf = Buffer.from(oversizedPlaylist, 'utf8');
  assert.ok(oversizedBuf.length > M3U8_MAX_BYTES);
  const oversizedGzipped = zlib.gzipSync(oversizedBuf);

  const mockProxy = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    const { hostname, pathname } = parsed;

    // 302 cross-host & cross-directory redirect
    if (hostname === 'entry.upstream.test' && pathname === '/start/go.m3u8') {
      res.writeHead(302, { Location: 'http://cdn.upstream.test/hls/v2/ep01/master.m3u8' });
      res.end();
      return;
    }

    if (hostname === 'cdn.upstream.test' && pathname === '/hls/v2/ep01/master.m3u8') {
      const payload = Buffer.from(masterWithMedia, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': String(payload.length),
        'Cache-Control': 'public, max-age=3600',
        'Set-Cookie': 'upstream_sid=leak'
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }

    if (hostname === 'cdn.upstream.test' && pathname === '/media/index.m3u8') {
      const payload = Buffer.from(mediaPlaylist, 'utf8');
      if (req.headers.range === 'bytes=0-31') {
        const slice = payload.subarray(0, 32);
        res.writeHead(206, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Range': `bytes 0-31/${payload.length}`,
          'Content-Length': String(slice.length),
          'Cache-Control': 'public, max-age=600'
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(payload.length),
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }

    // Compressed M3U8 variants (gzip, deflate, br)
    if (pathname === '/enc/gzip.m3u8' || pathname === '/enc/deflate.m3u8' || pathname === '/enc/br.m3u8') {
      const rawBuf = Buffer.from(masterWithMedia, 'utf8');
      const encoding = pathname.includes('gzip') ? 'gzip' : (pathname.includes('deflate') ? 'deflate' : 'br');
      const compressed = encoding === 'gzip'
        ? zlib.gzipSync(rawBuf)
        : (encoding === 'deflate' ? zlib.deflateSync(rawBuf) : zlib.brotliCompressSync(rawBuf));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': encoding,
        'Content-Length': String(compressed.length),
        'Cache-Control': 'public, max-age=180'
      });
      res.end(compressed);
      return;
    }

    // Split-chunk BOM + #EXTM3U across tiny frames
    if (pathname === '/split/index.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'public, max-age=25'
      });
      const pieces = [
        Buffer.from([0xef, 0xbb]),
        Buffer.from([0xbf, 0x23, 0x45, 0x58]),
        Buffer.from('TM3U\r\n#EXTINF:5,\r\n'),
        Buffer.from('part0.ts\r\n#EXT-X-ENDLIST\r\n')
      ];
      let idx = 0;
      const sendNext = () => {
        if (idx >= pieces.length) {
          res.end();
          return;
        }
        res.write(pieces[idx++]);
        setTimeout(sendNext, 5);
      };
      sendNext();
      return;
    }

    // Cache-Control matrix
    if (pathname === '/cc/nostore.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end('#EXTM3U\n#EXTINF:5,\na.ts\n');
      return;
    }
    if (pathname === '/cc/nocache.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, no-cache' });
      res.end('#EXTM3U\n#EXTINF:5,\na.ts\n');
      return;
    }
    if (pathname === '/cc/missing.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXTINF:5,\na.ts\n');
      return;
    }
    if (pathname === '/api/live.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, max-age=600' });
      res.end('#EXTM3U\n#EXTINF:5,\na.ts\n');
      return;
    }

    // Non-200 starting with #EXTM3U must not be rewritten
    if (pathname === '/status/404.m3u8') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('#EXTM3U\nseg.ts\n');
      return;
    }

    // Oversized > 2 MiB playlists: declared Content-Length, chunked, and gzipped
    if (pathname === '/big/declared.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(oversizedBuf.length)
      });
      res.end(oversizedBuf);
      return;
    }
    if (pathname === '/big/chunked.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      const chunkSize = 128 * 1024;
      for (let off = 0; off < oversizedBuf.length; off += chunkSize) {
        res.write(oversizedBuf.subarray(off, off + chunkSize));
      }
      res.end();
      return;
    }
    if (pathname === '/big/gzip.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Encoding': 'gzip',
        'Content-Length': String(oversizedGzipped.length)
      });
      res.end(oversizedGzipped);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
  });
  const cookie = await loginCookie(port);

  // 2a) Media playlist: relative segments, KEY, MAP, inline data: key, disallowed schemes filtered, headers updated
  const mediaRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/media/index.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers['content-type'], 'application/vnd.apple.mpegurl; charset=utf-8');
  assert.equal(mediaRes.headers['content-encoding'], undefined);
  assert.equal(mediaRes.headers['content-length'], String(mediaRes.buffer.length));
  assert.equal(mediaRes.headers['cache-control'], 'private, max-age=60');
  assert.ok(mediaRes.body.includes('URI="/proxy/http%3A%2F%2Fcdn.upstream.test%2Fkeys%2Fk1.key"'));
  assert.ok(mediaRes.body.includes('URI="data:text/plain;base64,QUFBQQ=="'));
  assert.ok(mediaRes.body.includes('#EXT-X-MAP:URI="/proxy/http%3A%2F%2Fcdn.upstream.test%2Fmedia%2Finit.mp4",BYTERANGE="512@0"'));
  assert.ok(mediaRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fmedia%2F001.ts'));
  assert.ok(mediaRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fabs%2F002.ts'));
  assert.doesNotMatch(mediaRes.body, /file:|javascript:|data:text\/plain,evil/i);
  assert.doesNotMatch(mediaRes.body, /#EXTINF:[45]\.0/);

  // 2b) 302 cross-host & cross-directory redirect resolves sub-playlists & #EXT-X-MEDIA against finalUrl
  const redirRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://entry.upstream.test/start/go.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(redirRes.status, 200);
  assert.equal(redirRes.headers['content-type'], 'application/vnd.apple.mpegurl; charset=utf-8');
  assert.equal(redirRes.headers['content-length'], String(redirRes.buffer.length));
  assert.equal(redirRes.headers['cache-control'], 'private, max-age=60');
  assert.equal(redirRes.headers['set-cookie'], undefined);
  assert.ok(!redirRes.body.startsWith('\uFEFF'));
  assert.ok(!redirRes.body.includes('\r'));
  assert.ok(redirRes.body.includes('URI="/proxy/http%3A%2F%2Fcdn.upstream.test%2Fhls%2Fv2%2Fep01%2Faudio%2Fzh.m3u8"'));
  assert.ok(redirRes.body.includes('URI="/proxy/http%3A%2F%2Fcdn.upstream.test%2Fhls%2Fv2%2Fsubs%2Fen.m3u8"'));
  assert.ok(redirRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fhls%2Fv2%2Fep01%2F720p%2Findex.m3u8'));
  assert.ok(redirRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fhls%2Fv2%2Fep01%2F1080p%2Findex.m3u8'));
  assert.doesNotMatch(redirRes.body, /entry\.upstream\.test|javascript:|NAME="EVIL"/);

  // 2c) Upstream gzip / deflate / br M3U8 decompressed, rewritten, Content-Encoding removed, Content-Length updated
  for (const enc of ['gzip', 'deflate', 'br']) {
    const encRes = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent(`http://cdn.upstream.test/enc/${enc}.m3u8`)}`,
      headers: { Cookie: cookie }
    });
    assert.equal(encRes.status, 200, `${enc} M3U8 status`);
    assert.equal(encRes.headers['content-encoding'], undefined, `${enc} must strip Content-Encoding`);
    assert.equal(encRes.headers['content-type'], 'application/vnd.apple.mpegurl; charset=utf-8');
    assert.equal(encRes.headers['content-length'], String(encRes.buffer.length), `${enc} must update Content-Length`);
    assert.equal(encRes.headers['cache-control'], 'private, max-age=60');
    assert.ok(encRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fenc%2Faudio%2Fzh.m3u8'), `${enc} audio track`);
    assert.ok(encRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fenc%2F1080p%2Findex.m3u8'), `${enc} variant`);
  }

  // 2d) Split-chunk BOM + #EXTM3U detection & short upstream max-age preserved
  const splitRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/split/index.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(splitRes.status, 200);
  assert.equal(splitRes.headers['cache-control'], 'private, max-age=25');
  assert.ok(splitRes.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fsplit%2Fpart0.ts'));

  // 2e) Cache-Control respects no-store, no-cache, default <= 60s, and API URL no-store
  const ccNoStore = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/cc/nostore.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(ccNoStore.headers['cache-control'], 'no-store');
  assert.ok(ccNoStore.body.includes('/proxy/http%3A%2F%2Fcdn.upstream.test%2Fcc%2Fa.ts'));

  const ccNoCache = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/cc/nocache.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(ccNoCache.headers['cache-control'], 'private, no-cache');

  const ccMissing = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/cc/missing.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(ccMissing.headers['cache-control'], 'private, max-age=60');

  const ccApi = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/api/live.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(ccApi.headers['cache-control'], 'no-store');

  // 2f) HEAD, Range (206 and ignored-Range 200), ?probe=1, and non-200 pass through unmodified
  const headRes = await rawHttpRequest({
    port,
    method: 'HEAD',
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/media/index.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.buffer.length, 0);
  assert.equal(headRes.headers['content-length'], String(Buffer.byteLength(mediaPlaylist, 'utf8')));

  const range206 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/media/index.m3u8')}`,
    headers: { Cookie: cookie, Range: 'bytes=0-31' }
  });
  assert.equal(range206.status, 206);
  assert.equal(range206.body, mediaPlaylist.slice(0, 32));
  assert.equal(range206.headers['cache-control'], 'no-store');
  assert.match(String(range206.headers['content-range'] || ''), /^bytes 0-31\//);

  const rangeIgnored200 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/media/index.m3u8')}`,
    headers: { Cookie: cookie, Range: 'bytes=0-511' }
  });
  assert.equal(rangeIgnored200.status, 200);
  assert.equal(rangeIgnored200.body, mediaPlaylist, 'Range request must never rewrite M3U8 even on 200');
  assert.equal(rangeIgnored200.headers['cache-control'], 'no-store');

  const probeRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/media/index.m3u8')}?probe=1`,
    headers: { Cookie: cookie, Range: 'bytes=0-1023' }
  });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.body, mediaPlaylist, '?probe=1 must pass through raw bytes without rewriting');
  assert.equal(probeRes.headers['cache-control'], 'no-store');

  const status404 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.upstream.test/status/404.m3u8')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(status404.status, 404);
  assert.equal(status404.body, '#EXTM3U\nseg.ts\n');

  // 2g) Oversized (> 2 MiB) M3U8 returns 413 aligned with CF proxy (no unrewritten #EXTM3U 200 leak)
  for (const kind of ['declared', 'chunked', 'gzip']) {
    const bigRes = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent(`http://cdn.upstream.test/big/${kind}.m3u8`)}`,
      headers: { Cookie: cookie }
    });
    assert.equal(bigRes.status, 413, `oversize ${kind} M3U8 must return 413 aligned with CF`);
    assert.equal(bigRes.headers['cache-control'], 'no-store');
    assert.ok(!bigRes.body.includes('#EXTM3U'), `oversize ${kind} M3U8 must not leak raw #EXTM3U`);
  }
});

// ---------------------------------------------------------------------------
// 3. Parity across Node /proxy/, CF Pages functions/proxy/[[path]].js, and server-api/stream.mjs
// ---------------------------------------------------------------------------
test('v1.9.4 Node /proxy/, CF Pages /proxy/, and server-api/stream.mjs produce aligned HLS rewrites and preserve runtime-specific features', async t => {
  const sharedMasterWithMedia = [
    '\uFEFF#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="../keys/aes.key"',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,QUFBQQ=="',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ZH",URI="audio/zh.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="BAD",URI="javascript:alert(1)"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="aud"',
    'video/1080p.m3u8'
  ].join('\r\n') + '\r\n';

  const sharedMediaPlaylist = [
    '\uFEFF#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="k.key"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:5.0,',
    'file:///etc/passwd',
    '#EXTINF:6.0,',
    '0001.ts',
    '#EXTINF:6.0,',
    '/root/0002.ts',
    '#EXT-X-ENDLIST'
  ].join('\r\n') + '\r\n';

  // Node /proxy/ server
  const mockProxy = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    if (parsed.pathname === '/redir/master.m3u8') {
      res.writeHead(302, { Location: 'http://cdn.parity.test/v2/dir/master.m3u8' });
      res.end();
      return;
    }
    if (parsed.pathname === '/v2/dir/master.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(sharedMasterWithMedia);
      return;
    }
    if (parsed.pathname === '/v2/dir/media.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-cache'
      });
      res.end(sharedMediaPlaylist);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
  });
  const nodeCookie = await loginCookie(port);

  // CF Pages /proxy/
  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'cf-v194-pw', SESSION_SECRET: 'cf-v194-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = async url => {
    const target = String(url);
    if (target === 'http://cdn.parity.test/redir/master.m3u8') {
      return new Response(null, { status: 302, headers: { Location: 'http://cdn.parity.test/v2/dir/master.m3u8' } });
    }
    if (target === 'http://cdn.parity.test/v2/dir/master.m3u8') {
      return new Response(sharedMasterWithMedia, {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, max-age=3600' }
      });
    }
    if (target === 'http://cdn.parity.test/v2/dir/media.m3u8') {
      return new Response(sharedMediaPlaylist, {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' }
      });
    }
    return new Response('not found', { status: 404 });
  };

  // 3a) Byte-for-byte parity on redirected #EXT-X-MEDIA master playlist
  const nodeMaster = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.parity.test/redir/master.m3u8')}`,
    headers: { Cookie: nodeCookie }
  });
  const cfMaster = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('http://cdn.parity.test/redir/master.m3u8')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(nodeMaster.status, 200);
  assert.equal(cfMaster.status, 200);
  assert.equal(nodeMaster.body, await cfMaster.text(), 'Node and CF #EXT-X-MEDIA master rewrites must match byte-for-byte');
  assert.equal(nodeMaster.headers['content-type'], cfMaster.headers.get('content-type'));
  assert.equal(nodeMaster.headers['cache-control'], cfMaster.headers.get('cache-control'));
  assert.equal(nodeMaster.headers['cache-control'], 'private, max-age=60');

  // 3b) Byte-for-byte parity on media playlist
  const nodeMedia = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://cdn.parity.test/v2/dir/media.m3u8')}`,
    headers: { Cookie: nodeCookie }
  });
  const cfMedia = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('http://cdn.parity.test/v2/dir/media.m3u8')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(nodeMedia.status, 200);
  assert.equal(cfMedia.status, 200);
  assert.equal(nodeMedia.body, await cfMedia.text(), 'Node and CF media playlist rewrites must match byte-for-byte');
  assert.equal(nodeMedia.headers['content-type'], cfMedia.headers.get('content-type'));
  assert.equal(nodeMedia.headers['cache-control'], cfMedia.headers.get('cache-control'));
  assert.equal(nodeMedia.headers['cache-control'], 'private, no-cache');

  // 3c) server-api/stream.mjs parity: preserves #EXT-X-MEDIA, resolves nested sub-playlists, strips ads, absolutizes URIs
  const streamMaster = await loadPlaylist('http://cdn.parity.test/redir/master.m3u8', 1080, async () => ({
    url: 'http://cdn.parity.test/v2/dir/master.m3u8',
    body: sharedMasterWithMedia
  }));
  assert.equal(streamMaster.height, 1080);
  assert.equal(streamMaster.seconds, null);
  assert.ok(streamMaster.content.includes('URI="http://cdn.parity.test/v2/dir/audio/zh.m3u8"'));
  assert.ok(streamMaster.content.includes('URI="http://cdn.parity.test/v2/keys/aes.key"'));
  assert.ok(streamMaster.content.includes('http://cdn.parity.test/v2/dir/video/1080p.m3u8'));
  assert.doesNotMatch(streamMaster.content, /file:|javascript:/i);

  const nestedWithAds = await loadPlaylist('https://cdn.example/entry/master.m3u8', 720, async url => {
    if (url.endsWith('/entry/master.m3u8')) {
      return {
        url: 'https://cdn.example/v3/master.m3u8',
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\n720/sub.m3u8\n'
      };
    }
    return {
      url,
      body: [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXTINF:6.0,',
        'seg001.ts',
        '#EXTINF:6.0,',
        'seg002.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:5.0,',
        'https://ads.other.example/promo1.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:6.0,',
        'seg003.ts',
        '#EXT-X-ENDLIST'
      ].join('\n')
    };
  });
  assert.equal(nestedWithAds.height, 720);
  assert.equal(nestedWithAds.seconds, 18);
  assert.equal(nestedWithAds.adSeconds, 5);
  assert.ok(nestedWithAds.content.includes('https://cdn.example/v3/720/seg001.ts'));
  assert.doesNotMatch(nestedWithAds.content, /ads\.other\.example/);

  // absolutize preserves malformed http:// URI compatibility while stripping disallowed schemes
  const absOut = absolutize('#EXTM3U\nhttp://[::bad\nfile:///etc/passwd\nok.ts\n', 'https://cdn.example/dir/i.m3u8');
  assert.ok(absOut.includes('http://[::bad'));
  assert.ok(absOut.includes('https://cdn.example/dir/ok.ts'));
  assert.doesNotMatch(absOut, /file:/);
});

// ---------------------------------------------------------------------------
// 4. Standalone API deploy scripts include server-api/ (and thus server-api/hls-rewrite.mjs)
// ---------------------------------------------------------------------------
test('v1.9.4 scripts/deploy-api.sh and scripts/install-api.sh package server-api directory including hls-rewrite.mjs', async () => {
  const deployScript = await readProjectFile('scripts/deploy-api.sh');
  const installScript = await readProjectFile('scripts/install-api.sh');
  assert.match(deployScript, /git archive HEAD[^\n]*\bserver-api\b/);
  assert.match(installScript, /cp -r[^\n]*"\$src\/server-api"/);
});
