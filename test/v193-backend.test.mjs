import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  resolvePasswordHash
} from '../server-api/auth.mjs';
import {
  buildProxyCacheControl,
  isLikelyApiUrl,
  isUpstreamAuthStatus,
  normalizePrivateCacheControl,
  resolveKvCacheTtl
} from '../server-api/proxy-headers.mjs';
import * as catalog from '../server-api/catalog.mjs';
import { handleApi } from '../server-api/api.mjs';
import { SITES } from '../server-api/shared.mjs';
import { onRequest as cfMiddleware } from '../functions/_middleware.js';
import { onRequest as cfProxy } from '../functions/proxy/[[path]].js';
import { onRequest as cfApiV1, onRequestOptions as cfApiV1Options } from '../functions/api/v1/[[path]].js';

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
      PASSWORD: 'v193-test-password',
      SESSION_SECRET: 'v193-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, ...(await waitForServer(child)) };
}

async function loginCookie(port, password = 'v193-test-password', extraHeaders = {}) {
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

async function makeCfCookie(password = 'cf-v193-pw', sessionSecret = 'cf-v193-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

// ---------------------------------------------------------------------------
// 1. [P0 #128.1] Upstream 401/407 must map to 502 on both Node and CF (incl. ?probe=1)
// ---------------------------------------------------------------------------
test('v1.9.3 #128.1 maps upstream 401/407 to 502 on Node /proxy/ and CF /proxy/ (regular, HEAD, and ?probe=1)', async t => {
  // 1a) Node server.mjs E2E
  const upstreamHits = { 401: 0, 407: 0, 404: 0 };
  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/u401') {
      upstreamHits[401]++;
      res.writeHead(401, {
        'Content-Type': 'text/html',
        'WWW-Authenticate': 'Bearer realm="upstream"'
      });
      res.end(req.method === 'HEAD' ? undefined : 'upstream unauthorized');
      return;
    }
    if (pathname === '/u407') {
      upstreamHits[407]++;
      res.writeHead(407, {
        'Content-Type': 'text/plain',
        'Proxy-Authenticate': 'Basic realm="upstream-proxy"'
      });
      res.end(req.method === 'HEAD' ? undefined : 'upstream proxy auth required');
      return;
    }
    if (pathname === '/u404') {
      upstreamHits[404]++;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port } = await startNodeServer(t, {
    MAX_RETRIES: '2',
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
  });
  const { cookie } = await loginCookie(port);

  // Unauthenticated client still gets 401
  const unauthRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/u401')}`
  });
  assert.equal(unauthRes.status, 401);

  // Regular GET, HEAD, and ?probe=1 on upstream 401 & 407 must map to 502 with no-store & stripped auth headers
  for (const code of [401, 407]) {
    const target = encodeURIComponent(`http://mock.upstream.test/u${code}`);
    const getRes = await rawHttpRequest({ port, path: `/proxy/${target}`, headers: { Cookie: cookie } });
    assert.equal(getRes.status, 502, `Node GET upstream ${code} must map to 502`);
    assert.equal(getRes.headers['cache-control'], 'no-store');
    assert.equal(getRes.headers['www-authenticate'], undefined);
    assert.equal(getRes.headers['proxy-authenticate'], undefined);

    const headRes = await rawHttpRequest({ port, method: 'HEAD', path: `/proxy/${target}`, headers: { Cookie: cookie } });
    assert.equal(headRes.status, 502, `Node HEAD upstream ${code} must map to 502`);
    assert.equal(headRes.body, '');

    const probeRes = await rawHttpRequest({
      port,
      path: `/proxy/${target}?probe=1`,
      headers: { Cookie: cookie, Range: 'bytes=0-1023' }
    });
    assert.equal(probeRes.status, 502, `Node ?probe=1 upstream ${code} must map to 502`);
    assert.equal(probeRes.headers['cache-control'], 'no-store');
  }
  // 401/407 must not trigger 5xx retries (3 requests each: GET, HEAD, probe)
  assert.equal(upstreamHits[401], 3);
  assert.equal(upstreamHits[407], 3);

  // Non-auth 4xx (404) continues passing through cleanly
  const r404 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/u404')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(r404.status, 404);

  // 1b) Cloudflare Pages functions/proxy/[[path]].js (regular, HEAD, and ?probe=1)
  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'cf-v193-pw', SESSION_SECRET: 'cf-v193-secret' };
  const origFetch = globalThis.fetch;
  try {
    for (const code of [401, 407]) {
      let cancelledCount = 0;
      globalThis.fetch = async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('auth required'));
          },
          cancel() {
            cancelledCount++;
          }
        });
        return new Response(stream, {
          status: code,
          headers: {
            'Content-Type': 'text/plain',
            'WWW-Authenticate': 'Bearer',
            'Proxy-Authenticate': 'Basic'
          }
        });
      };

      const target = encodeURIComponent(`https://cdn.example/protected-${code}.ts`);

      const cfGet = await cfProxy({
        request: new Request(`https://tv.example/proxy/${target}`, { headers: { Cookie: cfCookie } }),
        env: cfEnv
      });
      assert.equal(cfGet.status, 502, `CF GET upstream ${code} must map to 502`);
      assert.equal(cfGet.headers.get('cache-control'), 'no-store');
      assert.equal(cfGet.headers.get('www-authenticate'), null);
      assert.equal(cfGet.headers.get('proxy-authenticate'), null);

      const cfProbeGet = await cfProxy({
        request: new Request(`https://tv.example/proxy/${target}?probe=1`, {
          headers: { Cookie: cfCookie, Range: 'bytes=0-1023' }
        }),
        env: cfEnv
      });
      assert.equal(cfProbeGet.status, 502, `CF ?probe=1 GET upstream ${code} must map to 502`);
      assert.equal(cfProbeGet.headers.get('cache-control'), 'no-store');

      const cfProbeHead = await cfProxy({
        request: new Request(`https://tv.example/proxy/${target}?probe=1`, {
          method: 'HEAD',
          headers: { Cookie: cfCookie, Range: 'bytes=0-1023' }
        }),
        env: cfEnv
      });
      assert.equal(cfProbeHead.status, 502, `CF ?probe=1 HEAD upstream ${code} must map to 502`);
      assert.equal(await cfProbeHead.text(), '');

      assert.equal(cancelledCount, 3, `CF upstream ${code} streams must be cancelled cleanly`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 2. [P0 #128.3] Shared proxy-headers helpers + CF /proxy/ cache & KV policy
// ---------------------------------------------------------------------------
test('v1.9.3 #128.3 enforces isLikelyApiUrl no-store/no-KV, respects upstream Cache-Control, and caps M3U8 <= 60s', async () => {
  // 2a) Shared helpers in server-api/proxy-headers.mjs
  assert.equal(isUpstreamAuthStatus(401), true);
  assert.equal(isUpstreamAuthStatus(407), true);
  assert.equal(isUpstreamAuthStatus(403), false);

  assert.equal(isLikelyApiUrl('https://cj.lziapi.com/api.php/provide/vod/?ac=videolist&wd=test'), true);
  assert.equal(isLikelyApiUrl('https://api.yzzy-api.com/inc/apijson.php?ac=detail&ids=1'), true);
  assert.equal(isLikelyApiUrl('https://api.xinlangapi.com/xinlangapi.php/provide/vod/?wd=a'), true);
  assert.equal(isLikelyApiUrl('https://custom.example/vod.php?ac=videolist&wd=a'), true);
  assert.equal(isLikelyApiUrl('https://cdn.example/hls/master.m3u8'), false);
  assert.equal(isLikelyApiUrl('https://img.example/poster.jpg'), false);

  assert.equal(normalizePrivateCacheControl('public, max-age=3600', 'private, no-cache', { maxAgeCap: 60 }), 'private, max-age=60');
  assert.equal(normalizePrivateCacheControl('public, max-age=20', 'private, no-cache', { maxAgeCap: 60 }), 'private, max-age=20');
  assert.equal(normalizePrivateCacheControl('no-store, max-age=600', 'private, max-age=60', { maxAgeCap: 60 }), 'no-store');
  assert.equal(normalizePrivateCacheControl('public, no-cache', 'private, max-age=60', { maxAgeCap: 60 }), 'private, no-cache');
  assert.equal(buildProxyCacheControl('public, max-age=3600', { contentType: 'text/html', finalUrl: 'https://cj.lziapi.com/api.php/provide/vod/' }), 'no-store');
  assert.equal(resolveKvCacheTtl('public, max-age=30', { maxTtl: 86400, minTtl: 60 }), 0);
  assert.equal(resolveKvCacheTtl('public, max-age=300', { maxTtl: 86400, minTtl: 60 }), 300);
  assert.equal(resolveKvCacheTtl('public, max-age=300', { maxTtl: 60, minTtl: 60 }), 60);
  assert.equal(resolveKvCacheTtl('no-cache', { maxTtl: 86400, minTtl: 60 }), 0);
  assert.equal(resolveKvCacheTtl('no-store', { maxTtl: 86400, minTtl: 60 }), 0);

  // 2b) Cloudflare Pages proxy cache & KV behavior
  const cfCookie = await makeCfCookie();
  const kvStore = new Map();
  const kvPuts = [];
  const mockKv = {
    get: async k => kvStore.get(k) ?? null,
    put: async (k, v, opts) => {
      kvStore.set(k, v);
      kvPuts.push({ k, v, opts });
    }
  };
  const pending = [];
  const waitUntil = p => pending.push(p);
  const env = { PASSWORD: 'cf-v193-pw', SESSION_SECRET: 'cf-v193-secret', LIBRETV_PROXY_KV: mockKv };

  const origFetch = globalThis.fetch;
  try {
    // MacCMS text/html API URL (direct & redirected) -> Cache-Control: no-store and 0 KV writes
    globalThis.fetch = async url => {
      const target = String(url);
      if (target === 'https://short.example/go') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cj.lziapi.com/api.php/provide/vod/?ac=videolist&wd=matrix' }
        });
      }
      return new Response('{"list":[]}', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=3600'
        }
      });
    };

    for (const apiTarget of [
      'https://cj.lziapi.com/api.php/provide/vod/?ac=videolist&wd=matrix',
      'https://short.example/go'
    ]) {
      const res = await cfProxy({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(apiTarget)}`, { headers: { Cookie: cfCookie } }),
        env,
        waitUntil
      });
      await Promise.all(pending.splice(0));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store', `${apiTarget} must force no-store`);
    }
    assert.equal(kvPuts.length, 0, 'API responses must never be written to KV');

    // Non-API non-M3U8 responses: stream directly (no KV buffering) while still respecting upstream Cache-Control
    const nonApiCases = [
      { url: 'https://cdn.example/a-nostore.txt', cc: 'no-store', expectCc: 'no-store', expectKv: false },
      { url: 'https://cdn.example/a-nocache.txt', cc: 'public, no-cache', expectCc: 'private, no-cache', expectKv: false },
      { url: 'https://cdn.example/a-short.txt', cc: 'public, max-age=30', expectCc: 'private, max-age=30', expectKv: false },
      { url: 'https://cdn.example/a-none.txt', cc: null, expectCc: 'private, no-cache', expectKv: false },
      { url: 'https://cdn.example/a-300.txt', cc: 'public, max-age=300', expectCc: 'private, max-age=300', expectKv: false }
    ];

    for (const tc of nonApiCases) {
      const prevPutCount = kvPuts.length;
      globalThis.fetch = async () => new Response('hello', {
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
          ...(tc.cc !== null ? { 'Cache-Control': tc.cc } : {})
        }
      });
      const res = await cfProxy({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(tc.url)}`, { headers: { Cookie: cfCookie } }),
        env: { ...env, CACHE_TTL: '10' },
        waitUntil
      });
      await Promise.all(pending.splice(0));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), tc.expectCc, `${tc.url} Cache-Control mismatch`);
      assert.equal(await res.text(), 'hello');
      assert.equal(kvPuts.length, prevPutCount, `${tc.url} non-M3U8 passthrough must not write to KV`);
    }

    // Non-M3U8 KV entries are never cached or served (only M3U8 is KV-cached); cached M3U8 preserves capped private max-age
    const { sha256Hex } = await import('../server-api/auth.mjs');
    kvStore.set(`proxy_raw:${await sha256Hex('https://cdn.example/a-300.txt')}`, JSON.stringify({
      body: 'stale-non-m3u8',
      finalUrl: 'https://cdn.example/a-300.txt',
      cacheControl: 'public, max-age=300',
      headers: JSON.stringify({ 'content-type': 'text/plain' })
    }));
    let upstreamHitOnNonM3u8 = 0;
    globalThis.fetch = async () => {
      upstreamHitOnNonM3u8++;
      return new Response('fresh', { status: 200, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=300' } });
    };
    const nonM3u8Bypass = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a-300.txt')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    assert.equal(upstreamHitOnNonM3u8, 1);
    assert.equal(await nonM3u8Bypass.text(), 'fresh');
    assert.equal(nonM3u8Bypass.headers.get('cache-control'), 'private, max-age=300');

    kvStore.set(`proxy_raw:${await sha256Hex('https://cdn.example/cached-list.m3u8')}`, JSON.stringify({
      body: '#EXTM3U\n#EXTINF:5,\nseg.ts\n',
      finalUrl: 'https://cdn.example/cached-list.m3u8',
      cacheControl: 'public, max-age=300',
      headers: JSON.stringify({ 'content-type': 'application/vnd.apple.mpegurl' })
    }));
    let upstreamHitOnCachedM3u8 = 0;
    globalThis.fetch = async () => { upstreamHitOnCachedM3u8++; return new Response('fresh'); };
    const cachedM3u8 = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/cached-list.m3u8')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    assert.equal(upstreamHitOnCachedM3u8, 0);
    assert.equal(cachedM3u8.headers.get('cache-control'), 'private, max-age=60');

    // M3U8 cases: cap <= 60s (response & KV TTL), respect no-store / no-cache / short max-age
    const m3u8Cases = [
      { url: 'https://cdn.example/m-long.m3u8', cc: 'public, max-age=3600', expectCc: 'private, max-age=60', expectKv: true, expectTtl: 60 },
      { url: 'https://cdn.example/m-short.m3u8', cc: 'public, max-age=15', expectCc: 'private, max-age=15', expectKv: false },
      { url: 'https://cdn.example/m-nostore.m3u8', cc: 'no-store', expectCc: 'no-store', expectKv: false },
      { url: 'https://cdn.example/m-nocache.m3u8', cc: 'no-cache', expectCc: 'private, no-cache', expectKv: false }
    ];
    for (const tc of m3u8Cases) {
      const prevPutCount = kvPuts.length;
      globalThis.fetch = async () => new Response('#EXTM3U\n#EXTINF:5,\nseg.ts\n', {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': tc.cc
        }
      });
      const res = await cfProxy({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(tc.url)}`, { headers: { Cookie: cfCookie } }),
        env,
        waitUntil
      });
      await Promise.all(pending.splice(0));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), tc.expectCc, `${tc.url} Cache-Control mismatch`);
      if (tc.expectKv) {
        assert.equal(kvPuts.length, prevPutCount + 1);
        assert.equal(kvPuts.at(-1).opts.expirationTtl, tc.expectTtl);
      } else {
        assert.equal(kvPuts.length, prevPutCount, `${tc.url} must skip KV`);
      }
    }

    // Master M3U8 -> variant M3U8 (ABR passthrough): both master and followed variant cap Cache-Control & KV TTL at 60s,
    // and no-store variant emits no-store without writing to KV
    kvPuts.length = 0;
    kvStore.clear();
    globalThis.fetch = async url => {
      if (String(url).endsWith('/master-long.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvar-long.m3u8\n', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, max-age=7200' }
        });
      }
      return new Response('#EXTM3U\n#EXTINF:5,\ns1.ts\n', {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, max-age=3600' }
      });
    };
    const masterLong = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/master-long.m3u8')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    await Promise.all(pending.splice(0));
    assert.equal(masterLong.status, 200);
    assert.equal(masterLong.headers.get('cache-control'), 'private, max-age=60');
    assert.ok((await masterLong.text()).includes('/proxy/https%3A%2F%2Fcdn.example%2Fvar-long.m3u8'));
    assert.equal(kvPuts.length, 1);

    const variantLong = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/var-long.m3u8')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    await Promise.all(pending.splice(0));
    assert.equal(variantLong.status, 200);
    assert.equal(variantLong.headers.get('cache-control'), 'private, max-age=60');
    assert.equal(kvPuts.length, 2);
    assert.ok(kvPuts.every(entry => entry.opts.expirationTtl <= 60), 'both master and variant M3U8 KV TTLs must be <= 60s');

    kvPuts.length = 0;
    globalThis.fetch = async url => {
      if (String(url).endsWith('/master-nostore-var.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvar-nostore.m3u8\n', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'public, max-age=300' }
        });
      }
      return new Response('#EXTM3U\n#EXTINF:5,\ns1.ts\n', {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }
      });
    };
    const masterVarNoStore = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/master-nostore-var.m3u8')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    await Promise.all(pending.splice(0));
    assert.equal(masterVarNoStore.status, 200);
    assert.ok((await masterVarNoStore.text()).includes('/proxy/https%3A%2F%2Fcdn.example%2Fvar-nostore.m3u8'));
    kvPuts.length = 0;

    const varNoStore = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/var-nostore.m3u8')}`, { headers: { Cookie: cfCookie } }),
      env,
      waitUntil
    });
    await Promise.all(pending.splice(0));
    assert.equal(varNoStore.status, 200);
    assert.equal(varNoStore.headers.get('cache-control'), 'no-store');
    assert.equal(kvPuts.length, 0, 'no-store variant must not be cached in KV');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 3. [P1 #128.6] CF _middleware.js blocks unknown /api/* and /api/v1 sets full security headers
// ---------------------------------------------------------------------------
test('v1.9.3 #128.6 CF _middleware.js blocks unknown /api/* with 404 and /api/v1 enforces unified security headers', async () => {
  const blockedApiPaths = [
    '/api',
    '/api/',
    '/api/search',
    '/api/detail',
    '/api/special',
    '/api/foo',
    '/api/v2',
    '/api/auth2',
    '/api/v10',
    '/api/auth/../index.html',
    '/api/v1/%2e%2e/index.html'
  ];
  for (const blockedPath of blockedApiPaths) {
    let nextCalled = false;
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${blockedPath}`),
      env: { PASSWORD: 'pw' },
      next: async () => {
        nextCalled = true;
        return new Response('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' }
        });
      }
    });
    assert.equal(res.status, 404, `expected 404 for ${blockedPath}`);
    assert.equal(nextCalled, false, `next() must not be called for ${blockedPath}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.doesNotMatch(await res.text(), /\{\{PASSWORD\}\}/);
  }

  for (const allowedPath of ['/api/auth', '/api/auth/status', '/api/auth/login', '/api/v1', '/api/v1/', '/api/v1/search']) {
    let nextCalled = false;
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${allowedPath}`),
      env: { PASSWORD: 'pw' },
      next: async () => {
        nextCalled = true;
        return new Response('ok', { status: 200 });
      }
    });
    assert.equal(nextCalled, true, `${allowedPath} must pass through to next()`);
    assert.equal(res.status, 200);
  }

  // functions/api/v1/[[path]].js security headers on GET (200 & 401) and OPTIONS (HTTPS & plain HTTP)
  const apiKey = 'v193-cf-api-key-0123456789';
  const httpsOk = await cfApiV1({
    request: new Request('https://tv.example/api/v1', { headers: { Authorization: `Bearer ${apiKey}` } }),
    env: { API_KEY: apiKey }
  });
  assert.equal(httpsOk.status, 200);
  assert.equal(httpsOk.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(httpsOk.headers.get('x-frame-options'), 'DENY');
  assert.equal(httpsOk.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(httpsOk.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(httpsOk.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  const httpsUnauth = await cfApiV1({
    request: new Request('https://tv.example/api/v1'),
    env: { API_KEY: apiKey }
  });
  assert.equal(httpsUnauth.status, 401);
  assert.equal(httpsUnauth.headers.get('x-frame-options'), 'DENY');
  assert.equal(httpsUnauth.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(httpsUnauth.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(httpsUnauth.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  const httpsOpt = await cfApiV1({
    request: new Request('https://tv.example/api/v1/search', { method: 'OPTIONS' }),
    env: { API_KEY: apiKey }
  });
  assert.equal(httpsOpt.status, 204);
  assert.equal(httpsOpt.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(httpsOpt.headers.get('x-frame-options'), 'DENY');
  assert.equal(httpsOpt.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(httpsOpt.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(httpsOpt.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  const directOptHttp = cfApiV1Options({
    request: new Request('http://tv.example/api/v1/search', { method: 'OPTIONS' }),
    env: { API_KEY: apiKey }
  });
  assert.equal(directOptHttp.status, 204);
  assert.equal(directOptHttp.headers.get('x-frame-options'), 'DENY');
  assert.equal(directOptHttp.headers.get('strict-transport-security'), null);

  const fwdHttps = await cfApiV1({
    request: new Request('http://tv.example/api/v1', {
      headers: { Authorization: `Bearer ${apiKey}`, 'X-Forwarded-Proto': 'https' }
    }),
    env: { API_KEY: apiKey }
  });
  assert.equal(fwdHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
});

// ---------------------------------------------------------------------------
// 4. [P1 #128.4] Node server.mjs sync stream binding (same-tick reset) & backpressure drain timeout
// ---------------------------------------------------------------------------
test('v1.9.3 #128.4 Node server.mjs survives immediate upstream reset after headers and enforces backpressure drain timeout', async t => {
  // 4a) Raw TCP proxy that resets immediately after sending 200 headers (0 body bytes), plus a fast large stream
  let resolveBigStreamClosed;
  const bigStreamClosedPromise = new Promise(resolve => { resolveBigStreamClosed = resolve; });
  let bigStreamClosed = false;
  const rawUpstreamServer = net.createServer(socket => {
    let reqBuf = '';
    socket.on('error', () => {});
    socket.on('data', chunk => {
      reqBuf += chunk.toString('utf8');
      if (!reqBuf.includes('\r\n\r\n')) return;
      const firstLine = reqBuf.split('\r\n')[0] || '';
      if (firstLine.includes('/instant-reset')) {
        // Send response headers declaring 4096 bytes and immediately RST/destroy without sending body
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4096\r\n\r\n');
        socket.resetAndDestroy?.();
        if (!socket.destroyed) socket.destroy();
        return;
      }
      if (firstLine.includes('/flood-stream')) {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n');
        const payload = Buffer.alloc(64 * 1024, 0x42);
        const frame = Buffer.concat([
          Buffer.from(`${payload.length.toString(16)}\r\n`),
          payload,
          Buffer.from('\r\n')
        ]);
        const pump = () => {
          if (socket.destroyed) return;
          while (socket.write(frame)) {
            // keep pushing until socket backpressures
          }
        };
        socket.on('drain', pump);
        socket.on('close', () => {
          bigStreamClosed = true;
          resolveBigStreamClosed(Date.now());
        });
        pump();
        return;
      }
      socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok');
    });
  });
  await new Promise(resolve => rawUpstreamServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { rawUpstreamServer.close(); });

  const { port } = await startNodeServer(t, {
    PROXY_IDLE_TIMEOUT: '250',
    PROXY_MAX_BYTES: String(128 * 1024 * 1024),
    HTTP_PROXY: `http://127.0.0.1:${rawUpstreamServer.address().port}`
  });
  const { cookie } = await loginCookie(port);

  // Instant upstream reset after headers -> clean 502 promptly, server stays healthy
  const resetStart = Date.now();
  const resetRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/instant-reset')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(resetRes.status, 502, 'immediate upstream abort after headers must return 502');
  assert.ok(Date.now() - resetStart < 1500, 'immediate upstream abort must not hang');

  // Server must remain alive after upstream reset
  const aliveRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/healthy')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(aliveRes.status, 200);
  assert.equal(aliveRes.body, 'ok');

  // Slow/paused client triggers downstream backpressure -> drain timeout destroys upstream & downstream promptly
  const bpStart = Date.now();
  const client = net.connect(port, '127.0.0.1', () => {
    const target = `/proxy/${encodeURIComponent('http://mock.upstream.test/flood-stream')}`;
    client.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`);
  });
  t.after(() => { if (!client.destroyed) client.destroy(); });
  client.on('error', () => {});
  let paused = false;
  client.on('data', () => {
    if (!paused) {
      paused = true;
      client.pause();
    }
  });

  // Upstream flood socket must close while client is still paused (proving bounded drain timer fired)
  let bpWatchdog;
  const closedAt = await Promise.race([
    bigStreamClosedPromise,
    new Promise((_, reject) => {
      bpWatchdog = setTimeout(() => reject(new Error('backpressure drain timeout did not tear down upstream within 3000ms')), 3000);
      bpWatchdog.unref?.();
    })
  ]).finally(() => clearTimeout(bpWatchdog));
  const elapsed = closedAt - bpStart;
  assert.equal(bigStreamClosed, true);
  assert.ok(elapsed >= 180 && elapsed < 3000, `expected bounded backpressure teardown (~250ms), got ${elapsed}ms`);

  // Resuming the paused client must observe immediate EOF/close because server.mjs already destroyed res
  const clientClosed = await new Promise((resolve, reject) => {
    if (client.destroyed) return resolve(true);
    const watchdog = setTimeout(() => reject(new Error('downstream socket was not closed after backpressure timeout')), 1500);
    const finish = () => {
      clearTimeout(watchdog);
      resolve(true);
    };
    client.once('close', finish);
    client.once('end', finish);
    client.resume();
  });
  assert.equal(clientClosed, true);
});

// ---------------------------------------------------------------------------
// 5. [P1 #128.9] STEALTH_MODE /api/auth/status contract + TRUST_PROXY CIDR/IP/private + config docs
// ---------------------------------------------------------------------------
test('v1.9.3 #128.9 exposes stealth:true only when authenticated in STEALTH_MODE, supports CIDR/IP TRUST_PROXY, and documents Docker env', async t => {
  // 5a) STEALTH_MODE=1 status contract: omit stealth when unauthenticated, include stealth:true when authenticated
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '1' });
    const unauth = await rawHttpRequest({ port, path: '/api/auth/status' });
    assert.equal(unauth.status, 200);
    const unauthJson = JSON.parse(unauth.body);
    assert.deepEqual(unauthJson, { configured: true, authenticated: false });
    assert.equal(Object.hasOwn(unauthJson, 'stealth'), false, 'unauthenticated status must never leak stealth field');

    const { cookie } = await loginCookie(port);
    const auth = await rawHttpRequest({ port, path: '/api/auth/status', headers: { Cookie: cookie } });
    assert.equal(auth.status, 200);
    assert.deepEqual(JSON.parse(auth.body), { configured: true, authenticated: true, stealth: true });
  }

  // 5b) Non-stealth server omits stealth even when authenticated
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '0' });
    const { cookie } = await loginCookie(port);
    const auth = await rawHttpRequest({ port, path: '/api/auth/status', headers: { Cookie: cookie } });
    const authJson = JSON.parse(auth.body);
    assert.deepEqual(authJson, { configured: true, authenticated: true });
    assert.equal(Object.hasOwn(authJson, 'stealth'), false);
  }

  // 5c) TRUST_PROXY CIDR list excluding 127.0.0.1 rejects forwarded headers from loopback
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: '172.16.0.0/12', COOKIE_SECURE: 'auto' });
    const { cookie, setCookie } = await loginCookie(port, 'v193-test-password', {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'tv.example.com'
    });
    assert.doesNotMatch(setCookie, /;\s*Secure$/, 'untrusted peer must not trigger Secure via X-Forwarded-Proto');
    const logoutBlocked = await rawHttpRequest({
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
    assert.equal(logoutBlocked.status, 403, 'untrusted proxy causes expected origin mismatch (http vs https)');
  }

  // 5d) TRUST_PROXY=private (and explicit CIDR containing loopback) honors forwarded HTTPS + Origin + multi-hop XFF
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'private', COOKIE_SECURE: 'auto' });
    const { cookie, setCookie } = await loginCookie(port, 'v193-test-password', {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'tv.example.com'
    });
    assert.match(setCookie, /;\s*Secure$/, 'trusted private proxy must honor X-Forwarded-Proto: https');

    const logoutOk = await rawHttpRequest({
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
    assert.equal(logoutOk.status, 200, 'trusted private proxy must allow HTTPS reverse-proxy logout');
    assert.match(String(logoutOk.headers['set-cookie'] || ''), /libretv_session=;.*Max-Age=0; Secure$/);

    // Multi-hop XFF skipping trusted private hop (172.17.0.2) isolates brute-force buckets per real client IP
    for (let i = 0; i < 15; i++) {
      const bad = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10, 172.17.0.2' },
        body: JSON.stringify({ password: 'wrong' })
      });
      assert.equal(bad.status, 401);
    }
    const lockedUserA = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10, 172.17.0.2' },
      body: JSON.stringify({ password: 'v193-test-password' })
    });
    assert.equal(lockedUserA.status, 429, 'user A (203.0.113.10) must be rate-limited');

    const okUserB = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11, 172.17.0.2' },
      body: JSON.stringify({ password: 'v193-test-password' })
    });
    assert.equal(okUserB.status, 200, 'user B (203.0.113.11) behind same 172.17.0.2 proxy must not share bucket');
  }

  // 5e) Invalid TRUST_PROXY fails closed (never trusts X-Forwarded-Proto)
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'not-a-valid-ip', COOKIE_SECURE: 'auto' });
    const home = await rawHttpRequest({ port, path: '/', headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(home.headers['strict-transport-security'], undefined);
  }

  // 5f) .env.example & docker-compose.yml sync
  const envExample = await readProjectFile('.env.example');
  const dockerCompose = await readProjectFile('docker-compose.yml');
  assert.match(envExample, /^PROXY_IDLE_TIMEOUT=60000$/m);
  assert.match(envExample, /^TRUST_PROXY=/m);
  assert.match(envExample, /^COOKIE_SECURE=auto$/m);
  assert.match(dockerCompose, /TRUST_PROXY/);
  assert.match(dockerCompose, /COOKIE_SECURE/);
});

// ---------------------------------------------------------------------------
// 6. [P1 #128.7] /api/v1 backup tier fallback (unplayable/kind/year/excluded) & 502 propagation
// ---------------------------------------------------------------------------
test('v1.9.3 #128.7 /api/v1 queries snapshot.then when primary has no usable candidates and propagates 502 on switch_line_path', async t => {
  const KEY = 'v193-api-test-key-0123456789';
  const PLAYLIST = '#EXTM3U\n#EXTINF:6,\n0001.ts\n#EXT-X-ENDLIST';
  const makeItem = (id, name, extra = {}) => ({
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '国产剧',
    vod_play_from: 'm3u8',
    vod_play_url: `第01集$https://cdn.example/${id}/1.m3u8`,
    ...extra
  });

  t.after(() => {
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
    catalog.clearCache();
  });

  const callApi = (apiPath, fetchText) => handleApi(
    new Request(`https://site.example/api/v1${apiPath}`, { headers: { Authorization: `Bearer ${KEY}` } }),
    { apiKey: KEY, fetchText }
  );

  // 6a) Primary only has share-page-only item (0 playable episodes) -> falls back to snapshot.then
  catalog.clearCache();
  catalog.useSources(['ysgc'], ['lzcaiji']);
  {
    const rows = {
      ysgc: [makeItem(1, '暗潮', { vod_play_url: '正片$https://share.example/watch/1' })],
      lzcaiji: [makeItem(2, '暗潮')]
    };
    const fetchText = async url => {
      const code = Object.keys(SITES).find(s => url.startsWith(`${SITES[s].api}?`));
      if (!code) return { body: PLAYLIST, url };
      return { body: JSON.stringify({ list: rows[code] || [] }), url };
    };
    const res = await callApi('/search?q=%E6%9A%97%E6%BD%AE', fetchText);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.results[0].id, 'lzcaiji:2');
  }

  // 6b) Primary only has mismatched year/kind -> falls back to snapshot.then
  catalog.clearCache();
  catalog.useSources(['ysgc'], ['lzcaiji']);
  {
    const rows = {
      ysgc: [makeItem(1, '新世界', { vod_year: '2013', type_name: '动作片' })],
      lzcaiji: [makeItem(2, '新世界', { vod_year: '2020', type_name: '国产剧' })]
    };
    const fetchText = async url => {
      const code = Object.keys(SITES).find(s => url.startsWith(`${SITES[s].api}?`));
      if (!code) return { body: PLAYLIST, url };
      return { body: JSON.stringify({ list: rows[code] || [] }), url };
    };
    const searchRes = await callApi('/search?q=%E6%96%B0%E4%B8%96%E7%95%8C&year=2020&kind=%E5%89%A7%E9%9B%86', fetchText);
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.total, 1);
    assert.equal(searchBody.results[0].id, 'lzcaiji:2');

    const playRes = await callApi('/play?title=%E6%96%B0%E4%B8%96%E7%95%8C&year=2020&kind=%E5%89%A7%E9%9B%86', fetchText);
    assert.equal(playRes.status, 200);
    assert.equal((await playRes.json()).id, 'lzcaiji:2');
  }

  // 6c) Primary only has excluded line -> switch_line_path and title+exclude fall back to snapshot.then
  catalog.clearCache();
  catalog.useSources(['ysgc'], ['lzcaiji']);
  {
    const rows = {
      ysgc: [makeItem(1, '极夜', { type_name: '动作片', vod_play_url: 'HD$https://cdn.example/1/index.m3u8' })],
      lzcaiji: [makeItem(9, '极夜', { type_name: '动作片', vod_play_url: 'HD$https://cdn.example/9/index.m3u8' })]
    };
    const fetchText = async url => {
      const code = Object.keys(SITES).find(s => url.startsWith(`${SITES[s].api}?`));
      if (!code) return { body: PLAYLIST, url };
      const q = new URL(url).searchParams;
      const list = (rows[code] || []).filter(item => q.has('ids') ? String(item.vod_id) === q.get('ids') : item.vod_name.includes(q.get('wd')));
      return { body: JSON.stringify({ list }), url };
    };

    const first = await callApi('/play?title=%E6%9E%81%E5%A4%9C', fetchText);
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.id, 'ysgc:1');

    // Switch via switch_line_path (id=ysgc:1&exclude=ysgc:1) must discover lzcaiji:9 in snapshot.then
    const switched = await callApi(firstBody.switch_line_path.replace('/api/v1', ''), fetchText);
    assert.equal(switched.status, 200);
    assert.equal((await switched.json()).id, 'lzcaiji:9');

    // Direct play?title=...&exclude=ysgc:1 also falls back to snapshot.then
    const byTitle = await callApi('/play?title=%E6%9E%81%E5%A4%9C&exclude=ysgc:1', fetchText);
    assert.equal(byTitle.status, 200);
    assert.equal((await byTitle.json()).id, 'lzcaiji:9');
  }

  // 6d) Line switch (excluded.has(params.id)) propagates 502 upstream_unavailable when all search sources are down
  catalog.clearCache();
  catalog.useSources(['ysgc'], ['lzcaiji']);
  {
    const ownItem = makeItem(1, '断网测试', { type_name: '动作片', vod_play_url: 'HD$https://cdn.example/1/index.m3u8' });
    const fetchText = async url => {
      const q = new URL(url).searchParams;
      if (q.get('ids') === '1') {
        return { body: JSON.stringify({ list: [ownItem] }), url };
      }
      throw new Error('ECONNREFUSED');
    };
    const res = await callApi('/play?id=ysgc:1&index=1&exclude=ysgc:1', fetchText);
    assert.equal(res.status, 502, 'switch_line_path must propagate 502 instead of disguising as 404 no_more_lines');
    const body = await res.json();
    assert.equal(body.error.code, 'upstream_unavailable');
  }
});
