import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { handleApi } from '../server-api/api.mjs';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  resolvePasswordHash,
  sha256Hex
} from '../server-api/auth.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  parseMasterVariants,
  pickHighestBandwidthVariant,
  pickVariant
} from '../server-api/hls-rewrite.mjs';
import { onRequest as cfMiddleware } from '../functions/_middleware.js';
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
      PASSWORD: 'v197-test-password',
      SESSION_SECRET: 'v197-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, ...(await waitForServer(child)) };
}

async function loginCookie(port, password = 'v197-test-password', extraHeaders = {}) {
  const res = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ password })
  });
  assert.equal(res.status, 200, `login failed: HTTP ${res.status} ${res.body}`);
  const rawSetCookie = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : (res.headers['set-cookie'] || '');
  return { cookie: rawSetCookie.split(';')[0], setCookie: rawSetCookie };
}

async function makeCfCookie(password = 'cf-v197-pw', sessionSecret = 'cf-v197-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function createTrackedAbortSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  let activeAbortListeners = 0;
  let totalAdds = 0;
  let totalRemoves = 0;
  signal.addEventListener = (type, listener, options) => {
    if (type === 'abort') {
      activeAbortListeners++;
      totalAdds++;
    }
    return origAdd(type, listener, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    if (type === 'abort') {
      activeAbortListeners = Math.max(0, activeAbortListeners - 1);
      totalRemoves++;
    }
    return origRemove(type, listener, options);
  };
  return {
    controller,
    signal,
    getStats: () => ({ activeAbortListeners, totalAdds, totalRemoves })
  };
}

// ---------------------------------------------------------------------------
// V12: CF _middleware.js blocks /favicon.ico and SPA HTML fallback on static paths
// ---------------------------------------------------------------------------
test('v1.9.7 V12: CF _middleware.js removes /favicon.ico and rejects SPA HTML fallback on missing static paths with 404', async () => {
  // 1) /favicon.ico is rejected before calling next()
  for (const method of ['GET', 'HEAD']) {
    let nextCalled = false;
    const res = await cfMiddleware({
      request: new Request('https://tv.example/favicon.ico', { method }),
      env: { PASSWORD: 'secret' },
      next: async () => {
        nextCalled = true;
        return new Response('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }
    });
    assert.equal(nextCalled, false, `${method} /favicon.ico must not invoke next()`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    if (method === 'HEAD') {
      assert.equal(res.body, null);
    } else {
      assert.equal(await res.text(), 'Not Found');
    }
  }

  // 2) Missing static paths under allowed prefixes whose SPA fallback returns 200 text/html are cancelled & converted to 404
  for (const missingPath of ['/js/missing.js', '/css/missing.css', '/libs/missing.min.js', '/image/missing.png', '/download/missing.apk']) {
    let bodyCancelled = false;
    const fallbackStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>'));
        controller.close();
      },
      cancel() {
        bodyCancelled = true;
      }
    });
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${missingPath}`),
      env: { PASSWORD: 'secret' },
      next: async () => new Response(fallbackStream, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
      })
    });
    assert.equal(res.status, 404, `${missingPath} SPA HTML fallback must become 404`);
    assert.equal(bodyCancelled, true, `${missingPath} fallback response body must be cancelled`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    const text = await res.text();
    assert.equal(text, 'Not Found');
    assert.ok(!text.includes('{{PASSWORD}}'));
  }

  // 3) Real static JS and pure static HTML still pass through normally
  const realJs = await cfMiddleware({
    request: new Request('https://tv.example/js/config.js'),
    env: { PASSWORD: 'secret' },
    next: async () => new Response('const x = 1;', {
      status: 200,
      headers: { 'Content-Type': 'application/javascript; charset=utf-8' }
    })
  });
  assert.equal(realJs.status, 200);
  assert.equal(await realJs.text(), 'const x = 1;');
});

// ---------------------------------------------------------------------------
// V13 + V17: CF /proxy/ ReadableStream prefix sniffing, 502 mapping, KV catch, cleanup()
// ---------------------------------------------------------------------------
test('v1.9.7 V13+V17: CF /proxy/ sniffs M3U8 via inspectM3u8Prefix, preserves raw binary bytes, maps probe/recursion errors to 502, narrows KV catch, and runs cleanup()', async t => {
  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'cf-v197-pw', SESSION_SECRET: 'cf-v197-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  // V13a) Extensionless M3U8 with application/octet-stream (streamed byte-by-byte with UTF-8 BOM + spaces) is detected & rewritten
  globalThis.fetch = async () => {
    const raw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('  #EXTM3U\r\n#EXTINF:6,\r\nseg1.ts\r\n')
    ]);
    let idx = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (idx >= raw.length) {
          controller.close();
          return;
        }
        controller.enqueue(raw.subarray(idx, idx + 2));
        idx += 2;
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' }
    });
  };
  const sniffedM3u8 = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/live/stream-no-ext')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(sniffedM3u8.status, 200);
  assert.equal(sniffedM3u8.headers.get('content-type'), 'application/vnd.apple.mpegurl; charset=utf-8');
  const rewritten = await sniffedM3u8.text();
  assert.ok(rewritten.includes('/proxy/https%3A%2F%2Fcdn.example%2Flive%2Fseg1.ts'), `expected rewritten segment URI, got:\n${rewritten}`);

  // V13b) Extensionless TS segment with text/plain or missing Content-Type preserves exact binary bytes (no TextDecoder corruption)
  const rawTsBytes = new Uint8Array([0x47, 0x40, 0x00, 0xff, 0xfe, 0x80, 0x90]);
  for (const contentType of ['text/plain', '']) {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(rawTsBytes.subarray(0, 3));
        controller.enqueue(rawTsBytes.subarray(3));
        controller.close();
      }
    }), {
      status: 200,
      headers: contentType ? { 'Content-Type': contentType } : {}
    });
    const tsRes = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/seg/chunk-99')}`, {
        headers: { Cookie: cfCookie }
      }),
      env: cfEnv
    });
    assert.equal(tsRes.status, 200);
    const outBytes = new Uint8Array(await tsRes.arrayBuffer());
    assert.deepEqual(Array.from(outBytes), Array.from(rawTsBytes), `raw TS bytes must survive intact for Content-Type="${contentType}"`);
  }

  // V13c) Multi-chunk binary starting with leading spaces followed by invalid UTF-8 bytes concatenates prefix + tail intact
  const paddedBin = new Uint8Array([0x20, 0x20, 0x0a, 0xff, 0xfe, 0x80, 0x90, 0xde, 0xad]);
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(paddedBin.subarray(0, 2)); // need_more
      controller.enqueue(paddedBin.subarray(2, 5)); // turns 'no'
      controller.enqueue(paddedBin.subarray(5));    // remaining tail
      controller.close();
    }
  }), {
    status: 200,
    headers: { 'Content-Type': 'text/plain' }
  });
  const paddedRes = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/seg/padded')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(paddedRes.status, 200);
  assert.deepEqual(Array.from(new Uint8Array(await paddedRes.arrayBuffer())), Array.from(paddedBin));

  // V13d) Sniffed M3U8 > 2 MiB with application/octet-stream still enforces 413 and cancels upstream reader
  let oversizeCancelled = false;
  globalThis.fetch = async () => {
    let count = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (count === 0) {
          controller.enqueue(new TextEncoder().encode('#EXTM3U\n' + 'a'.repeat(512 * 1024)));
        } else if (count < 6) {
          controller.enqueue(new TextEncoder().encode('a'.repeat(512 * 1024)));
        } else {
          controller.close();
        }
        count++;
      },
      cancel() { oversizeCancelled = true; }
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  };
  const oversizeM3u8 = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/live/giant')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(oversizeM3u8.status, 413);
  assert.equal(oversizeCancelled, true);

  // V17a) ?probe=1 safeFetch network/timeout error maps to 502 (not 500), SSRF redirect still maps to 403
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  const probeErr = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/probe.ts')}?probe=1`, {
      headers: { Cookie: cfCookie, Range: 'bytes=0-1023' }
    }),
    env: cfEnv
  });
  assert.equal(probeErr.status, 502, '?probe=1 fetch failure must map to 502, never 500');

  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/secret' } });
  const probeSsrf = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/probe-ssrf')}?probe=1`, {
      headers: { Cookie: cfCookie, Range: 'bytes=0-1023' }
    }),
    env: cfEnv
  });
  assert.equal(probeSsrf.status, 403);

  // V17b) Self-referencing master playlist never recurses server-side (single fetch, rewrites URI to /proxy/ directly)
  let loopFetches = 0;
  globalThis.fetch = async () => {
    loopFetches++;
    return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nnext.m3u8\n', {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
    });
  };
  const recRes = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/loop/master.m3u8')}`, {
      headers: { Cookie: cfCookie }
    }),
    env: cfEnv
  });
  assert.equal(recRes.status, 200, 'non-recursive ABR rewrite handles self-referencing master safely in one hop');
  assert.equal(loopFetches, 1, 'master playlist rewrite must not recursively fetch sub-playlists');
  assert.ok((await recRes.text()).includes('/proxy/https%3A%2F%2Fcdn.example%2Floop%2Fnext.m3u8'));

  // V17c) KV hit serves rewritten master with zero upstream fetches and rejects poisoned M3U8 KV entry as 502 without falling back
  const masterUrl = 'https://cdn.example/kv-master/index.m3u8';
  const kvKey = `proxy_raw:${await sha256Hex(masterUrl)}`;
  const kvMap = new Map([[kvKey, JSON.stringify({
    body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nvariant.m3u8\n',
    finalUrl: masterUrl,
    cacheControl: 'public, max-age=60',
    headers: JSON.stringify({ 'content-type': 'application/vnd.apple.mpegurl' })
  })]]);
  const kv = { get: async k => kvMap.get(k) ?? null, put: async () => {} };
  let masterFetches = 0;
  globalThis.fetch = async () => {
    masterFetches++;
    return new Response('should not fetch', { status: 503 });
  };
  const kvHitOk = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent(masterUrl)}`, {
      headers: { Cookie: cfCookie }
    }),
    env: { ...cfEnv, LIBRETV_PROXY_KV: kv }
  });
  assert.equal(kvHitOk.status, 200);
  assert.ok((await kvHitOk.text()).includes('/proxy/https%3A%2F%2Fcdn.example%2Fkv-master%2Fvariant.m3u8'));
  assert.equal(masterFetches, 0, 'KV hit must rewrite master directly without calling upstream');

  kvMap.set(kvKey, JSON.stringify({
    body: '<html>not a playlist</html>',
    finalUrl: masterUrl,
    cacheControl: 'public, max-age=60',
    headers: JSON.stringify({ 'content-type': 'application/vnd.apple.mpegurl' })
  }));
  const kvHitErr = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent(masterUrl)}`, {
      headers: { Cookie: cfCookie }
    }),
    env: { ...cfEnv, LIBRETV_PROXY_KV: kv }
  });
  assert.equal(kvHitErr.status, 502, 'invalid cached M3U8 payload must return 502 without falling through');
  assert.equal(masterFetches, 0, 'KV hit error must not re-fetch upstream');

  // Corrupt JSON in KV still falls back gracefully to upstream fetch
  kvMap.set(kvKey, '{broken-json');
  globalThis.fetch = async () => new Response('#EXTM3U\n#EXTINF:5,\nok.ts\n', {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
  });
  const kvBadJson = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent(masterUrl)}`, {
      headers: { Cookie: cfCookie }
    }),
    env: { ...cfEnv, LIBRETV_PROXY_KV: kv }
  });
  assert.equal(kvBadJson.status, 200);
  assert.match(await kvBadJson.text(), /ok\.ts/);

  // V17d) Streaming branches (prefix passthrough, Range passthrough, ?probe=1 complete & cancel) all invoke cleanup() and remove request.signal abort listeners
  const makeTrackedReq = (reqUrl, headers = {}) => {
    const tracked = createTrackedAbortSignal();
    const req = new Request(reqUrl, { headers: { Cookie: cfCookie, ...headers } });
    Object.defineProperty(req, 'signal', { value: tracked.signal });
    return { req, tracked };
  };

  // Case 1: prefix passthrough read to completion
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0x00, 0x01, 0x02]));
      controller.enqueue(new Uint8Array([0x03, 0x04]));
      controller.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  {
    const { req, tracked } = makeTrackedReq(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/bin-complete')}`);
    const res = await cfProxy({ request: req, env: cfEnv });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 5);
    assert.ok(tracked.getStats().totalAdds >= 1);
    assert.equal(tracked.getStats().activeAbortListeners, 0, 'passthrough completion must remove abort listener');
  }

  // Case 2: prefix passthrough cancelled mid-stream
  let upstreamCancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0x47, 0x40, 0x00]));
    },
    pull() {
      return new Promise(() => {});
    },
    cancel() { upstreamCancelled = true; }
  }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  {
    const { req, tracked } = makeTrackedReq(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/bin-cancel')}`);
    const res = await cfProxy({ request: req, env: cfEnv });
    await res.body.cancel();
    assert.equal(upstreamCancelled, true);
    assert.equal(tracked.getStats().activeAbortListeners, 0, 'passthrough cancel must remove abort listener');
  }

  // Case 3: Range passthrough read to completion
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      controller.close();
    }
  }), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/100' } });
  {
    const { req, tracked } = makeTrackedReq(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/video.mp4')}`, { Range: 'bytes=0-3' });
    const res = await cfProxy({ request: req, env: cfEnv });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 4);
    assert.equal(tracked.getStats().activeAbortListeners, 0, 'Range stream completion must remove abort listener');
  }

  // Case 4: ?probe=1 truncated at 2 MiB & cancelled mid-stream
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      const piece = new Uint8Array(1024 * 1024);
      controller.enqueue(piece);
      controller.enqueue(piece);
      controller.enqueue(piece);
      controller.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  {
    const { req, tracked } = makeTrackedReq(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/probe-cap')}?probe=1`, { Range: 'bytes=0-2097151' });
    const res = await cfProxy({ request: req, env: cfEnv });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 2 * 1024 * 1024);
    assert.equal(tracked.getStats().activeAbortListeners, 0, '?probe=1 2 MiB cap must remove abort listener');
  }
  {
    const { req, tracked } = makeTrackedReq(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/probe-cancel')}?probe=1`, { Range: 'bytes=0-2097151' });
    const res = await cfProxy({ request: req, env: cfEnv });
    await res.body.cancel();
    assert.equal(tracked.getStats().activeAbortListeners, 0, '?probe=1 cancel must remove abort listener');
  }
});

