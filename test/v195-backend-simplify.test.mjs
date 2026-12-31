import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  resolvePasswordHash
} from '../server-api/auth.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  createNodeApiV1Handler
} from '../server-api/node-api-adapter.mjs';
import { SITES } from '../server-api/shared.mjs';
import { createServer as createStandaloneServer, refreshSources } from '../server-api/standalone.mjs';
import {
  DEFAULT_WEB_USER_AGENT,
  fetchWebText,
  fetchWithSsrfRedirects
} from '../server-api/web-fetch.mjs';
import { onRequest as cfMiddleware } from '../functions/_middleware.js';
import { onRequest as cfAuth } from '../functions/api/auth/[[action]].js';
import { onRequest as cfProxy, onRequestOptions as cfProxyOptions } from '../functions/proxy/[[path]].js';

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

function rawConnectRequest(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    });
    let raw = '';
    sock.on('data', chunk => { raw += chunk.toString('utf8'); });
    sock.on('end', () => resolve(raw));
    sock.on('error', reject);
  });
}

async function startNodeServer(t, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: 'v195-test-password',
      SESSION_SECRET: 'v195-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, ...(await waitForServer(child)) };
}

async function loginCookie(port, password = 'v195-test-password') {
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

async function makeCfCookie(password = 'cf-v195-pw', sessionSecret = 'cf-v195-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

// ---------------------------------------------------------------------------
// 1. [简化 #128.12] Shared node-api-adapter, web-fetch, middleware & auth reuse
// ---------------------------------------------------------------------------
test('v1.9.5 #128.12 consolidates shared modules with zero node:* deps in Workers modules and aligns Node/Standalone adapters', async t => {
  // 1a) Structural zero-dep & deduplication invariants
  const webFetchSrc = await readProjectFile('server-api/web-fetch.mjs');
  const proxyHeadersSrc = await readProjectFile('server-api/proxy-headers.mjs');
  const httpUtilsSrc = await readProjectFile('server-api/http-utils.mjs');
  const middlewareSrc = await readProjectFile('functions/_middleware.js');
  const cfAuthSrc = await readProjectFile('functions/api/auth/[[action]].js');
  const cfApiV1Src = await readProjectFile('functions/api/v1/[[path]].js');
  const cfProxySrc = await readProjectFile('functions/proxy/[[path]].js');
  const serverSrc = await readProjectFile('server.mjs');
  const standaloneSrc = await readProjectFile('server-api/standalone.mjs');

  assert.doesNotMatch(webFetchSrc, /from\s+['"]node:/, 'server-api/web-fetch.mjs must have zero node:* imports');
  assert.doesNotMatch(proxyHeadersSrc, /from\s+['"]node:/, 'server-api/proxy-headers.mjs must have zero node:* imports');
  assert.doesNotMatch(httpUtilsSrc, /from\s+['"]node:/, 'server-api/http-utils.mjs must have zero node:* imports');

  assert.match(middlewareSrc, /from\s+['"]\.\.\/server-api\/proxy-headers\.mjs['"]/);
  assert.match(middlewareSrc, /from\s+['"]\.\.\/server-api\/http-utils\.mjs['"]/);
  assert.doesNotMatch(middlewareSrc, /function\s+isHttpsRequest\b/, '_middleware.js must not duplicate isHttpsRequest');
  assert.doesNotMatch(middlewareSrc, /const\s+HTML_CSP\s*=/, '_middleware.js must not duplicate HTML_CSP');

  assert.match(cfAuthSrc, /readBodyTextWithLimit/);
  assert.doesNotMatch(cfAuthSrc, /function\s+readBodyWithLimit\b/, 'CF auth must not duplicate readBodyWithLimit');

  assert.match(cfApiV1Src, /from\s+['"]\.\.\/\.\.\/\.\.\/server-api\/web-fetch\.mjs['"]/);
  assert.match(cfProxySrc, /from\s+['"]\.\.\/\.\.\/server-api\/web-fetch\.mjs['"]/);

  assert.match(serverSrc, /from\s+['"]\.\/server-api\/node-api-adapter\.mjs['"]/);
  assert.match(standaloneSrc, /from\s+['"]\.\/node-api-adapter\.mjs['"]/);
  assert.match(standaloneSrc, /realpathSync\(process\.argv\[1\]\)/, 'standalone.mjs must preserve realpathSync(process.argv[1]) entrypoint check');

  // 1b) Node server.mjs & standalone.mjs parity on OPTIONS Cache-Control, CONNECT JSON 405, and new Request fallback
  const apiKey = 'v195-adapter-key-0123456789abcdef';
  const { port: nodePort } = await startNodeServer(t, {
    API_KEY: apiKey,
    CORS_ORIGIN: 'https://client.example'
  });

  const standalone = createStandaloneServer({
    apiKey,
    corsOrigin: 'https://client.example',
    maxConcurrent: 1,
    fetcher: async () => ({ body: JSON.stringify({ list: [] }), url: 'https://cdn.example' })
  });
  await new Promise(resolve => standalone.listen(0, '127.0.0.1', resolve));
  t.after(() => { standalone.closeAllConnections?.(); standalone.close(); });
  const standalonePort = standalone.address().port;

  for (const [label, port] of [['server.mjs', nodePort], ['standalone.mjs', standalonePort]]) {
    const opt = await rawHttpRequest({ port, method: 'OPTIONS', path: '/api/v1/search' });
    assert.equal(opt.status, 204, `${label} OPTIONS /api/v1 status`);
    assert.equal(opt.headers['cache-control'], 'no-store', `${label} OPTIONS /api/v1 must emit Cache-Control: no-store`);
    assert.equal(opt.headers['x-content-type-options'], 'nosniff', `${label} OPTIONS nosniff`);
    assert.equal(opt.headers['access-control-allow-origin'], 'https://client.example', `${label} OPTIONS ACAO`);
    assert.equal(opt.headers.vary, 'Origin', `${label} OPTIONS Vary`);

    const rawConnect = await rawConnectRequest(port);
    const [headPart, bodyPart = ''] = rawConnect.split('\r\n\r\n');
    assert.match(headPart, /^HTTP\/1\.1 405 Method Not Allowed/i, `${label} CONNECT status`);
    assert.match(headPart, /^Cache-Control:\s*no-store$/im, `${label} CONNECT Cache-Control`);
    assert.match(headPart, /^X-Content-Type-Options:\s*nosniff$/im, `${label} CONNECT nosniff`);
    assert.match(headPart, /^Content-Type:\s*application\/json; charset=utf-8$/im, `${label} CONNECT JSON content-type`);
    const parsedConnect = JSON.parse(bodyPart);
    assert.equal(parsedConnect.error.code, 'method_not_allowed', `${label} CONNECT JSON error code`);
  }

  // new Request exception fallback (invalid/non-standard method) returns 405 JSON instead of 500
  const adapter = createNodeApiV1Handler({ apiKey, corsOrigin: 'https://client.example' });
  const mockReq = {
    method: 'INVALID METHOD',
    url: '/api/v1/search?q=test',
    headers: {},
    once() {},
    removeListener() {}
  };
  const captured = { headers: {}, statusCode: 0, body: '' };
  const mockRes = {
    writableEnded: false,
    destroyed: false,
    once() {},
    removeListener() {},
    setHeader(k, v) { captured.headers[k.toLowerCase()] = v; },
    hasHeader(k) { return Object.hasOwn(captured.headers, k.toLowerCase()); },
    removeHeader(k) { delete captured.headers[k.toLowerCase()]; },
    end(chunk) {
      if (chunk) captured.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.writableEnded = true;
    }
  };
  Object.defineProperty(mockRes, 'statusCode', {
    get: () => captured.statusCode,
    set: v => { captured.statusCode = v; }
  });
  await adapter(mockReq, mockRes);
  assert.equal(captured.statusCode, 405, 'new Request failure must fall back to 405');
  assert.equal(captured.headers.allow, 'GET');
  assert.equal(captured.headers['cache-control'], 'no-store');
  assert.equal(captured.headers['access-control-allow-origin'], 'https://client.example');
  assert.equal(JSON.parse(captured.body).error.code, 'method_not_allowed');

  // 1c) server-api/web-fetch.mjs clearTimeoutOnHeaders=true (long stream) vs false (whole-body anti-slowloris)
  assert.match(DEFAULT_WEB_USER_AGENT, /Chrome\/12[2-9]\./);

  // clearTimeoutOnHeaders: true keeps slow streaming body alive well past 40ms header timeout
  const longStreamRes = await fetchWithSsrfRedirects('https://cdn.example/video.ts', {
    timeout: 40,
    clearTimeoutOnHeaders: true,
    fetchImpl: async (_url, { signal }) => {
      const stream = new ReadableStream({
        async start(controller) {
          await new Promise(resolve => setTimeout(resolve, 90));
          assert.equal(signal.aborted, false, 'header timeout must be cleared once headers arrive');
          controller.enqueue(new TextEncoder().encode('stream-ok'));
          controller.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
  });
  try {
    assert.equal(await longStreamRes.response.text(), 'stream-ok');
  } finally {
    longStreamRes.cleanup();
  }

  // clearTimeoutOnHeaders: false (fetchWebText) aborts slow body past timeout to defend against slowloris
  let slowStreamCancelled = false;
  await assert.rejects(
    fetchWebText('https://api.example/slow-body', {
      timeout: 50,
      fetchImpl: async () => {
        const stream = new ReadableStream({
          pull() {
            return new Promise(() => {}); // stalls forever after headers
          },
          cancel() {
            slowStreamCancelled = true;
          }
        });
        return new Response(stream, { status: 200 });
      }
    }),
    err => err?.name === 'TimeoutError' || /timeout|aborted/i.test(err?.message || '')
  );
  assert.equal(slowStreamCancelled, true, 'fetchWebText must cancel stalled body on whole-request timeout');

  // Redirect chain SSRF blocking + body cancellation + per-hop headersBuilder
  let redirectBodyCancelled = false;
  const seenHops = [];
  await assert.rejects(
    fetchWithSsrfRedirects('https://entry.example/start', {
      headersBuilder: (url, hop) => {
        seenHops.push({ url, hop });
        return { 'X-Hop': String(hop) };
      },
      fetchImpl: async () => {
        const stream = new ReadableStream({
          cancel() { redirectBodyCancelled = true; }
        });
        return new Response(stream, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' }
        });
      }
    }),
    err => err?.status === 403 && err?.ssrfBlocked === true
  );
  assert.equal(redirectBodyCancelled, true);
  assert.equal(seenHops.length, 1);

  // 1d) CF auth endpoint reuses readBodyTextWithLimit for streamed >4KB bodies (without Content-Length)
  let authStreamCancelled = false;
  let authChunksSent = 0;
  const bigChunkedStream = new ReadableStream({
    pull(controller) {
      authChunksSent++;
      if (authChunksSent === 1) {
        controller.enqueue(new TextEncoder().encode('{"password":"' + 'x'.repeat(2500)));
      } else if (authChunksSent === 2) {
        controller.enqueue(new TextEncoder().encode('y'.repeat(2500)));
      } else {
        controller.enqueue(new TextEncoder().encode('z'.repeat(2500) + '"}'));
        controller.close();
      }
    },
    cancel() {
      authStreamCancelled = true;
    }
  });
  const bigReq = new Request('https://tv.example/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigChunkedStream,
    duplex: 'half'
  });
  const authTooLarge = await cfAuth({
    request: bigReq,
    env: { PASSWORD: 'pw' },
    params: { action: ['login'] }
  });
  assert.equal(authTooLarge.status, 413);
  assert.equal(authStreamCancelled, true);
});

// ---------------------------------------------------------------------------
// 2. [Bug #128.5] CF Pages /proxy/ null-body statuses (204/205/304) pass null body
// ---------------------------------------------------------------------------
test('v1.9.5 #128.5 CF Pages /proxy/ cancels upstream body and returns null body for 204/205/304 (regular & ?probe=1)', async () => {
  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'cf-v195-pw', SESSION_SECRET: 'cf-v195-secret' };
  const origFetch = globalThis.fetch;

  try {
    for (const status of [204, 205, 304]) {
      let cancelCount = 0;
      globalThis.fetch = async () => ({
        status,
        statusText: status === 204 ? 'No Content' : (status === 205 ? 'Reset Content' : 'Not Modified'),
        ok: status >= 200 && status < 300,
        headers: new Headers({
          'Content-Type': 'text/plain',
          'Content-Length': '0',
          'Cache-Control': 'public, max-age=120',
          ETag: '"upstream-etag"'
        }),
        body: {
          getReader() {
            throw new Error('null-body status stream must not be read');
          },
          async cancel() {
            cancelCount++;
          }
        }
      });

      const target = encodeURIComponent(`https://cdn.example/empty-${status}`);

      // Regular GET
      const regularRes = await cfProxy({
        request: new Request(`https://tv.example/proxy/${target}`, {
          headers: { Cookie: cfCookie }
        }),
        env: cfEnv
      });
      assert.equal(regularRes.status, status, `CF regular /proxy/ must preserve ${status} instead of 500`);
      assert.equal(regularRes.body, null, `CF regular /proxy/ ${status} body must be null`);
      assert.equal(await regularRes.text(), '');

      // ?probe=1 GET
      const probeRes = await cfProxy({
        request: new Request(`https://tv.example/proxy/${target}?probe=1`, {
          headers: { Cookie: cfCookie, Range: 'bytes=0-1023' }
        }),
        env: cfEnv
      });
      assert.equal(probeRes.status, status, `CF ?probe=1 must preserve ${status} instead of 500`);
      assert.equal(probeRes.body, null, `CF ?probe=1 ${status} body must be null`);
      assert.equal(probeRes.headers.get('cache-control'), 'no-store');
      assert.equal(await probeRes.text(), '');

      assert.equal(cancelCount, 2, `upstream body stream must be cancelled for both regular and ?probe=1 on ${status}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 3. [Bug #128.8] catalog.querySource bypassCache & standalone probeSourceTiers bypass
// ---------------------------------------------------------------------------
test('v1.9.5 #128.8 querySource supports bypassCache and probeSourceTiers/refreshSources bypass 5-minute read cache', async t => {
  catalog.clearCache();
  t.after(() => {
    catalog.clearCache();
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
  });

  const makeRow = (id, name = '庆余年') => ({
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '国产剧',
    vod_play_from: 'm3u8',
    vod_play_url: '第01集$https://cdn.example/1.m3u8'
  });

  // Step 1: Warm 5-minute cache for ysgc with normal querySource (bypassCache=false default)
  let warmHits = 0;
  const warmFetcher = async url => {
    warmHits++;
    return { body: JSON.stringify({ list: [makeRow(1)] }), url };
  };
  await catalog.querySource('ysgc', { wd: '庆余年' }, warmFetcher);
  assert.equal(warmHits, 1);

  // Subsequent default querySource hits cache without hitting network
  await catalog.querySource('ysgc', { wd: '庆余年' }, warmFetcher);
  assert.equal(warmHits, 1, 'default querySource must read from 5-minute cache');

  // Explicit bypassCache: true bypasses cache and hits network
  await catalog.querySource('ysgc', { wd: '庆余年' }, warmFetcher, undefined, { bypassCache: true });
  assert.equal(warmHits, 2, 'querySource({ bypassCache: true }) must bypass read cache');

  // Step 2: Cached source ysgc goes OFFLINE; wujin (fast 8ms) and ffzy (slow 35ms) are ONLINE.
  // probeSourceTiers & standalone refreshSources must NOT rank offline ysgc at 0ms from cache!
  const probeCalls = new Map();
  const offlineYsgcFetcher = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    probeCalls.set(source, (probeCalls.get(source) || 0) + 1);
    if (source === 'wujin') {
      await new Promise(resolve => setTimeout(resolve, 8));
      return { body: JSON.stringify({ list: [makeRow(2)] }), url };
    }
    if (source === 'ffzy') {
      await new Promise(resolve => setTimeout(resolve, 35));
      return { body: JSON.stringify({ list: [makeRow(3)] }), url };
    }
    throw new Error('offline');
  };

  let observedTiers = null;
  const found = await refreshSources(offlineYsgcFetcher, undefined, tiers => {
    observedTiers = tiers;
  });
  assert.equal(probeCalls.get('ysgc'), 1, 'refreshSources must probe cached ysgc over network');
  assert.equal(found.includes('ysgc'), false, 'offline previously-cached ysgc must be excluded');
  assert.deepEqual(observedTiers.first, ['wujin', 'ffzy'], 'live sources must be ranked by real measured RTT');

  // Step 3: Even when cached wujin stays online, if its real RTT degrades (45ms) while ffzy is fast (8ms),
  // probeSourceTiers must re-measure real RTT instead of giving cached wujin 0.01ms!
  const swappedLatencyFetcher = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'wujin') {
      await new Promise(resolve => setTimeout(resolve, 45));
      return { body: JSON.stringify({ list: [makeRow(2)] }), url };
    }
    if (source === 'ffzy') {
      await new Promise(resolve => setTimeout(resolve, 8));
      return { body: JSON.stringify({ list: [makeRow(3)] }), url };
    }
    throw new Error('offline');
  };
  const remeasured = await catalog.probeSourceTiers(swappedLatencyFetcher);
  assert.deepEqual(remeasured.first, ['ffzy', 'wujin'], 'probeSourceTiers must re-measure RTT instead of serving 0ms cached entry');
});

// ---------------------------------------------------------------------------
// 4. [Bug #128.10] Node & CF /proxy/ CORS_ORIGIN preflight & all-status ACAO
// ---------------------------------------------------------------------------
test('v1.9.5 #128.10 supports CORS_ORIGIN OPTIONS 204 preflight and all-status ACAO on Node and CF /proxy/, while staying same-origin when unset', async t => {
  const origin = 'https://player.example';

  // 4a) Node server.mjs WITH CORS_ORIGIN configured
  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Vary: 'Accept-Encoding' });
      res.end('proxy-ok');
      return;
    }
    if (pathname === '/oversize') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4096' });
      res.end(Buffer.alloc(4096, 65));
      return;
    }
    if (pathname === '/u401') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('auth needed');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port: corsPort } = await startNodeServer(t, {
    CORS_ORIGIN: origin,
    PROXY_MAX_BYTES: '1024',
    PROXY_RATE_LIMIT: '4',
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
  });
  const cookie = await loginCookie(corsPort);

  // OPTIONS preflight (no cookie required) -> 204 with ACAO/ACAM/ACAH/Vary
  const nodeOpt = await rawHttpRequest({
    port: corsPort,
    method: 'OPTIONS',
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`,
    headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Range' }
  });
  assert.equal(nodeOpt.status, 204);
  assert.equal(nodeOpt.headers['access-control-allow-origin'], origin);
  assert.equal(nodeOpt.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS');
  assert.equal(nodeOpt.headers['access-control-allow-headers'], 'Range, Content-Type');
  assert.equal(nodeOpt.headers.vary, 'Origin');
  assert.equal(nodeOpt.headers['cache-control'], 'no-store');

  // 401 unauthenticated
  const node401 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`
  });
  assert.equal(node401.status, 401);
  assert.equal(node401.headers['access-control-allow-origin'], origin);
  assert.equal(node401.headers.vary, 'Origin');

  // 400 bad URL / SSRF (consumes rate slot 1)
  const node400 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://127.0.0.1/secret')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(node400.status, 400);
  assert.equal(node400.headers['access-control-allow-origin'], origin);

  // 413 oversize (consumes rate slot 2)
  const node413 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/oversize')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(node413.status, 413);
  assert.equal(node413.headers['access-control-allow-origin'], origin);

  // 502 upstream 401 mapped to 502 (consumes rate slot 3)
  const node502 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/u401')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(node502.status, 502);
  assert.equal(node502.headers['access-control-allow-origin'], origin);

  // 200 normal response merges Vary without clobbering (consumes rate slot 4)
  const node200 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(node200.status, 200);
  assert.equal(node200.headers['access-control-allow-origin'], origin);
  assert.match(String(node200.headers.vary || ''), /Accept-Encoding.*Origin|Origin.*Accept-Encoding/i);

  // 429 rate limited (5th request exceeds limit=4)
  const node429 = await rawHttpRequest({
    port: corsPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(node429.status, 429);
  assert.equal(node429.headers['access-control-allow-origin'], origin);

  // 4b) Node server.mjs WITHOUT CORS_ORIGIN configured -> default same-origin, zero ACAO
  const { port: sameOriginPort } = await startNodeServer(t, { CORS_ORIGIN: '' });
  const sameOpt = await rawHttpRequest({
    port: sameOriginPort,
    method: 'OPTIONS',
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`
  });
  assert.equal(sameOpt.status, 204);
  assert.equal(sameOpt.headers['access-control-allow-origin'], undefined);
  assert.equal(sameOpt.headers['access-control-allow-methods'], undefined);
  const same401 = await rawHttpRequest({
    port: sameOriginPort,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`
  });
  assert.equal(same401.status, 401);
  assert.equal(same401.headers['access-control-allow-origin'], undefined);

  // 4c) Cloudflare Pages functions/proxy/[[path]].js WITH and WITHOUT CORS_ORIGIN
  const cfCookie = await makeCfCookie();
  const cfCorsEnv = { PASSWORD: 'cf-v195-pw', SESSION_SECRET: 'cf-v195-secret', CORS_ORIGIN: origin };
  const cfNoCorsEnv = { PASSWORD: 'cf-v195-pw', SESSION_SECRET: 'cf-v195-secret' };
  const origFetch = globalThis.fetch;

  try {
    // OPTIONS preflight via onRequest & onRequestOptions
    for (const optRes of [
      await cfProxy({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts', { method: 'OPTIONS' }), env: cfCorsEnv }),
      await cfProxyOptions({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts', { method: 'OPTIONS' }), env: cfCorsEnv })
    ]) {
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-origin'), origin);
      assert.equal(optRes.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
      assert.equal(optRes.headers.get('access-control-allow-headers'), 'Range, Content-Type');
      assert.equal(optRes.headers.get('vary'), 'Origin');
      assert.equal(optRes.headers.get('cache-control'), 'no-store');
    }

    // Wildcard CORS_ORIGIN=* omits Vary: Origin
    const wildcardOpt = await cfProxyOptions({
      request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts', { method: 'OPTIONS' }),
      env: { ...cfNoCorsEnv, CORS_ORIGIN: '*' }
    });
    assert.equal(wildcardOpt.headers.get('access-control-allow-origin'), '*');
    assert.equal(wildcardOpt.headers.get('vary'), null);

    // 401, 405, 400, 403, 413, 502, 200 all carry ACAO when CORS_ORIGIN is set
    const cf401 = await cfProxy({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts'), env: cfCorsEnv });
    assert.equal(cf401.status, 401);
    assert.equal(cf401.headers.get('access-control-allow-origin'), origin);

    const cf405 = await cfProxy({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts', { method: 'POST' }), env: cfCorsEnv });
    assert.equal(cf405.status, 405);
    assert.equal(cf405.headers.get('access-control-allow-origin'), origin);

    const cf400 = await cfProxy({ request: new Request('https://tv.example/proxy/not-a-url', { headers: { Cookie: cfCookie } }), env: cfCorsEnv });
    assert.equal(cf400.status, 400);
    assert.equal(cf400.headers.get('access-control-allow-origin'), origin);

    const cf403 = await cfProxy({ request: new Request(`https://tv.example/proxy/${encodeURIComponent('http://127.0.0.1/x')}`, { headers: { Cookie: cfCookie } }), env: cfCorsEnv });
    assert.equal(cf403.status, 403);
    assert.equal(cf403.headers.get('access-control-allow-origin'), origin);

    globalThis.fetch = async url => {
      if (String(url).includes('/oversize')) {
        return new Response('#EXTM3U\n', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(3 * 1024 * 1024) }
        });
      }
      if (String(url).includes('/fail')) {
        return new Response('err', { status: 503 });
      }
      return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': 'https://evil.example' } });
    };

    const cf413 = await cfProxy({ request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/oversize')}`, { headers: { Cookie: cfCookie } }), env: cfCorsEnv });
    assert.equal(cf413.status, 413);
    assert.equal(cf413.headers.get('access-control-allow-origin'), origin);

    const cf502 = await cfProxy({ request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/fail')}`, { headers: { Cookie: cfCookie } }), env: cfCorsEnv });
    assert.equal(cf502.status, 502);
    assert.equal(cf502.headers.get('access-control-allow-origin'), origin);

    const cf200 = await cfProxy({ request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/ok')}`, { headers: { Cookie: cfCookie } }), env: cfCorsEnv });
    assert.equal(cf200.status, 200);
    assert.equal(cf200.headers.get('access-control-allow-origin'), origin);

    // Unset CORS_ORIGIN keeps same-origin (no ACAO even if upstream emits ACAO)
    const cfNoCorsOpt = await cfProxy({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fok', { method: 'OPTIONS' }), env: cfNoCorsEnv });
    assert.equal(cfNoCorsOpt.status, 204);
    assert.equal(cfNoCorsOpt.headers.get('access-control-allow-origin'), null);

    const cfNoCors200 = await cfProxy({ request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/ok')}`, { headers: { Cookie: cfCookie } }), env: cfNoCorsEnv });
    assert.equal(cfNoCors200.status, 200);
    assert.equal(cfNoCors200.headers.get('access-control-allow-origin'), null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 5. [UX #128.11] Node UA/timeout/retry backoff/static br+gzip + CF pure static HTML 304
// ---------------------------------------------------------------------------
test('v1.9.5 #128.11 upgrades Node UA & timeout, adds retry jitter backoff, compresses static text assets with per-encoding ETag/304, and restores CF 304 on pure static HTML', async t => {
  // 5a) Verify default REQUEST_TIMEOUT=8000 and Chrome/122+ UA in server.mjs
  const serverSrc = await readProjectFile('server.mjs');
  assert.match(serverSrc, /parsePositiveInt\(process\.env\.REQUEST_TIMEOUT,\s*8000\)/);
  assert.doesNotMatch(serverSrc, /Chrome\/91\./, 'stale Chrome/91 UA must be removed from server.mjs');

  const seenUserAgents = [];
  const retryTimestamps = [];
  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    seenUserAgents.push(req.headers['user-agent'] || '');
    if (pathname === '/flaky') {
      retryTimestamps.push(Date.now());
      if (retryTimestamps.length === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('temporary error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('recovered');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port } = await startNodeServer(t, {
    MAX_RETRIES: '2',
    USER_AGENT: '',
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
  });
  const cookie = await loginCookie(port);

  // Retry jitter backoff (150-300ms) + Chrome/122+ default UA
  const flakyRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/flaky')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(flakyRes.status, 200);
  assert.equal(flakyRes.body, 'recovered');
  assert.equal(retryTimestamps.length, 2);
  const gapMs = retryTimestamps[1] - retryTimestamps[0];
  assert.ok(gapMs >= 130 && gapMs < 1500, `expected 150-300ms retry backoff gap, got ${gapMs}ms`);
  assert.match(seenUserAgents[0], /Chrome\/12[2-9]\./, `expected Chrome/122+ default UA, got ${seenUserAgents[0]}`);

  // 5b) Static text compression (br & gzip), Vary, per-encoding ETag, 304, HEAD, small-file threshold, and binary passthrough
  const hlsRaw = await readFile(path.join(rootDir, 'libs/hls.min.js'));
  const brRes = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js',
    headers: { 'Accept-Encoding': 'gzip, deflate, br' }
  });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.equal(brRes.headers.vary, 'Accept-Encoding');
  assert.match(brRes.headers.etag || '', /-br"$/);
  assert.ok(brRes.buffer.length < hlsRaw.length, 'brotli payload must be smaller than raw file');
  assert.equal(brRes.headers['content-length'], String(brRes.buffer.length));
  assert.deepEqual(zlib.brotliDecompressSync(brRes.buffer), hlsRaw);

  const gzipRes = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js',
    headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' }
  });
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers['content-encoding'], 'gzip');
  assert.equal(gzipRes.headers.vary, 'Accept-Encoding');
  assert.match(gzipRes.headers.etag || '', /-gzip"$/);
  assert.notEqual(gzipRes.headers.etag, brRes.headers.etag, 'ETag must differ per encoding');
  assert.ok(gzipRes.buffer.length < hlsRaw.length, 'gzip payload must be smaller than raw file');
  assert.deepEqual(zlib.gunzipSync(gzipRes.buffer), hlsRaw);

  const plainRes = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js'
  });
  assert.equal(plainRes.status, 200);
  assert.equal(plainRes.headers['content-encoding'], undefined);
  assert.equal(plainRes.headers.vary, 'Accept-Encoding');
  assert.notEqual(plainRes.headers.etag, brRes.headers.etag);
  assert.notEqual(plainRes.headers.etag, gzipRes.headers.etag);
  assert.deepEqual(plainRes.buffer, hlsRaw);

  // Per-encoding 304 conditional hits & cross-encoding cache safety
  const br304 = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js',
    headers: { 'Accept-Encoding': 'br', 'If-None-Match': brRes.headers.etag }
  });
  assert.equal(br304.status, 304);
  assert.equal(br304.headers.vary, 'Accept-Encoding');
  assert.equal(br304.headers.etag, brRes.headers.etag);

  const crossEncMiss = await rawHttpRequest({
    port,
    path: '/libs/hls.min.js',
    headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': brRes.headers.etag }
  });
  assert.equal(crossEncMiss.status, 200, 'gzip request with br ETag must not hit 304');
  assert.equal(crossEncMiss.headers['content-encoding'], 'gzip');
  assert.equal(crossEncMiss.headers.etag, gzipRes.headers.etag);

  // HEAD request on compressed asset returns matching headers and 0 body bytes
  const headBr = await rawHttpRequest({
    port,
    method: 'HEAD',
    path: '/libs/hls.min.js',
    headers: { 'Accept-Encoding': 'br' }
  });
  assert.equal(headBr.status, 200);
  assert.equal(headBr.headers['content-encoding'], 'br');
  assert.equal(headBr.headers.vary, 'Accept-Encoding');
  assert.equal(headBr.headers.etag, brRes.headers.etag);
  assert.equal(headBr.headers['content-length'], String(brRes.buffer.length));
  assert.equal(headBr.buffer.length, 0);

  // Pre-rendered HTML (/) negotiates compression with Cache-Control: no-store and omits ETag/Last-Modified (aligned with CF)
  const homeBr = await rawHttpRequest({ port, path: '/', headers: { 'Accept-Encoding': 'br' } });
  assert.equal(homeBr.status, 200);
  assert.equal(homeBr.headers['content-encoding'], 'br');
  assert.equal(homeBr.headers.vary, 'Accept-Encoding');
  assert.equal(homeBr.headers['cache-control'], 'no-store');
  assert.equal(homeBr.headers.etag, undefined);
  assert.equal(homeBr.headers['last-modified'], undefined);
  assert.match(zlib.brotliDecompressSync(homeBr.buffer).toString('utf8'), /PASSWORD_PROTECTED = true/);

  // Small text files (< 1024 bytes) & binary images remain uncompressed
  const smallTxt = await rawHttpRequest({
    port,
    path: '/VERSION.txt',
    headers: { 'Accept-Encoding': 'gzip, br' }
  });
  assert.equal(smallTxt.status, 200);
  assert.equal(smallTxt.headers['content-encoding'], undefined, 'small files below threshold must not be compressed');
  assert.equal(smallTxt.headers.vary, undefined);

  const pngRes = await rawHttpRequest({
    port,
    path: '/image/icon-192.png',
    headers: { 'Accept-Encoding': 'gzip, br' }
  });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers['content-encoding'], undefined, 'binary PNG must not be compressed');

  // 5c) CF functions/_middleware.js: __ENV__ entry pages strip 304 & force no-store;
  //     pure static HTML (about/watch/cast/offline) preserve 304 & short conditional cache with full security headers
  for (const envPath of ['/', '/index.html', '/player.html', '/diagnostics.html', '/s=matrix']) {
    let seenInm = 'unset';
    let seenIms = 'unset';
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${envPath}`, {
        headers: {
          'If-None-Match': '"v1"',
          'If-Modified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT'
        }
      }),
      env: { PASSWORD: 'pw' },
      next: async req => {
        seenInm = req.headers.get('if-none-match');
        seenIms = req.headers.get('if-modified-since');
        return new Response('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            ETag: '"v1"',
            'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
          }
        });
      }
    });
    assert.equal(seenInm, null, `${envPath} must strip If-None-Match`);
    assert.equal(seenIms, null, `${envPath} must strip If-Modified-Since`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('etag'), null);
    assert.equal(res.headers.get('last-modified'), null);
    assert.match(await res.text(), /PASSWORD_PROTECTED = true/);
  }

  for (const staticPath of ['/about.html', '/watch.html', '/cast.html', '/offline.html', '/about', '/watch', '/cast', '/offline']) {
    // Conditional 304 path: _middleware.js must pass original request unmodified (calling next() without stripping headers)
    let passedOverrideReq = false;
    let effectiveReq = null;
    const origReq = new Request(`https://tv.example${staticPath}`, {
      headers: {
        'If-None-Match': '"static-etag"',
        'If-Modified-Since': 'Tue, 02 Jan 2024 00:00:00 GMT'
      }
    });
    const res304 = await cfMiddleware({
      request: origReq,
      env: { PASSWORD: 'pw' },
      next: async req => {
        if (req !== undefined) passedOverrideReq = true;
        effectiveReq = req || origReq;
        return new Response(null, {
          status: 304,
          headers: {
            ETag: '"static-etag"',
            'Last-Modified': 'Tue, 02 Jan 2024 00:00:00 GMT'
          }
        });
      }
    });
    assert.equal(passedOverrideReq, false, `${staticPath} must call next() without stripping conditional headers`);
    assert.equal(effectiveReq.headers.get('if-none-match'), '"static-etag"', `${staticPath} must preserve If-None-Match`);
    assert.equal(effectiveReq.headers.get('if-modified-since'), 'Tue, 02 Jan 2024 00:00:00 GMT', `${staticPath} must preserve If-Modified-Since`);
    assert.equal(res304.status, 304, `${staticPath} must return 304`);
    assert.equal(res304.body, null);
    assert.equal(res304.headers.get('etag'), '"static-etag"');
    assert.equal(res304.headers.get('last-modified'), 'Tue, 02 Jan 2024 00:00:00 GMT');
    assert.equal(res304.headers.get('cache-control'), 'public, max-age=300');
    assert.match(res304.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(res304.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res304.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res304.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res304.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.equal(res304.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

    // Fresh 200 path preserves ETag & Last-Modified with short conditional cache and full security headers
    const res200 = await cfMiddleware({
      request: new Request(`https://tv.example${staticPath}`),
      env: { PASSWORD: 'pw' },
      next: async () => new Response('<!doctype html><html><body>static</body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ETag: '"static-etag"',
          'Last-Modified': 'Tue, 02 Jan 2024 00:00:00 GMT'
        }
      })
    });
    assert.equal(res200.status, 200);
    assert.equal(res200.headers.get('etag'), '"static-etag"');
    assert.equal(res200.headers.get('last-modified'), 'Tue, 02 Jan 2024 00:00:00 GMT');
    assert.equal(res200.headers.get('cache-control'), 'public, max-age=300');
    assert.match(res200.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(res200.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(await res200.text(), '<!doctype html><html><body>static</body></html>');
  }
});
