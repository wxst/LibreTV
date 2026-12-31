import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { handleApi } from '../server-api/api.mjs';
import * as catalog from '../server-api/catalog.mjs';
import { M3U8_MAX_BYTES } from '../server-api/hls-rewrite.mjs';
import {
  DROPPED_PROXY_HEADERS,
  DROPPED_PROXY_HEADER_LIST,
  HSTS_HEADER,
  PERMISSIONS_POLICY,
  applyBaselineSecurityHeaders
} from '../server-api/proxy-headers.mjs';
import { SITES } from '../server-api/shared.mjs';
import { createServer as createStandaloneServer, refreshSources } from '../server-api/standalone.mjs';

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
      PASSWORD: 'v198-test-password',
      SESSION_SECRET: 'v198-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, ...(await waitForServer(child)) };
}

async function loginCookie(port, password = 'v198-test-password') {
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

function buildOversizedPlaylist(minBytes) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6'];
  let size = lines.join('\n').length + 1;
  let index = 0;
  while (size < minBytes) {
    const entry = `#EXTINF:6.000,\nseg-${String(index).padStart(6, '0')}-padding-segment.ts\n`;
    lines.push(entry.trimEnd());
    size += entry.length;
    index++;
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// V19: DROPPED_PROXY_HEADER_LIST CORS stripping, mutated-body validator
//      stripping (etag/content-md5/accept-ranges), >2 MiB M3U8 -> 413,
//      and fake isM3u8ContentType -> 502 parity with CF proxy
// ---------------------------------------------------------------------------
test('v1.9.8 V19: DROPPED_PROXY_HEADER_LIST strips upstream CORS headers and Node /proxy/ strips validators on mutated bodies + enforces 413/502 M3U8 parity with CF', async t => {
  // 1) DROPPED_PROXY_HEADER_LIST includes all three upstream CORS headers
  for (const name of [
    'access-control-allow-methods',
    'access-control-allow-headers',
    'access-control-expose-headers'
  ]) {
    assert.ok(DROPPED_PROXY_HEADER_LIST.includes(name), `DROPPED_PROXY_HEADER_LIST must include ${name}`);
    assert.ok(DROPPED_PROXY_HEADERS.has(name), `DROPPED_PROXY_HEADERS must have ${name}`);
  }

  const oversizedPlaylist = buildOversizedPlaylist(M3U8_MAX_BYTES + 64 * 1024);
  const oversizedBuf = Buffer.from(oversizedPlaylist, 'utf8');
  const oversizedGzipped = zlib.gzipSync(oversizedBuf);
  const bigBinaryBuf = Buffer.alloc(M3U8_MAX_BYTES + 64 * 1024, 0x47);
  const threeMiB = 3 * 1024 * 1024;
  const validM3u8 = '#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n';

  const commonUpstreamCorsAndValidators = {
    'Access-Control-Allow-Origin': 'https://evil.upstream.test',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'DELETE, PUT',
    'Access-Control-Allow-Headers': 'X-Evil-Header',
    'Access-Control-Expose-Headers': 'X-Secret-Expose',
    ETag: '"strong-upstream-etag"',
    'Content-MD5': 'rL0Y20zC+Fzt72VPzMSk2A==',
    'Accept-Ranges': 'bytes'
  };

  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;

    // Plain unmodified binary passthrough (must strip upstream CORS, preserve ETag/Content-MD5/Accept-Ranges)
    if (pathname === '/plain.ts') {
      const payload = Buffer.from([0x47, 0x40, 0x00, 0x10, 0x01, 0x02, 0x03]);
      res.writeHead(200, {
        ...commonUpstreamCorsAndValidators,
        'Content-Type': 'video/mp2t',
        'Content-Length': String(payload.length)
      });
      res.end(payload);
      return;
    }

    // Compressed non-M3U8 responses (gzip / deflate / br) -> decompressed body must strip etag/content-md5/accept-ranges
    if (pathname === '/compressed/gzip.txt' || pathname === '/compressed/deflate.txt' || pathname === '/compressed/br.txt') {
      const raw = Buffer.from('hello decompressed payload ' + 'x'.repeat(256), 'utf8');
      const enc = pathname.includes('gzip') ? 'gzip' : (pathname.includes('deflate') ? 'deflate' : 'br');
      const body = enc === 'gzip'
        ? zlib.gzipSync(raw)
        : (enc === 'deflate' ? zlib.deflateSync(raw) : zlib.brotliCompressSync(raw));
      res.writeHead(200, {
        ...commonUpstreamCorsAndValidators,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': enc,
        'Content-Length': String(body.length)
      });
      res.end(body);
      return;
    }

    // M3U8 rewritten response (uncompressed) -> must strip etag/content-md5/accept-ranges & upstream CORS
    if (pathname === '/rewritten.m3u8') {
      const payload = Buffer.from(validM3u8, 'utf8');
      res.writeHead(200, {
        ...commonUpstreamCorsAndValidators,
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(payload.length)
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }

    // ?probe=1 truncated response (> 2 MiB) -> must strip etag/content-md5/accept-ranges
    if (pathname === '/probe-big.bin') {
      res.writeHead(200, {
        ...commonUpstreamCorsAndValidators,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(threeMiB)
      });
      const chunk = Buffer.alloc(64 * 1024, 0x55);
      let rem = threeMiB;
      const pump = () => {
        while (rem > 0) {
          const piece = rem >= chunk.length ? chunk : chunk.subarray(0, rem);
          rem -= piece.length;
          if (!res.write(piece)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }

    // Oversized M3U8 (> 2 MiB): declared, chunked, gzipped, and extensionless octet-stream sniffed #EXTM3U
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
      for (let off = 0; off < oversizedBuf.length; off += 128 * 1024) {
        res.write(oversizedBuf.subarray(off, off + 128 * 1024));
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
    if (pathname === '/big/sniffed-no-ct') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(oversizedBuf.length)
      });
      res.end(oversizedBuf);
      return;
    }

    // Oversized non-M3U8 binary (> 2 MiB, <= 50 MiB) must still stream 200 normally
    if (pathname === '/big/video.ts') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bigBinaryBuf.length)
      });
      res.end(bigBinaryBuf);
      return;
    }

    // Fake M3U8 Content-Types with non-#EXTM3U payloads (HTML anti-bot, gzipped HTML, JSON, empty, #EXTM3UFAKE)
    if (pathname === '/fake/html.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      res.end('<!doctype html><html><body>WAF Challenge</body></html>');
      return;
    }
    if (pathname === '/fake/gzip-html.m3u8') {
      const gz = zlib.gzipSync(Buffer.from('<html>blocked</html>', 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'application/x-mpegurl',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gz.length)
      });
      res.end(gz);
      return;
    }
    if (pathname === '/fake/empty.m3u8') {
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (pathname === '/fake/prefix.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3UFAKE\nseg.ts\n');
      return;
    }
    if (pathname === '/fake/404.m3u8') {
      res.writeHead(404, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('<html>not found</html>');
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });
  const proxyUrl = `http://127.0.0.1:${mockProxy.address().port}`;

  // 2) Normal mode Node server
  {
    const { port } = await startNodeServer(t, { HTTP_PROXY: proxyUrl });
    const cookie = await loginCookie(port);

    // 2a) Unmodified passthrough strips upstream CORS headers, preserves ETag / Content-MD5 / Accept-Ranges
    const plainRes = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/plain.ts')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(plainRes.status, 200);
    for (const h of [
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'access-control-expose-headers'
    ]) {
      assert.equal(plainRes.headers[h], undefined, `unmodified proxy must strip upstream ${h}`);
    }
    assert.equal(plainRes.headers.etag, '"strong-upstream-etag"');
    assert.equal(plainRes.headers['content-md5'], 'rL0Y20zC+Fzt72VPzMSk2A==');
    assert.equal(plainRes.headers['accept-ranges'], 'bytes');

    // 2b) Decompressed responses (gzip / deflate / br) strip etag, content-md5, accept-ranges & upstream CORS
    for (const enc of ['gzip', 'deflate', 'br']) {
      const res = await rawHttpRequest({
        port,
        path: `/proxy/${encodeURIComponent(`http://cdn.v198.test/compressed/${enc}.txt`)}`,
        headers: { Cookie: cookie }
      });
      assert.equal(res.status, 200, `${enc} response status`);
      assert.match(res.body, /^hello decompressed payload/);
      assert.equal(res.headers['content-encoding'], undefined);
      assert.equal(res.headers.etag, undefined, `${enc} decompressed response must delete etag`);
      assert.equal(res.headers['content-md5'], undefined, `${enc} decompressed response must delete content-md5`);
      assert.equal(res.headers['accept-ranges'], undefined, `${enc} decompressed response must delete accept-ranges`);
      assert.equal(res.headers['access-control-allow-methods'], undefined);
      assert.equal(res.headers['access-control-allow-headers'], undefined);
      assert.equal(res.headers['access-control-expose-headers'], undefined);
    }

    // 2c) M3U8-rewritten response strips etag, content-md5, accept-ranges & upstream CORS
    const m3u8Res = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/rewritten.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(m3u8Res.status, 200);
    assert.ok(m3u8Res.body.includes('/proxy/http%3A%2F%2Fcdn.v198.test%2Fseg0.ts'));
    assert.equal(m3u8Res.headers.etag, undefined, 'rewritten M3U8 must delete etag');
    assert.equal(m3u8Res.headers['content-md5'], undefined, 'rewritten M3U8 must delete content-md5');
    assert.equal(m3u8Res.headers['accept-ranges'], undefined, 'rewritten M3U8 must delete accept-ranges');
    assert.equal(m3u8Res.headers['access-control-allow-methods'], undefined);
    assert.equal(m3u8Res.headers['access-control-allow-headers'], undefined);
    assert.equal(m3u8Res.headers['access-control-expose-headers'], undefined);

    // 2d) ?probe=1 truncated response strips etag, content-md5, accept-ranges
    const probeRes = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/probe-big.bin')}?probe=1`,
      headers: { Cookie: cookie, Range: 'bytes=0-2097151' }
    });
    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.buffer.length, 2 * 1024 * 1024);
    assert.equal(probeRes.headers.etag, undefined, '?probe=1 must delete etag');
    assert.equal(probeRes.headers['content-md5'], undefined, '?probe=1 must delete content-md5');
    assert.equal(probeRes.headers['accept-ranges'], undefined, '?probe=1 must delete accept-ranges');
    assert.equal(probeRes.headers['cache-control'], 'no-store');

    // 2e) > 2 MiB M3U8 returns 413 (declared, chunked, gzipped, and sniffed octet-stream)
    for (const ep of ['/big/declared.m3u8', '/big/chunked.m3u8', '/big/gzip.m3u8', '/big/sniffed-no-ct']) {
      const res = await rawHttpRequest({
        port,
        path: `/proxy/${encodeURIComponent(`http://cdn.v198.test${ep}`)}`,
        headers: { Cookie: cookie }
      });
      assert.equal(res.status, 413, `${ep} >2 MiB M3U8 must return 413`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.ok(!res.body.includes('#EXTM3U'), `${ep} must not leak raw #EXTM3U`);
    }

    // 2f) > 2 MiB non-M3U8 binary still passes through 200 intact
    const bigBinRes = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/big/video.ts')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(bigBinRes.status, 200);
    assert.equal(bigBinRes.buffer.length, bigBinaryBuf.length);

    // 2g) Upstream isM3u8ContentType with non-#EXTM3U body returns 502 (HTML, gzipped HTML, empty, #EXTM3UFAKE)
    for (const ep of ['/fake/html.m3u8', '/fake/gzip-html.m3u8', '/fake/empty.m3u8', '/fake/prefix.m3u8']) {
      const res = await rawHttpRequest({
        port,
        path: `/proxy/${encodeURIComponent(`http://cdn.v198.test${ep}`)}`,
        headers: { Cookie: cookie }
      });
      assert.equal(res.status, 502, `${ep} fake M3U8 must return 502 aligned with CF`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.ok(!res.body.includes('WAF Challenge'));
    }

    // Non-200 status (404) & HEAD on M3U8 Content-Type still preserve upstream behavior
    const status404 = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/fake/404.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(status404.status, 404);

    const headM3u8 = await rawHttpRequest({
      port,
      method: 'HEAD',
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/rewritten.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(headM3u8.status, 200);
    assert.equal(headM3u8.buffer.length, 0);
  }

  // 3) STEALTH_MODE=1 emits neutral status text on 413 / 502
  {
    const { port } = await startNodeServer(t, { HTTP_PROXY: proxyUrl, STEALTH_MODE: '1' });
    const cookie = await loginCookie(port);
    const fakeStealth = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/fake/html.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(fakeStealth.status, 502);
    assert.equal(fakeStealth.body, 'Bad Gateway');

    const bigStealth = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://cdn.v198.test/big/gzip.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(bigStealth.status, 413);
    assert.equal(bigStealth.body, 'Payload Too Large');
  }
});

// ---------------------------------------------------------------------------
// V20a: server-api/api.mjs play() fast switch_line_path (cache-first, skip
//       6000ms slow broken source wait on cold cache via fallback_title)
// ---------------------------------------------------------------------------
test('v1.9.8 V20a: play() switch_line_path reads cache first and jumps straight to fallback_title on cold cache without waiting 6s on broken slow source', async t => {
  const KEY = 'v198-api-test-key-0123456789';
  const PLAYLIST = '#EXTM3U\n#EXTINF:6,\n0001.ts\n#EXT-X-ENDLIST';

  t.after(() => {
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
    catalog.clearCache();
  });

  const callApi = (apiPath, fetchText) => handleApi(
    new Request(`https://site.example/api/v1${apiPath}`, { headers: { Authorization: `Bearer ${KEY}` } }),
    { apiKey: KEY, fetchText }
  );

  // 1) Cold cache + broken slow source (would hang 5000ms if queried via ids=101):
  //    switch_line_path skips ids=101 completely and resolves via fallback_title immediately
  catalog.clearCache();
  catalog.useSources(['ffzy'], ['ysgc']);
  {
    const seenUrls = [];
    const altItem = {
      vod_id: '202',
      vod_name: '庆余年第二季',
      vod_year: '2024',
      type_name: '国产剧',
      vod_play_from: 'm3u8',
      vod_play_url: '第01集$https://cdn.example/alt/1.m3u8#第02集$https://cdn.example/alt/2.m3u8'
    };
    const fetchText = async (url, { signal } = {}) => {
      seenUrls.push(url);
      const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
      if (source === 'ysgc' || url.includes('ids=101')) {
        // Simulates hanging broken source (5s stall if ever called)
        return new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('slow timeout')), 5000);
          timer.unref?.();
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      if (source === 'ffzy' && url.includes('wd=')) {
        return { url, body: JSON.stringify({ list: [altItem] }) };
      }
      if (url === 'https://cdn.example/alt/2.m3u8') {
        return { url, body: PLAYLIST };
      }
      throw new Error(`unexpected ${url}`);
    };

    const started = performance.now();
    const res = await callApi(
      '/play?id=ysgc:101&index=2&fallback_title=%E5%BA%86%E4%BD%99%E5%B9%B4%E7%AC%AC%E4%BA%8C%E5%AD%A3&fallback_year=2024&fallback_kind=%E5%89%A7%E9%9B%86&exclude=ysgc:101',
      fetchText
    );
    const elapsedMs = performance.now() - started;
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.id, 'ffzy:202');
    assert.equal(data.episode.index, 2);
    assert.equal(data.stream.verified, true);
    assert.ok(!seenUrls.some(u => u.includes('ids=101')), 'cold switch_line_path must NOT fetch slow excluded ids=101');
    assert.ok(elapsedMs < 1000, `cold switch_line_path must complete fast without 6s stall (took ${Math.round(elapsedMs)}ms)`);
  }

  // 2) Warm cache (populated via prior wd= search): switch_line_path hits getCachedItem(id) with 0 ids= calls
  //    and preserves exact non-numeric variety episode name matching ("第1期下" at index=2)
  catalog.clearCache();
  catalog.useSources(['ysgc', 'ffzy'], []);
  {
    let idsCalls = 0;
    const varietyOwn = {
      vod_id: '301',
      vod_name: '热门综艺',
      vod_year: '2025',
      type_name: '大陆综艺',
      vod_play_from: 'm3u8',
      vod_play_url: '第1期上$https://cdn.example/own/1a.m3u8#第1期下$https://cdn.example/own/1b.m3u8#第2期上$https://cdn.example/own/2a.m3u8'
    };
    const varietyAlt = {
      vod_id: '401',
      vod_name: '热门综艺',
      vod_year: '2025',
      type_name: '大陆综艺',
      vod_play_from: 'm3u8',
      vod_play_url: '第1期上$https://cdn.example/alt/1a.m3u8#第1期下$https://cdn.example/alt/1b.m3u8#第2期上$https://cdn.example/alt/2a.m3u8'
    };
    const fetchText = async url => {
      const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
      const q = new URL(url).searchParams;
      if (q.has('ids')) {
        idsCalls++;
        throw new Error('broken ids endpoint must not be queried on warm cache switch');
      }
      if (source === 'ysgc' && q.has('wd')) return { url, body: JSON.stringify({ list: [varietyOwn] }) };
      if (source === 'ffzy' && q.has('wd')) return { url, body: JSON.stringify({ list: [varietyAlt] }) };
      return { url, body: PLAYLIST };
    };

    const firstRes = await callApi('/play?title=%E7%83%AD%E9%97%A8%E7%BB%BC%E8%89%BA&episode=%E7%AC%AC1%E6%9C%9F%E4%B8%8B', fetchText);
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.ok(first.id === 'ysgc:301' || first.id === 'ffzy:401', `unexpected first id: ${first.id}`);
    assert.equal(first.episode.name, '第1期下');
    assert.equal(first.episode.index, 2);

    const expectedAltId = first.id === 'ysgc:301' ? 'ffzy:401' : 'ysgc:301';
    const switchedRes = await callApi(first.switch_line_path.replace('/api/v1', ''), fetchText);
    assert.equal(switchedRes.status, 200);
    const switched = await switchedRes.json();
    assert.equal(switched.id, expectedAltId);
    assert.equal(switched.episode.name, '第1期下', 'warm cache switch must preserve exact variety episode name');
    assert.equal(idsCalls, 0, 'warm cache switch must not issue ids= request');
  }

  // 3) Non-excluded play?id=...&fallback_title=... still fetches params.id first
  catalog.clearCache();
  catalog.useSources(['ysgc', 'ffzy'], []);
  {
    let ownIdsCalled = 0;
    const ownItem = {
      vod_id: '501',
      vod_name: '直播剧',
      vod_year: '2024',
      type_name: '国产剧',
      vod_play_from: 'm3u8',
      vod_play_url: '第1集$https://cdn.example/501/1.m3u8'
    };
    const fetchText = async url => {
      if (url.includes('ids=501')) {
        ownIdsCalled++;
        return { url, body: JSON.stringify({ list: [ownItem] }) };
      }
      return { url, body: PLAYLIST };
    };
    const res = await callApi('/play?id=ysgc:501&index=1&fallback_title=%E7%9B%B4%E6%92%AD%E5%89%A7', fetchText);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).id, 'ysgc:501');
    assert.equal(ownIdsCalled, 1, 'non-excluded id must still fetch params.id');
  }
});