// ---------------------------------------------------------------------------
// V14: Node /proxy/ clamps open-ended / oversized single Range to <= 16 MiB window
// ---------------------------------------------------------------------------
test('v1.9.7 V14: Node /proxy/ rewrites open-ended & oversized Range to bounded window for large MP4s while keeping 413 on non-Range oversize', async t => {
  const totalSize = 100 * 1024; // 100 KiB simulated > maxBytes MP4
  const fullMp4 = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fullMp4[i] = i & 0xff;

  const seenRanges = [];
  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    const rangeHeader = req.headers.range || '';
    seenRanges.push({ pathname, range: rangeHeader });

    if (pathname === '/big.mp4') {
      if (!rangeHeader) {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(totalSize)
        });
        res.end(fullMp4);
        return;
      }
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      assert.ok(m, `unexpected upstream Range: ${rangeHeader}`);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
      const slice = fullMp4.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(slice.length)
      });
      res.end(slice);
      return;
    }
    if (pathname === '/default-window.mp4') {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : start + 15;
      const body = Buffer.from('0123456789abcdef');
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/500000000`,
        'Content-Length': String(body.length)
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });
  const proxyUrl = `http://127.0.0.1:${mockProxy.address().port}`;

  // 1) Small PROXY_MAX_BYTES=32768 (32 KiB) against 100 KiB MP4: open-ended Range streams in 32 KiB 206 chunks; non-Range returns 413
  {
    const { port } = await startNodeServer(t, {
      PROXY_MAX_BYTES: '32768',
      HTTP_PROXY: proxyUrl
    });
    const { cookie } = await loginCookie(port);

    // Open-ended Range: bytes=0- -> rewritten to bytes=0-32767 -> 206 with exact 32 KiB chunk
    const chunk1 = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/big.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=0-' }
    });
    assert.equal(chunk1.status, 206);
    assert.equal(seenRanges.at(-1).range, 'bytes=0-32767');
    assert.equal(chunk1.headers['content-range'], `bytes 0-32767/${totalSize}`);
    assert.equal(chunk1.headers['content-length'], '32768');
    assert.deepEqual(chunk1.buffer, fullMp4.subarray(0, 32768));

    // Continuation Range: bytes=32768- -> bytes=32768-65535
    const chunk2 = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/big.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=32768-' }
    });
    assert.equal(chunk2.status, 206);
    assert.equal(seenRanges.at(-1).range, 'bytes=32768-65535');
    assert.deepEqual(chunk2.buffer, fullMp4.subarray(32768, 65536));

    // Oversized closed Range: bytes=0-99999 -> clamped to bytes=0-32767
    const clampedClosed = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/big.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=0-99999' }
    });
    assert.equal(clampedClosed.status, 206);
    assert.equal(seenRanges.at(-1).range, 'bytes=0-32767');
    assert.deepEqual(clampedClosed.buffer, fullMp4.subarray(0, 32768));

    // Small closed Range within window stays verbatim
    const smallRange = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/big.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=10-25' }
    });
    assert.equal(smallRange.status, 206);
    assert.equal(seenRanges.at(-1).range, 'bytes=10-25');
    assert.deepEqual(smallRange.buffer, fullMp4.subarray(10, 26));

    // Non-Range request for > PROXY_MAX_BYTES still returns 413
    const nonRangeOversize = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/big.mp4')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(nonRangeOversize.status, 413);
  }

  // 2) Default PROXY_MAX_BYTES (50 MiB): open-ended Range clamps to 16 MiB window (bytes=0-16777215)
  {
    const { port } = await startNodeServer(t, { HTTP_PROXY: proxyUrl });
    const { cookie } = await loginCookie(port);

    const openDefault = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/default-window.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=0-' }
    });
    assert.equal(openDefault.status, 206);
    assert.equal(seenRanges.at(-1).range, `bytes=0-${16 * 1024 * 1024 - 1}`);

    const bigClosedDefault = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent('http://video.upstream.test/default-window.mp4')}`,
      headers: { Cookie: cookie, Range: 'bytes=1048576-99999999' }
    });
    assert.equal(bigClosedDefault.status, 206);
    assert.equal(seenRanges.at(-1).range, `bytes=1048576-${1048576 + 16 * 1024 * 1024 - 1}`);
  }
});

// ---------------------------------------------------------------------------
// V15: PRE_RENDERED_PAGES no-store/no-Last-Modified + serveStaticFile encoding-safe IMS
// ---------------------------------------------------------------------------
test('v1.9.7 V15: PRE_RENDERED_PAGES emit no-store without Last-Modified/ETag and serveStaticFile blocks bare If-Modified-Since on compressed encodings', async t => {
  const { port } = await startNodeServer(t);

  // 1) All pre-rendered entry HTML routes emit Cache-Control: no-store, no Last-Modified, no ETag, and never return 304 on IMS/INM
  for (const pagePath of ['/', '/index.html', '/player.html', '/diagnostics.html', '/s=matrix']) {
    const res = await rawHttpRequest({
      port,
      path: pagePath,
      headers: {
        'Accept-Encoding': 'br',
        'If-Modified-Since': 'Wed, 31 Dec 2099 23:59:59 GMT',
        'If-None-Match': '*'
      }
    });
    assert.equal(res.status, 200, `${pagePath} must never return stale 304`);
    assert.equal(res.headers['cache-control'], 'no-store', `${pagePath} must emit Cache-Control: no-store`);
    assert.equal(res.headers['last-modified'], undefined, `${pagePath} must not emit Last-Modified`);
    assert.equal(res.headers.etag, undefined, `${pagePath} must not emit ETag`);
    assert.equal(res.headers['content-encoding'], 'br');
    assert.equal(res.headers.vary, 'Accept-Encoding');
    assert.match(res.headers['content-security-policy'] || '', /default-src 'self'/);
    assert.match(zlib.brotliDecompressSync(res.buffer).toString('utf8'), /PASSWORD_PROTECTED = true/);
  }

  // 2) serveStaticFile: bare If-Modified-Since must NOT return 304 when br/gzip encoding is negotiated
  const plainAsset = await rawHttpRequest({ port, path: '/libs/hls.min.js' });
  assert.equal(plainAsset.status, 200);
  assert.ok(plainAsset.headers['last-modified']);

  // Uncompressed request with If-Modified-Since -> 304 still allowed
  const plainIms = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js',
    headers: { 'If-Modified-Since': plainAsset.headers['last-modified'] }
  });
  assert.equal(plainIms.status, 304);

  // Compressed request (br & gzip) with ONLY If-Modified-Since -> must return 200 with encoded representation, NOT mismatched 304
  for (const enc of ['br', 'gzip']) {
    const compIms = await rawHttpRequest({
      port,
      path: '/libs/hls.min.js',
      headers: {
        'Accept-Encoding': enc,
        'If-Modified-Since': 'Wed, 31 Dec 2099 23:59:59 GMT'
      }
    });
    assert.equal(compIms.status, 200, `${enc} request with bare If-Modified-Since must not return 304`);
    assert.equal(compIms.headers['content-encoding'], enc);
    assert.match(compIms.headers.etag || '', new RegExp(`-${enc}"$`));

    // Matching encoding-suffixed If-None-Match -> 304
    const compInm = await rawHttpRequest({
      port,
      path: '/libs/hls.min.js',
      headers: {
        'Accept-Encoding': enc,
        'If-None-Match': compIms.headers.etag
      }
    });
    assert.equal(compInm.status, 304, `${enc} request with matching -${enc} ETag must return 304`);

    // Plain ETag + If-Modified-Since on compressed request -> 200 (never 304)
    const compWrongEtag = await rawHttpRequest({
      port,
      path: '/libs/hls.min.js',
      headers: {
        'Accept-Encoding': enc,
        'If-None-Match': plainAsset.headers.etag,
        'If-Modified-Since': 'Wed, 31 Dec 2099 23:59:59 GMT'
      }
    });
    assert.equal(compWrongEtag.status, 200, `${enc} request with plain ETag + IMS must return 200`);
    assert.equal(compWrongEtag.headers['content-encoding'], enc);
  }
});

// ---------------------------------------------------------------------------
// V16: STEALTH_MODE fingerprint hardening, loopback multi-hop XFF + net.isIP, Host-first Origin
// ---------------------------------------------------------------------------
test('v1.9.7 V16: STEALTH_MODE hides logout Set-Cookie & unauth /proxy/ non-GET/HEAD, TRUST_PROXY=auto skips loopback hops with net.isIP, and Host beats forged X-Forwarded-Host', async t => {
  // 1) STEALTH_MODE=1 without CORS_ORIGIN
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '1', CORS_ORIGIN: '' });

    // Unauthenticated POST /api/auth/logout without libretv_session cookie -> 200 with NO Set-Cookie
    const stealthLogoutNoCookie = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: 'other_cookie=abc' }
    });
    assert.equal(stealthLogoutNoCookie.status, 200);
    assert.equal(stealthLogoutNoCookie.headers['set-cookie'], undefined, 'STEALTH_MODE=1 logout without session cookie must not leak libretv_session');

    // Unauthenticated non-GET/HEAD on /proxy/* -> 404 Not Found (no 204/405/Allow)
    for (const method of ['OPTIONS', 'POST', 'PUT', 'DELETE']) {
      const r = await rawHttpRequest({
        port,
        method,
        path: `/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`
      });
      assert.equal(r.status, 404, `STEALTH_MODE=1 unauth ${method} /proxy/* must return 404`);
      assert.equal(r.body, 'Not Found');
      assert.equal(r.headers.allow, undefined);
      assert.equal(r.headers['cache-control'], 'no-store');
    }

    // Authenticated user gets 204/405 on /proxy/* and clearing Set-Cookie on logout
    const { cookie } = await loginCookie(port);
    const authOpt = await rawHttpRequest({
      port,
      method: 'OPTIONS',
      path: `/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(authOpt.status, 204);
    const authPost = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
      headers: { Cookie: cookie }
    });
    assert.equal(authPost.status, 405);

    const stealthLogoutWithCookie = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: cookie }
    });
    assert.equal(stealthLogoutWithCookie.status, 200);
    assert.match(String(stealthLogoutWithCookie.headers['set-cookie'] || ''), /libretv_session=;.*Max-Age=0/);
  }

  // 2) STEALTH_MODE=1 WITH CORS_ORIGIN still serves OPTIONS preflight 204 without cookie
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '1', CORS_ORIGIN: 'https://player.example' });
    const corsOpt = await rawHttpRequest({
      port,
      method: 'OPTIONS',
      path: `/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`
    });
    assert.equal(corsOpt.status, 204);
    assert.equal(corsOpt.headers['access-control-allow-origin'], 'https://player.example');
  }

  // 3) Default TRUST_PROXY=auto (loopback): right-to-left loopback skipping, net.isIP validation, and Host-first Origin
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'auto' });

    // Double-hop loopback XFF: attacker 203.0.113.10 fails 15 times -> locked; innocent 198.51.100.99 still logs in!
    for (let i = 0; i < 15; i++) {
      const bad = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10, 127.0.0.1' },
        body: JSON.stringify({ password: 'wrong' })
      });
      assert.equal(bad.status, 401);
    }
    const attackerBlocked = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '[::ffff:203.0.113.10], [::1]' },
      body: JSON.stringify({ password: 'v197-test-password' })
    });
    assert.equal(attackerBlocked.status, 429, 'same attacker IP across IPv4-mapped/IPv6 loopback hops must share bucket');

    const innocentOk = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99, 127.0.0.1' },
      body: JSON.stringify({ password: 'v197-test-password' })
    });
    assert.equal(innocentOk.status, 200, 'innocent user behind double-hop loopback proxy must not share bucket with attacker');
    const cookie = String(innocentOk.headers['set-cookie'] || '').split(';')[0];

    // Forged non-IP XFF strings cannot evade rate limit (fall back to socket remoteAddress 127.0.0.1)
    for (let i = 0; i < 15; i++) {
      const bad = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `garbage-ip-${i}, 127.0.0.1` },
        body: JSON.stringify({ password: 'wrong' })
      });
      assert.equal(bad.status, 401);
    }
    const garbageBlocked = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': 'garbage-ip-999, 127.0.0.1' },
      body: JSON.stringify({ password: 'v197-test-password' })
    });
    assert.equal(garbageBlocked.status, 429, 'invalid non-IP XFF values must fall back to socket remoteAddress');

    // Host header takes priority over forged X-Forwarded-Host under default TRUST_PROXY=auto
    const forgedXfh = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Host: 'tv.example.com',
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.example',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(forgedXfh.status, 403, 'forged X-Forwarded-Host must not override Host under default TRUST_PROXY=auto');

    const legitimateHost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Host: 'tv.example.com',
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.example',
        Origin: 'https://tv.example.com',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(legitimateHost.status, 200, 'legitimate Host origin must succeed even if forged X-Forwarded-Host is present');
  }

  // 4) Explicit TRUST_PROXY=private: real Host still beats forged X-Forwarded-Host, while internal Host falls back to XFH
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'private' });
    const { cookie } = await loginCookie(port);

    const forgedOverRealHost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Host: 'tv.example.com',
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.example',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(forgedOverRealHost.status, 403, 'real Host must beat forged X-Forwarded-Host even with TRUST_PROXY=private');

    const internalHostFallback = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'tv.example.com',
        Origin: 'https://tv.example.com',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(internalHostFallback.status, 200, 'internal loopback Host under explicit TRUST_PROXY=private still falls back to X-Forwarded-Host');
  }
});

// ---------------------------------------------------------------------------
// V18: api.mjs episode=latest excludes before max-episode benchmark + parseMasterVariants whitespace
// ---------------------------------------------------------------------------
test('v1.9.7 V18: /api/v1/play episode=latest excludes before computing max episodes & parseMasterVariants allows whitespace after :/,', async t => {
  // 1) parseMasterVariants handles optional whitespace after : and , without matching AVERAGE-BANDWIDTH
  const spacedMaster = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF: AVERAGE-BANDWIDTH=9000000, BANDWIDTH=1280000, RESOLUTION=1920x1080',
    '1080p/index.m3u8',
    '#EXT-X-STREAM-INF:  RESOLUTION=1280x720,  BANDWIDTH=640000',
    '720p/index.m3u8'
  ].join('\n');
  const variants = parseMasterVariants(spacedMaster, 'https://cdn.example/v/master.m3u8');
  assert.deepEqual(variants, [
    { url: 'https://cdn.example/v/1080p/index.m3u8', height: 1080, bandwidth: 1280000 },
    { url: 'https://cdn.example/v/720p/index.m3u8', height: 720, bandwidth: 640000 }
  ]);
  assert.equal(pickVariant(variants, 720)?.url, 'https://cdn.example/v/720p/index.m3u8');
  assert.equal(pickHighestBandwidthVariant(variants)?.url, 'https://cdn.example/v/1080p/index.m3u8');

  // 2) resolveLinesByTitle episode=latest excludes broken longer source before selecting latest benchmark
  catalog.clearCache();
  t.after(() => {
    catalog.clearCache();
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
  });
  catalog.useSources(['ffzy', 'bfzy'], []);

  const KEY = 'v197-api-test-key-0123456789';
  const brokenLonger = {
    vod_id: '100',
    vod_name: '测试剧',
    vod_year: '2025',
    type_name: '国产剧',
    vod_play_from: 'm3u8',
    vod_play_url: '第1集$https://broken.example/ep1.m3u8#第2集$https://broken.example/ep2.m3u8'
  };
  const healthyShorter = {
    vod_id: '200',
    vod_name: '测试剧',
    vod_year: '2025',
    type_name: '国产剧',
    vod_play_from: 'm3u8',
    vod_play_url: '第1集$https://healthy.example/ep1.m3u8'
  };

  const mockFetch = async url => {
    if (url.includes('ffzy') && url.includes('wd=')) {
      return { url, body: JSON.stringify({ list: [brokenLonger] }) };
    }
    if (url.includes('bfzy') && url.includes('wd=')) {
      return { url, body: JSON.stringify({ list: [healthyShorter] }) };
    }
    if (url === 'https://healthy.example/ep1.m3u8') {
      return { url, body: '#EXTM3U\n#EXTINF:10,\ns1.ts\n' };
    }
    throw new Error(`upstream fail: ${url}`);
  };

  const apiCall = pathAndQuery => handleApi(new Request(`https://tv.example${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${KEY}` }
  }), { apiKey: KEY, fetchText: mockFetch });

  // Excluding broken 2-episode ffzy:100 must select healthy 1-episode bfzy:200 instead of 404 no_more_lines
  const res = await apiCall('/api/v1/play?title=%E6%B5%8B%E8%AF%95%E5%89%A7&episode=latest&exclude=ffzy:100');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.id, 'bfzy:200');
  assert.equal(data.episode.index, 1);
  assert.equal(data.stream.verified, true);

  // Excluding ALL sources still returns 404 no_more_lines
  const allExcluded = await apiCall('/api/v1/play?title=%E6%B5%8B%E8%AF%95%E5%89%A7&episode=latest&exclude=ffzy:100,bfzy:200');
  assert.equal(allExcluded.status, 404);
  assert.equal((await allExcluded.json()).error.code, 'no_more_lines');

  // 3) Workers zero node:* import redline check
  for (const relPath of [
    'functions/_middleware.js',
    'functions/proxy/[[path]].js',
    'server-api/api.mjs',
    'server-api/hls-rewrite.mjs'
  ]) {
    const src = await readProjectFile(relPath);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${relPath} must never import node:*`);
  }
});