// ---------------------------------------------------------------------------
// V20b: server-api/catalog.mjs writeCache = !bypassCache avoids LRU pollution
//       during 30-minute probeSourceTiers / refreshSources
// ---------------------------------------------------------------------------
test('v1.9.8 V20b: probeSourceTiers and bypassCache queries default writeCache=false and never evict user LRU cache', async t => {
  catalog.clearCache();
  t.after(() => {
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
    catalog.clearCache();
  });

  const makeRow = (id, name, padding = '') => ({
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '国产剧',
    vod_content: padding,
    vod_play_from: 'm3u8',
    vod_play_url: `第01集$https://cdn.example/${id}/1.m3u8`
  });

  // 1) Fill all 60 slots of the user LRU cache with real user queries
  const userFetches = new Map();
  const userFetcher = async url => {
    const wd = new URL(url).searchParams.get('wd');
    userFetches.set(wd, (userFetches.get(wd) || 0) + 1);
    return { url, body: JSON.stringify({ list: [makeRow(1, wd)] }) };
  };
  for (let i = 0; i < 60; i++) {
    await catalog.querySource('ysgc', { wd: `用户热搜${i}` }, userFetcher);
  }
  assert.equal(userFetches.size, 60);

  // 2) Run probeSourceTiers / refreshSources across ALL sites with large payloads (~400 KiB each)
  const bigPadding = 'x'.repeat(200_000);
  let probeCalls = 0;
  const probeFetcher = async url => {
    probeCalls++;
    return { url, body: JSON.stringify({ list: [makeRow(999, '庆余年', bigPadding)] }) };
  };
  const found = await refreshSources(probeFetcher);
  assert.ok(found.length >= 10, `expected >= 10 probed sites, got ${found.length}`);
  assert.equal(probeCalls, Object.keys(SITES).length);

  // 3) All 60 real user cache entries MUST still be warm (0 network re-fetches, 0 evictions!)
  for (let i = 0; i < 60; i++) {
    await catalog.querySource('ysgc', { wd: `用户热搜${i}` }, userFetcher);
    assert.equal(userFetches.get(`用户热搜${i}`), 1, `user cache entry 用户热搜${i} must not be evicted by probeSourceTiers`);
  }

  // 4) Probed "庆余年" entry was NOT written to cache -> normal querySource must hit network
  let qynHits = 0;
  const qynFetcher = async url => {
    qynHits++;
    return { url, body: JSON.stringify({ list: [makeRow(777, '庆余年')] }) };
  };
  await catalog.querySource('ffzy', { wd: '庆余年' }, qynFetcher);
  assert.equal(qynHits, 1, 'probeSourceTiers must not populate cache for 庆余年');

  // 5) Explicit bypassCache: true defaults writeCache=false (does not overwrite cached value);
  //    explicit { bypassCache: true, writeCache: true } updates cache
  let version = 1;
  const versionedFetcher = async url => ({
    url,
    body: JSON.stringify({ list: [makeRow(version, `测试片v${version}`)] })
  });
  catalog.clearCache();
  const v1 = await catalog.querySource('ysgc', { wd: '版本测试' }, versionedFetcher);
  assert.equal(v1[0].vod_name, '测试片v1');

  version = 2;
  const bypassedNoWrite = await catalog.querySource('ysgc', { wd: '版本测试' }, versionedFetcher, undefined, { bypassCache: true });
  assert.equal(bypassedNoWrite[0].vod_name, '测试片v2');
  const stillCachedV1 = await catalog.querySource('ysgc', { wd: '版本测试' }, versionedFetcher);
  assert.equal(stillCachedV1[0].vod_name, '测试片v1', 'bypassCache: true alone must not overwrite cache');

  version = 3;
  await catalog.querySource('ysgc', { wd: '版本测试' }, versionedFetcher, undefined, { bypassCache: true, writeCache: true });
  const updatedCacheV3 = await catalog.querySource('ysgc', { wd: '版本测试' }, versionedFetcher);
  assert.equal(updatedCacheV3[0].vod_name, '测试片v3', 'explicit writeCache: true updates cache');
});

// ---------------------------------------------------------------------------
// V20c: applyBaselineSecurityHeaders helper & standalone.mjs full integration
// ---------------------------------------------------------------------------
test('v1.9.8 V20c: applyBaselineSecurityHeaders works across Headers/ServerResponse/plain objects and standalone.mjs applies full baseline headers', async t => {
  // 1) Unit tests for applyBaselineSecurityHeaders
  // Plain object with lowercase duplicates + isHttps + includeNoStore
  const obj = applyBaselineSecurityHeaders(
    { 'x-content-type-options': 'wrong', 'cache-control': 'public, max-age=60', 'X-Custom': '1' },
    { isHttps: true, includeNoStore: true }
  );
  assert.equal(obj['X-Content-Type-Options'], 'nosniff');
  assert.equal(obj['x-content-type-options'], undefined);
  assert.equal(obj['X-Frame-Options'], 'DENY');
  assert.equal(obj['Referrer-Policy'], 'no-referrer');
  assert.equal(obj['Permissions-Policy'], PERMISSIONS_POLICY);
  assert.equal(obj['Strict-Transport-Security'], HSTS_HEADER);
  assert.equal(obj['Cache-Control'], 'no-store');
  assert.equal(obj['cache-control'], undefined);
  assert.equal(obj['X-Custom'], '1');

  // Web Headers with HTTP & custom frameOptions (Stage 3 reuse contract)
  const webHeaders = applyBaselineSecurityHeaders(new Headers(), { isHttps: false, frameOptions: 'SAMEORIGIN' });
  assert.equal(webHeaders.get('x-content-type-options'), 'nosniff');
  assert.equal(webHeaders.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(webHeaders.get('referrer-policy'), 'no-referrer');
  assert.equal(webHeaders.get('permissions-policy'), PERMISSIONS_POLICY);
  assert.equal(webHeaders.get('strict-transport-security'), null);
  assert.equal(webHeaders.get('cache-control'), null);

  // Node ServerResponse-like setHeader target
  const recorded = {};
  const fakeRes = { setHeader(k, v) { recorded[k.toLowerCase()] = v; } };
  applyBaselineSecurityHeaders(fakeRes, { isHttps: true, includeNoStore: false });
  assert.equal(recorded['x-content-type-options'], 'nosniff');
  assert.equal(recorded['x-frame-options'], 'DENY');
  assert.equal(recorded['referrer-policy'], 'no-referrer');
  assert.equal(recorded['permissions-policy'], PERMISSIONS_POLICY);
  assert.equal(recorded['strict-transport-security'], HSTS_HEADER);
  assert.equal(recorded['cache-control'], undefined);

  // 2) standalone.mjs E2E security headers across all routes (HTTP vs HTTPS via X-Forwarded-Proto)
  const apiKey = 'v198-standalone-key-0123456789abcdef';
  const standalone = createStandaloneServer({
    apiKey,
    corsOrigin: 'https://client.example',
    fetcher: async () => ({ body: JSON.stringify({ list: [] }), url: 'https://cdn.example' })
  });
  await new Promise(resolve => standalone.listen(0, '127.0.0.1', resolve));
  t.after(() => { standalone.closeAllConnections?.(); standalone.close(); });
  const port = standalone.address().port;

  const assertBaselineHeaders = (headers, { expectHttps = false, expectedCacheControl = null } = {}, label = '') => {
    assert.equal(headers['x-content-type-options'], 'nosniff', `${label}: nosniff`);
    assert.equal(headers['x-frame-options'], 'DENY', `${label}: X-Frame-Options DENY`);
    assert.equal(headers['referrer-policy'], 'no-referrer', `${label}: Referrer-Policy`);
    assert.equal(headers['permissions-policy'], PERMISSIONS_POLICY, `${label}: Permissions-Policy`);
    if (expectHttps) {
      assert.equal(headers['strict-transport-security'], HSTS_HEADER, `${label}: HSTS on HTTPS`);
    } else {
      assert.equal(headers['strict-transport-security'], undefined, `${label}: no HSTS on HTTP`);
    }
    if (expectedCacheControl !== null) {
      assert.equal(headers['cache-control'], expectedCacheControl, `${label}: Cache-Control`);
    }
  };

  // HTTP & HTTPS (Tailscale Serve loopback X-Forwarded-Proto: https) across routes
  for (const [protoLabel, extraHeaders, expectHttps] of [
    ['HTTP', {}, false],
    ['HTTPS', { 'X-Forwarded-Proto': 'https' }, true]
  ]) {
    const api200 = await rawHttpRequest({
      port,
      path: '/api/v1',
      headers: { Authorization: `Bearer ${apiKey}`, ...extraHeaders }
    });
    assert.equal(api200.status, 200);
    assertBaselineHeaders(api200.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} /api/v1 200`);

    const api401 = await rawHttpRequest({
      port,
      path: '/api/v1/search?q=test',
      headers: extraHeaders
    });
    assert.equal(api401.status, 401);
    assertBaselineHeaders(api401.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} /api/v1 401`);

    const apiOpt = await rawHttpRequest({
      port,
      method: 'OPTIONS',
      path: '/api/v1/search',
      headers: extraHeaders
    });
    assert.equal(apiOpt.status, 204);
    assertBaselineHeaders(apiOpt.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} OPTIONS 204`);

    const api405 = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/v1/search',
      headers: { Authorization: `Bearer ${apiKey}`, ...extraHeaders }
    });
    assert.equal(api405.status, 405);
    assertBaselineHeaders(api405.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} POST 405`);

    const apiTrace405 = await rawHttpRequest({
      port,
      method: 'TRACE',
      path: '/api/v1/search',
      headers: extraHeaders
    });
    assert.equal(apiTrace405.status, 405);
    assertBaselineHeaders(apiTrace405.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} TRACE 405`);

    const adFilterGet = await rawHttpRequest({
      port,
      path: '/js/hls-ad-filter.js',
      headers: extraHeaders
    });
    assert.equal(adFilterGet.status, 200);
    assertBaselineHeaders(adFilterGet.headers, { expectHttps, expectedCacheControl: 'no-cache' }, `${protoLabel} /js/hls-ad-filter.js`);

    const notFound = await rawHttpRequest({
      port,
      path: '/does-not-exist',
      headers: extraHeaders
    });
    assert.equal(notFound.status, 404);
    assertBaselineHeaders(notFound.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} 404`);

    const badUrl = await rawHttpRequest({
      port,
      path: '//evil.example/foo',
      headers: extraHeaders
    });
    assert.equal(badUrl.status, 400);
    assertBaselineHeaders(badUrl.headers, { expectHttps, expectedCacheControl: 'no-store' }, `${protoLabel} 400`);
  }

  // trustProxy: 'never' refuses spoofed X-Forwarded-Proto: https
  const untrusted = createStandaloneServer({ apiKey, trustProxy: 'never' });
  await new Promise(resolve => untrusted.listen(0, '127.0.0.1', resolve));
  t.after(() => { untrusted.closeAllConnections?.(); untrusted.close(); });
  const untrustedRes = await rawHttpRequest({
    port: untrusted.address().port,
    path: '/missing',
    headers: { 'X-Forwarded-Proto': 'https' }
  });
  assert.equal(untrustedRes.status, 404);
  assertBaselineHeaders(untrustedRes.headers, { expectHttps: false, expectedCacheControl: 'no-store' }, 'trustProxy=never');

  // 3) Workers zero node:* import redline check
  for (const relPath of [
    'server-api/proxy-headers.mjs',
    'server-api/api.mjs',
    'server-api/catalog.mjs'
  ]) {
    const src = await readProjectFile(relPath);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${relPath} must never import node:*`);
  }
});
