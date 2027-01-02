import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { handleApi } from '../server-api/api.mjs';
import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash } from '../server-api/auth.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  clearDoubanCache,
  resolveDoubanSubjectByTitleYear
} from '../server-api/douban.mjs';
import {
  createTimeoutError,
  isJsonContentType,
  isValidProbeRange,
  sanitizeUrlForLog,
  waitRetryBackoff
} from '../server-api/http-utils.mjs';
import { buildProxyAuthHeader, fetchText as nodeFetchText } from '../server-api/node-fetch.mjs';
import { clearPosterCache } from '../server-api/poster.mjs';
import { normalizePrivateCacheControl } from '../server-api/proxy-headers.mjs';
import {
  MIN_API_KEY_LENGTH,
  isStealthApiHidden
} from '../server-api/runtime-policy.mjs';
import { SITES } from '../server-api/shared.mjs';
import { createServer as createStandaloneServer } from '../server-api/standalone.mjs';
import {
  PLAYLIST_CACHE_TTL_MS,
  clearPlaylistCache,
  loadPlaylist
} from '../server-api/stream.mjs';
import { onRequest as cfMiddleware } from '../functions/_middleware.js';
import { onRequest as cfAuth } from '../functions/api/auth/[[action]].js';
import { onRequest as cfProxy } from '../functions/proxy/[[path]].js';
import {
  loginCookie,
  rawHttpRequest,
  readProjectFile,
  rootDir,
  startNodeServer as startSharedNodeServer,
  stopNodeServer
} from './helpers/server.mjs';

const execFileAsync = promisify(execFile);

const API_KEY = 'v11013-test-api-key-0123456789abcdef';
const PLAYLIST = ['#EXTM3U', '#EXTINF:6,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');
const q = params => `?${new URLSearchParams(params)}`;

function makeVodItem(id, name, extra = {}) {
  return {
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '国产剧',
    vod_pic: 'https://img.source.example/poster/1.jpg',
    vod_play_from: 'm3u8',
    vod_play_url: `第1集$https://cdn.example/v${id}/index.m3u8`,
    ...extra
  };
}

async function callApi(apiPath, {
  fetchText = async () => { throw new Error('unexpected fetchText'); },
  fetchBinary = async () => { throw new Error('unexpected fetchBinary'); },
  headers = { authorization: `Bearer ${API_KEY}` },
  signal
} = {}) {
  const req = new Request(`https://site.example/api/v1${apiPath}`, {
    headers,
    ...(signal ? { signal } : {})
  });
  const response = await handleApi(req, {
    apiKey: API_KEY,
    fetchText,
    fetchBinary,
    ...(signal ? { signal } : {})
  });
  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: /json/.test(contentType) ? JSON.parse(text) : text
  };
}

async function makeCfCookie(password = 'v11013-cf-pw', sessionSecret = 'v11013-cf-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

async function startNodeServer(t, extraEnv = {}, options = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v11013-node-password',
    SESSION_SECRET: 'v11013-session-secret-0123456789abcdef',
    ...extraEnv
  }, {
    readyPath: '/api/auth/status',
    ...options
  });
  t.after(() => stopNodeServer(srv.proc));
  return srv;
}

test.beforeEach(() => {
  catalog.clearCache();
  catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
  clearDoubanCache();
  clearPosterCache();
  clearPlaylistCache();
});

// ---------------------------------------------------------------------------
// 1. P1 #1 & P2 #7: Node & CF STEALTH_MODE=1 404 oracles + Node isSearchRoute parity
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #1 & P2 #7: Node STEALTH_MODE=1 404 headers match nonexistent paths and isSearchRoute decodes safely', async t => {
  const { port } = await startNodeServer(t, { STEALTH_MODE: '1', API_KEY: '' });

  const baseline = await rawHttpRequest({ port, path: '/definitely-nonexistent-random-path' });
  assert.equal(baseline.status, 404);
  assert.equal(baseline.headers['cache-control'], 'no-store');
  assert.equal(baseline.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(baseline.body, 'Not Found');

  // Every stealth-protected path & static miss must emit identical 404 status/headers/body
  for (const [method, path] of [
    ['GET', '/player.html'],
    ['GET', '/diagnostics.html'],
    ['GET', '/s=matrix'],
    ['GET', '/VERSION.txt'],
    ['GET', '/about.html'],
    ['GET', '/manifest.json'],
    ['GET', '/download/LibreTV.apk'],
    ['GET', '/api/v1'],
    ['POST', '/proxy/https%3A%2F%2Fexample.com%2Fa.ts'],
    ['GET', '/js/does-not-exist.js'],
    ['GET', '/api/auth/unknown']
  ]) {
    const res = await rawHttpRequest({ port, method, path, headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(res.status, 404, `${method} ${path} must return 404`);
    assert.equal(res.headers['cache-control'], baseline.headers['cache-control'], `${method} ${path} Cache-Control oracle`);
    assert.equal(res.headers['content-type'], baseline.headers['content-type'], `${method} ${path} Content-Type oracle`);
    assert.equal(res.headers['content-encoding'], undefined, `${method} ${path} must not emit Content-Encoding`);
    assert.equal(res.headers.etag, undefined, `${method} ${path} must not emit ETag`);
    assert.equal(res.body, baseline.body, `${method} ${path} body oracle`);
  }

  // P2 #7: Node isSearchRoute rejects malformed %, encoded /, .., backslash, and NUL (even when authenticated / non-stealth)
  const cookie = await loginCookie(port, 'v11013-node-password');
  const validSearch = await rawHttpRequest({ port, path: '/s=%E5%BA%86%E4%BD%99%E5%B9%B4', headers: { Cookie: cookie } });
  assert.equal(validSearch.status, 200);
  assert.match(validSearch.headers['content-type'], /^text\/html/i);

  for (const badSearchPath of [
    '/s=foo%2Fbar',
    '/s=foo%2fbar',
    '/s=..',
    '/s=%2e%2e',
    '/s=%252e%252e',
    '/s=%E0%A4%A',
    '/s=foo%5Cbar',
    '/s=foo%00bar',
    '/s='
  ]) {
    const badRes = await rawHttpRequest({ port, path: badSearchPath, headers: { Cookie: cookie } });
    assert.equal(badRes.status, 404, `${badSearchPath} must return 404`);
    assert.equal(badRes.headers['cache-control'], 'no-store', `${badSearchPath} 404 must be no-store`);
  }
});

test('v1.10.13 P1 #1: CF _middleware.js and functions/api/auth/[[action]].js eliminate unknown /api/auth/* 404 oracles', async () => {
  const stealthEnv = { PASSWORD: 'v11013-cf-pw', STEALTH_MODE: '1' };

  // Under STEALTH_MODE=1, _middleware.js blocks /api/auth and /api/auth/<unknown> identically to /random-404
  const randomRes = await cfMiddleware({
    request: new Request('https://tv.example/random-404'),
    env: stealthEnv,
    next: async () => new Response('unexpected', { status: 200 })
  });
  assert.equal(randomRes.status, 404);
  const randomBody = await randomRes.text();

  for (const blockedAuthPath of ['/api/auth', '/api/auth/unknown', '/api/auth/admin-login']) {
    let nextCalled = false;
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${blockedAuthPath}`),
      env: stealthEnv,
      next: async () => {
        nextCalled = true;
        return new Response('unexpected', { status: 200 });
      }
    });
    assert.equal(nextCalled, false, `${blockedAuthPath} must be blocked by _middleware.js under STEALTH_MODE=1`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('content-type'), randomRes.headers.get('content-type'));
    assert.equal(res.headers.get('cache-control'), randomRes.headers.get('cache-control'));
    assert.equal(res.headers.get('x-frame-options'), randomRes.headers.get('x-frame-options'));
    assert.equal(await res.text(), randomBody);
  }

  for (const allowedAuthPath of ['/api/auth/status', '/api/auth/login', '/api/auth/logout']) {
    let nextCalled = false;
    await cfMiddleware({
      request: new Request(`https://tv.example${allowedAuthPath}`),
      env: stealthEnv,
      next: async () => {
        nextCalled = true;
        return new Response('ok', { status: 200 });
      }
    });
    assert.equal(nextCalled, true, `${allowedAuthPath} must still reach auth function under STEALTH_MODE=1`);
  }

  // Direct functions/api/auth/[[action]].js unknown action returns plain-text 404 (never JSON 404) + accepts +json on login
  const unknownDirect = await cfAuth({
    request: new Request('https://tv.example/api/auth/unknown'),
    env: stealthEnv,
    params: { action: ['unknown'] }
  });
  assert.equal(unknownDirect.status, 404);
  assert.equal(unknownDirect.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(unknownDirect.headers.get('cache-control'), 'no-store');
  assert.equal(unknownDirect.headers.get('x-frame-options'), 'DENY');
  assert.equal(await unknownDirect.text(), 'Not Found');

  const unknownHead = await cfAuth({
    request: new Request('https://tv.example/api/auth/unknown', { method: 'HEAD' }),
    env: stealthEnv,
    params: { action: ['unknown'] }
  });
  assert.equal(unknownHead.status, 404);
  assert.equal(await unknownHead.text(), '');

  const plusJsonLogin = await cfAuth({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.libretv+json; charset=utf-8' },
      body: JSON.stringify({ password: 'v11013-cf-pw' })
    }),
    env: stealthEnv,
    params: { action: ['login'] }
  });
  assert.equal(plusJsonLogin.status, 200);
});

// ---------------------------------------------------------------------------
// 2. P1 #2: Standalone API STEALTH_MODE=1 hides /js/hls-ad-filter.js & unifies 404 shape
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #2: standalone.mjs hides /js/hls-ad-filter.js in STEALTH_MODE=1 and unifies 404 shape', async t => {
  const stealthHiddenServer = createStandaloneServer({ apiKey: '', stealthMode: '1' });
  await new Promise(resolve => stealthHiddenServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { stealthHiddenServer.closeAllConnections?.(); stealthHiddenServer.close(); });
  const hiddenPort = stealthHiddenServer.address().port;

  const hiddenApi = await rawHttpRequest({ port: hiddenPort, path: '/api/v1' });
  const hiddenAdFilter = await rawHttpRequest({ port: hiddenPort, path: '/js/hls-ad-filter.js' });
  const hiddenAdHead = await rawHttpRequest({ port: hiddenPort, method: 'HEAD', path: '/js/hls-ad-filter.js' });
  const hiddenRandom = await rawHttpRequest({ port: hiddenPort, path: '/nonexistent-route' });

  for (const [label, res] of [
    ['/api/v1', hiddenApi],
    ['/js/hls-ad-filter.js', hiddenAdFilter],
    ['/nonexistent-route', hiddenRandom]
  ]) {
    assert.equal(res.status, 404, `${label} must be 404`);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8', `${label} Content-Type`);
    assert.equal(res.headers['cache-control'], 'no-store', `${label} Cache-Control`);
    assert.equal(res.headers['content-length'], '9', `${label} Content-Length`);
    assert.equal(res.body, 'Not Found', `${label} body`);
  }
  assert.equal(hiddenAdHead.status, 404);
  assert.equal(hiddenAdHead.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(hiddenAdHead.headers['content-length'], '9');
  assert.equal(hiddenAdHead.body, '');

  // Stealth with valid API_KEY still hides /js/hls-ad-filter.js while serving authenticated /api/v1
  const stealthKeyed = createStandaloneServer({ apiKey: API_KEY, stealthMode: '1' });
  await new Promise(resolve => stealthKeyed.listen(0, '127.0.0.1', resolve));
  t.after(() => { stealthKeyed.closeAllConnections?.(); stealthKeyed.close(); });
  const keyedPort = stealthKeyed.address().port;

  assert.equal((await rawHttpRequest({ port: keyedPort, path: '/js/hls-ad-filter.js' })).status, 404);
  assert.equal((await rawHttpRequest({
    port: keyedPort,
    path: '/api/v1',
    headers: { Authorization: `Bearer ${API_KEY}` }
  })).status, 200);

  // Non-stealth keeps /js/hls-ad-filter.js at 200 while unifying unmatched 404 shape
  const normalServer = createStandaloneServer({ apiKey: API_KEY, stealthMode: '0' });
  await new Promise(resolve => normalServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { normalServer.closeAllConnections?.(); normalServer.close(); });
  const normalPort = normalServer.address().port;

  assert.equal((await rawHttpRequest({ port: normalPort, path: '/js/hls-ad-filter.js' })).status, 200);
  const normal404 = await rawHttpRequest({ port: normalPort, path: '/missing' });
  assert.equal(normal404.status, 404);
  assert.equal(normal404.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(normal404.headers['cache-control'], 'no-store');
  assert.equal(normal404.body, 'Not Found');
});

// ---------------------------------------------------------------------------
// 3. P1 #5: Node /proxy/ handles null-body statuses (204/205/304) without zlib 502 or 413
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #5: Node /proxy/ handles 204/205/304 with Content-Encoding or oversized Content-Length cleanly', async t => {
  const upstream = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/304-gzip') {
      res.writeHead(304, {
        'Content-Encoding': 'gzip',
        'Content-Length': '9999999',
        ETag: '"v11013-etag"'
      });
      res.end();
      return;
    }
    if (pathname === '/304-br') {
      res.writeHead(304, {
        'Content-Encoding': 'br',
        'Content-Length': '9999999'
      });
      res.end();
      return;
    }
    if (pathname === '/304-zstd') {
      res.writeHead(304, {
        'Content-Encoding': 'zstd',
        'Content-Length': '9999999'
      });
      res.end();
      return;
    }
    if (pathname === '/204-deflate') {
      res.writeHead(204, { 'Content-Encoding': 'deflate' });
      res.end();
      return;
    }
    if (pathname === '/205-gzip') {
      res.writeHead(205, { 'Content-Encoding': 'gzip' });
      res.end();
      return;
    }
    if (pathname === '/ok-after') {
      const gz = zlib.gzipSync(Buffer.from('still-alive', 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) });
      res.end(gz);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${upstream.address().port}`,
    PROXY_MAX_BYTES: '1024'
  });
  const cookie = await loginCookie(port, 'v11013-node-password');

  for (const [routePath, expectedStatus] of [
    ['/304-gzip', 304],
    ['/304-br', 304],
    ['/304-zstd', 304],
    ['/204-deflate', 204],
    ['/205-gzip', 205]
  ]) {
    const res = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent(`http://93.184.216.34${routePath}`)}`,
      headers: { Cookie: cookie }
    });
    assert.equal(res.status, expectedStatus, `${routePath} must return ${expectedStatus} instead of 502/413`);
    assert.equal(res.buffer.length, 0, `${routePath} must return empty body`);
    assert.equal(res.headers['content-encoding'], undefined);
  }

  // Subsequent normal compressed request succeeds cleanly
  const okAfter = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/ok-after')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(okAfter.status, 200);
  assert.equal(okAfter.body, 'still-alive');
});

// ---------------------------------------------------------------------------
// 4. P1 #6: catalog.findEpisode() zero-padding, parentheses, and part qualifiers
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #6: catalog.findEpisode handles zero-padding, parentheses, part qualifiers, and avoids wrong-half fallback', () => {
  const list = (...names) => names.map(name => ({ name, url: 'https://cdn.example/a.m3u8' }));

  // Zero-padding & parentheses
  assert.equal(catalog.findEpisode(list('第01期上', '第01期下'), '第1期下'), 1);
  assert.equal(catalog.findEpisode(list('第01期上', '第01期下'), '第1期上'), 0);
  assert.equal(catalog.findEpisode(list('第1期(上)', '第1期(下)'), '第1期下'), 1);
  assert.equal(catalog.findEpisode(list('第1期（上）', '第1期（下）'), '第01期下'), 1);
  assert.equal(catalog.findEpisode(list('第01集(上)', '第01集(中)', '第01集(下)'), '第1期中'), 1);
  assert.equal(catalog.findEpisode(list('第01集(上)', '第01集(中)', '第01集(下)'), '第1期下'), 2);
  assert.equal(catalog.findEpisode(list('第1期前篇', '第1期后篇'), '第1期后'), 1);
  assert.equal(catalog.findEpisode(list('第01期(前)', '第01期(后)'), '第1期前'), 0);
  assert.equal(catalog.findEpisode(list('01上', '01下'), '第1集下'), 1);
  assert.equal(catalog.findEpisode(list('第10期上', '第10期下'), '第10期下'), 1);
  assert.equal(catalog.findEpisode(list('第10期上', '第10期下'), '第1期下'), -1);

  // Missing requested part qualifier MUST return -1 instead of falling back to wrong half
  assert.equal(catalog.findEpisode(list('第01期上', '第02期上'), '第1期下'), -1);
  assert.equal(catalog.findEpisode(list('第1期(上)', '第2期(上)'), '第1期下'), -1);
  assert.equal(catalog.findEpisode(list('第1集', '第2集'), '第1集下'), -1);
  assert.equal(catalog.findEpisode(list('第1期前篇', '第2期前篇'), '第1期后篇'), -1);

  // Must not confuse "中字" / "中文" with part qualifier "中"
  assert.equal(catalog.findEpisode(list('第1集中字', '第2集中字'), '第1集'), 0);
  assert.equal(catalog.findEpisode(list('第1集(中字)', '第2集(中字)'), '第1集'), 0);
  assert.equal(catalog.findEpisode(list('第1集中字'), '第1集中'), -1);
  assert.equal(catalog.findEpisode(list('HD中字'), '1'), 0);

  // Unqualified request prefers plain match when available, else falls back to first matching number
  assert.equal(catalog.findEpisode(list('第1期上', '第1期'), '1'), 1);
  assert.equal(catalog.findEpisode(list('第1期上', '第1期下', '第2期上'), '2'), 2);
});

// ---------------------------------------------------------------------------
// 5. P2 #1 + Simplification #1 + UX #10: Shared helpers, zero node:*, no .unref(), CF debug log redaction
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #1 & Simplification #1: shared helpers, zero node:* invariant, no .unref() on backoff, and CF DEBUG log redaction', async t => {
  // Unit checks for shared helpers
  assert.equal(MIN_API_KEY_LENGTH, 16);
  assert.equal(isStealthApiHidden(true, 'short'), true);
  assert.equal(isStealthApiHidden('1', '1234567890123456'), false);
  assert.equal(isStealthApiHidden(false, ''), false);

  assert.equal(createTimeoutError().name, 'TimeoutError');
  assert.equal(isJsonContentType('application/json; charset=utf-8'), true);
  assert.equal(isJsonContentType('application/problem+json'), true);
  assert.equal(isJsonContentType('text/plain'), false);

  assert.equal(isValidProbeRange('bytes=0-1023', 2048), true);
  assert.equal(isValidProbeRange('bytes=0-2047', 2048), true);
  assert.equal(isValidProbeRange('bytes=0-2048', 2048), false);
  assert.equal(isValidProbeRange('bytes=10-20', 2048), false);

  const redacted = sanitizeUrlForLog('https://alice:pw123@cdn.example/video.m3u8?token=SECRET_TOK&sig=SECRET_SIG&v=1');
  assert.ok(!redacted.includes('alice') && !redacted.includes('pw123') && !redacted.includes('SECRET_TOK') && !redacted.includes('SECRET_SIG'));
  assert.ok(redacted.includes('v=1'));
  assert.equal(sanitizeUrlForLog('not a url'), '[invalid-url]');

  // waitRetryBackoff resolves quickly & respects abort without calling .unref()
  const ac = new AbortController();
  ac.abort(new Error('stop'));
  await assert.rejects(waitRetryBackoff(ac.signal, 10, 20), /stop/);
  await waitRetryBackoff(undefined, 5, 10);

  // Isolated Node process with NO other ref'd handle must stay alive until waitRetryBackoff resolves
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { waitRetryBackoff } from ${JSON.stringify(path.join(rootDir, 'server-api/http-utils.mjs'))}; await waitRetryBackoff(undefined, 25, 35); console.log('BACKOFF_DONE');`
  ], { timeout: 5000 });
  assert.equal(stdout.trim(), 'BACKOFF_DONE', 'awaited waitRetryBackoff timer must stay refd in isolated Node process');

  // Structural invariants: zero node:* in all CF-shared server-api/* modules
  for (const relPath of [
    'server-api/api.mjs',
    'server-api/auth.mjs',
    'server-api/catalog.mjs',
    'server-api/docs.mjs',
    'server-api/douban.mjs',
    'server-api/hls-rewrite.mjs',
    'server-api/http-utils.mjs',
    'server-api/poster.mjs',
    'server-api/proxy-headers.mjs',
    'server-api/rate-limit.mjs',
    'server-api/runtime-policy.mjs',
    'server-api/shared.mjs',
    'server-api/ssrf.mjs',
    'server-api/stream.mjs',
    'server-api/web-fetch.mjs'
  ]) {
    const src = await readProjectFile(relPath);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${relPath} must not import node:*`);
  }

  // waitRetryBackoff must NOT call .unref() anywhere
  const httpUtilsSrc = await readProjectFile('server-api/http-utils.mjs');
  const waitFnMatch = /export function waitRetryBackoff[\s\S]*?\n\}/.exec(httpUtilsSrc);
  assert.ok(waitFnMatch, 'http-utils.mjs must export waitRetryBackoff');
  assert.doesNotMatch(waitFnMatch[0], /\.unref\b/, 'waitRetryBackoff must NOT call .unref()');

  const serverSrc = await readProjectFile('server.mjs');
  assert.doesNotMatch(serverSrc, /function\s+waitRetryBackoff\b/, 'server.mjs must reuse shared waitRetryBackoff');
  assert.doesNotMatch(serverSrc, /function\s+sanitizeUrlForLog\b/, 'server.mjs must reuse shared sanitizeUrlForLog');
  assert.doesNotMatch(serverSrc, /function\s+isJsonContentType\b/, 'server.mjs must reuse shared isJsonContentType');

  // P2 #9 structural check: serveStaticFile clears representation headers before error 404 fallback
  assert.match(serverSrc, /function\s+clearStaticRepresentationHeaders\(/);
  assert.match(serverSrc, /clearStaticRepresentationHeaders\(res\);\s*sendNotFound\(req,\s*res\);/);

  // CF proxy: no duplicate waitRetryBackoff, no double resolveKvCacheTtl inside isUncacheableInKv, keeps no-store & api guard
  const cfProxySrc = await readProjectFile('functions/proxy/[[path]].js');
  assert.doesNotMatch(cfProxySrc, /function\s+waitRetryBackoff\b/, 'CF proxy must reuse shared waitRetryBackoff');
  const uncacheableMatch = /function\s+isUncacheableInKv[\s\S]*?\n\}/.exec(cfProxySrc);
  assert.ok(uncacheableMatch, 'isUncacheableInKv must remain present');
  assert.doesNotMatch(uncacheableMatch[0], /resolveKvCacheTtl/, 'isUncacheableInKv must not double-call resolveKvCacheTtl');
  assert.match(uncacheableMatch[0], /isNoStoreContentType\(contentType\)\s*\|\|\s*isLikelyApiUrl\(finalUrl\)/);

  // Live CF proxy DEBUG=true redaction + KV API/no-store guard
  const cfCookie = await makeCfCookie();
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  const logs = [];
  const kvPuts = [];
  t.after(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
  });
  console.log = (...args) => { logs.push(args.join(' ')); };
  globalThis.fetch = async url => {
    const body = '#EXTM3U\n#EXTINF:6,\nseg1.ts?sig=SUPER_SECRET_SIG\n#EXT-X-ENDLIST\n';
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': url.includes('/api/vod') ? 'application/vnd.apple.mpegurl' : 'application/json',
        'Cache-Control': 'public, max-age=3600'
      }
    });
  };
  const mockKv = {
    get: async () => null,
    put: async (k, v) => { kvPuts.push({ k, v }); }
  };

  const debugUrl = 'https://cdn.example/api/vod/index.m3u8?token=SUPER_SECRET_TOK&api_key=SUPER_SECRET_KEY';
  const res = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent(debugUrl)}`, { headers: { Cookie: cfCookie } }),
    env: {
      PASSWORD: 'v11013-cf-pw',
      SESSION_SECRET: 'v11013-cf-secret',
      DEBUG: 'true',
      LIBRETV_PROXY_KV: mockKv
    }
  });
  assert.equal(res.status, 200);
  const combinedLogs = logs.join('\n');
  assert.ok(combinedLogs.includes('[Proxy Func]'), 'DEBUG=true should emit proxy debug logs');
  assert.ok(!combinedLogs.includes('SUPER_SECRET_TOK'), 'CF DEBUG log must redact token param');
  assert.ok(!combinedLogs.includes('SUPER_SECRET_KEY'), 'CF DEBUG log must redact api_key param');
  assert.ok(!combinedLogs.includes('SUPER_SECRET_SIG'), 'CF DEBUG log must redact rewritten URI sig param');
  assert.equal(kvPuts.length, 0, 'isLikelyApiUrl must still block KV caching even with public max-age=3600');
});

// ---------------------------------------------------------------------------
// 5b. P2 #9: server.mjs serveStaticFile clears representation headers on read/compression error
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #9: serveStaticFile error fallback never leaks Content-Encoding, ETag, Last-Modified, Vary, or stale Content-Length onto 404', async t => {
  const preloadCode = `
    import fs from 'node:fs';
    import { EventEmitter } from 'node:events';
    const origReadFile = fs.promises.readFile.bind(fs.promises);
    fs.promises.readFile = async (filePath, ...rest) => {
      if (String(filePath).endsWith('/js/config.js')) {
        throw Object.assign(new Error('simulated race ENOENT'), { code: 'ENOENT' });
      }
      return origReadFile(filePath, ...rest);
    };
    const origCreateReadStream = fs.createReadStream.bind(fs);
    fs.createReadStream = (filePath, ...rest) => {
      if (String(filePath).endsWith('/js/config.js')) {
        const fake = new EventEmitter();
        fake.destroyed = false;
        fake.pipe = () => fake;
        fake.unpipe = () => fake;
        fake.destroy = () => { fake.destroyed = true; };
        queueMicrotask(() => fake.emit('error', Object.assign(new Error('simulated stream ENOENT'), { code: 'ENOENT' })));
        return fake;
      }
      return origCreateReadStream(filePath, ...rest);
    };
  `;
  const preloadDataUrl = `data:text/javascript;base64,${Buffer.from(preloadCode, 'utf8').toString('base64')}`;
  const proc = spawn(process.execPath, ['--import', preloadDataUrl, 'server.mjs'], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: 'v11013-node-password',
      SESSION_SECRET: 'v11013-session-secret-0123456789abcdef',
      STEALTH_MODE: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => stopNodeServer(proc));

  const port = await new Promise((resolve, reject) => {
    let out = '';
    let errOut = '';
    const timer = setTimeout(() => reject(new Error(`server boot timeout: ${out}\n${errOut}`)), 8000);
    proc.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.stderr.on('data', chunk => { errOut += chunk.toString('utf8'); });
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${errOut}`));
    });
  });

  // Compressed path error (getCompressedStaticFile -> ENOENT)
  const compressedErr = await rawHttpRequest({
    port,
    path: '/js/config.js',
    headers: { 'Accept-Encoding': 'br, gzip' }
  });
  assert.equal(compressedErr.status, 404);
  assert.equal(compressedErr.body, 'Not Found');
  assert.equal(compressedErr.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(compressedErr.headers['cache-control'], 'no-store');
  assert.equal(compressedErr.headers['content-length'], '9');
  assert.equal(compressedErr.headers['content-encoding'], undefined, '404 must NOT leak Content-Encoding');
  assert.equal(compressedErr.headers.etag, undefined, '404 must NOT leak ETag');
  assert.equal(compressedErr.headers['last-modified'], undefined, '404 must NOT leak Last-Modified');
  assert.equal(compressedErr.headers.vary, undefined, '404 must NOT leak Vary');

  // Uncompressed path error (createReadStream -> ENOENT)
  const uncompressedErr = await rawHttpRequest({
    port,
    path: '/js/config.js',
    headers: { 'Accept-Encoding': 'identity' }
  });
  assert.equal(uncompressedErr.status, 404);
  assert.equal(uncompressedErr.body, 'Not Found');
  assert.equal(uncompressedErr.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(uncompressedErr.headers['cache-control'], 'no-store');
  assert.equal(uncompressedErr.headers['content-length'], '9', '404 must overwrite stale file Content-Length');
  assert.equal(uncompressedErr.headers['accept-ranges'], undefined, '404 must NOT leak Accept-Ranges');
  assert.equal(uncompressedErr.headers.etag, undefined, '404 must NOT leak ETag');
  assert.equal(uncompressedErr.headers['last-modified'], undefined, '404 must NOT leak Last-Modified');
  assert.equal(uncompressedErr.headers.vary, undefined, '404 must NOT leak Vary');
});

// ---------------------------------------------------------------------------
// 6. P2 #4: douban.mjs filterPlayableWithBudget cancels excess workers & survives single item timeout
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #4: filterPlayableWithBudget aborts unneeded slow stragglers without false partial and survives single item timeout', async () => {
  catalog.useSources(['ysgc'], []);

  // Part A: Quota met by candidates 0 & 1 quickly while candidate 2 hangs -> aborts candidate 2 immediately, partial=false
  let stragglerAborted = false;
  const fetchQuotaFast = async (url, { signal } = {}) => {
    if (url.includes('m.douban.com')) {
      return {
        url,
        body: JSON.stringify({
          total: 4,
          items: [
            { id: '91001', type: 'movie', title: '快片甲', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.6, count: 1000 } },
            { id: '91002', type: 'movie', title: '快片乙', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.5, count: 1000 } },
            { id: '91003', type: 'movie', title: '慢片丙', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.4, count: 1000 } },
            { id: '91004', type: 'movie', title: '未查丁', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.3, count: 1000 } }
          ]
        })
      };
    }
    const wd = new URL(url).searchParams.get('wd') || '';
    if (wd === '慢片丙') {
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('should have been aborted')), 3000);
        timer.unref?.();
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          stragglerAborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    await new Promise(resolve => setTimeout(resolve, 15));
    return { url, body: JSON.stringify({ list: [makeVodItem(1, wd, { vod_year: '2024' })] }) };
  };

  const startedA = Date.now();
  // limit=1 -> targetCount = 2 (limit + 1), satisfied by 快片甲 + 快片乙 while 慢片丙 is index 2
  const fastRes = await callApi('/browse?kind=电影&playable=1&limit=1', { fetchText: fetchQuotaFast });
  const elapsedA = Date.now() - startedA;
  assert.equal(fastRes.status, 200);
  assert.equal(fastRes.body.partial, false, 'cancelled excess worker must NOT flip partial to true');
  assert.equal(fastRes.body.has_more, true);
  assert.deepEqual(fastRes.body.results.map(r => r.title), ['快片甲']);
  assert.equal(stragglerAborted, true, 'straggler worker past quota cutoff must be aborted');
  assert.ok(elapsedA < 1000, `must not wait 2.5s for unneeded straggler (took ${elapsedA}ms)`);

  // Part B: Single item hits 2.5s item timeout while 4s overall budget remains -> remaining candidates still checked!
  catalog.clearCache();
  clearDoubanCache();
  const checkedTitles = [];
  const fetchSingleTimeout = async (url, { signal } = {}) => {
    if (url.includes('m.douban.com')) {
      return {
        url,
        body: JSON.stringify({
          total: 5,
          items: [
            { id: '92001', type: 'movie', title: '超时单项', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.6, count: 1000 } },
            { id: '92002', type: 'movie', title: '无源项一', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.5, count: 1000 } },
            { id: '92003', type: 'movie', title: '无源项二', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.4, count: 1000 } },
            { id: '92004', type: 'movie', title: '后续可播一', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.3, count: 1000 } },
            { id: '92005', type: 'movie', title: '后续可播二', year: '2024', card_subtitle: '2024 / 中国大陆 / 剧情', rating: { value: 8.2, count: 1000 } }
          ]
        })
      };
    }
    const wd = new URL(url).searchParams.get('wd') || '';
    checkedTitles.push(wd);
    if (wd === '超时单项') {
      return new Promise((_resolve, reject) => {
        // Keep the event loop alive like a real in-flight socket until the 2.5s item timeout aborts it
        const timer = setTimeout(() => reject(new Error('item timeout did not abort')), 3000);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('item timeout'), { name: 'TimeoutError' }));
        }, { once: true });
      });
    }
    if (wd.startsWith('后续可播')) {
      return { url, body: JSON.stringify({ list: [makeVodItem(2, wd, { vod_year: '2024' })] }) };
    }
    return { url, body: JSON.stringify({ list: [] }) };
  };

  const singleTimeoutRes = await callApi('/browse?kind=电影&playable=1&limit=2', { fetchText: fetchSingleTimeout });
  assert.equal(singleTimeoutRes.status, 200);
  assert.equal(singleTimeoutRes.body.partial, true, 'timed-out earlier item keeps partial: true');
  assert.deepEqual(
    singleTimeoutRes.body.results.map(r => r.title),
    ['后续可播一', '后续可播二'],
    'remaining candidates must still be checked after single item timeout'
  );
  assert.ok(checkedTitles.includes('后续可播一') && checkedTitles.includes('后续可播二'));
});

// ---------------------------------------------------------------------------
// 7. P2 #5: catalog.mjs matchesEarlyHit respects options.kind & options.year when graceMs > 0
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #5: catalog.mjs matchesEarlyHit honors options.year and options.kind when graceMs > 0', async () => {
  catalog.useSources(['ysgc', 'ffzy'], []);

  // Wrong year on fast source must not trigger GRACE abort before matching-year slower source finishes
  let slowYearAborted = false;
  const yearGroups = await catalog.searchTitles('流星花园', async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      return { url, body: JSON.stringify({ list: [makeVodItem(1, '流星花园', { vod_year: '2001', type_name: '台剧' })] }) };
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 110);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        slowYearAborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    });
    return { url, body: JSON.stringify({ list: [makeVodItem(2, '流星花园', { vod_year: '2018', type_name: '国产剧' })] }) };
  }, undefined, { year: 2018, yearSlack: 1, graceMs: 30 });

  assert.equal(slowYearAborted, false, 'wrong-year fast hit must not start GRACE timer and abort 2018 source');
  assert.ok(yearGroups.some(g => g.some(item => item.vod_year === '2018')));

  // Wrong kind on fast source must not trigger GRACE abort before matching-kind slower source finishes
  catalog.clearCache();
  let slowKindAborted = false;
  const kindGroups = await catalog.searchTitles('三体', async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      return { url, body: JSON.stringify({ list: [makeVodItem(11, '三体', { vod_year: '2023', type_name: '国产剧' })] }) };
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 110);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        slowKindAborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    });
    return { url, body: JSON.stringify({ list: [makeVodItem(12, '三体', { vod_year: '2022', type_name: '国产动漫' })] }) };
  }, undefined, { kind: '动漫', graceMs: 30 });

  assert.equal(slowKindAborted, false, 'wrong-kind fast hit must not start GRACE timer and abort matching-kind source');
  assert.ok(kindGroups.some(g => g.some(item => catalog.idOf(item) === 'ffzy:12')));
});

// ---------------------------------------------------------------------------
// 8. P2 #6: node-fetch.mjs buildProxyAuthHeader safely handles literal '%' in proxy userinfo
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #6: buildProxyAuthHeader handles literal % without throwing URIError', async t => {
  const malformedPassUrl = new URL('http://user:100%pass@proxy.example:8080');
  assert.equal(
    buildProxyAuthHeader(malformedPassUrl),
    `Basic ${Buffer.from('user:100%pass', 'utf8').toString('base64')}`
  );

  const malformedUserUrl = new URL('http://100%user:p%40ss@proxy.example:8080');
  assert.equal(
    buildProxyAuthHeader(malformedUserUrl),
    `Basic ${Buffer.from('100%user:p@ss', 'utf8').toString('base64')}`
  );

  const normalEncodedUrl = new URL('http://u%401:p%3A2@proxy.example:8080');
  assert.equal(
    buildProxyAuthHeader(normalEncodedUrl),
    `Basic ${Buffer.from('u@1:p:2', 'utf8').toString('base64')}`
  );

  // Live proxy round-trip with literal % in password
  let seenAuth = '';
  const proxyServer = http.createServer((req, res) => {
    seenAuth = req.headers['proxy-authorization'] || '';
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('proxy-percent-ok');
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxyServer.closeAllConnections?.(); proxyServer.close(); });

  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = `http://alice:100%pass@127.0.0.1:${proxyServer.address().port}`;
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
  });

  const fetched = await nodeFetchText('http://93.184.216.34/hello', { timeout: 2000 });
  assert.equal(fetched.body, 'proxy-percent-ok');
  assert.equal(seenAuth, `Basic ${Buffer.from('alice:100%pass', 'utf8').toString('base64')}`);
});

// ---------------------------------------------------------------------------
// 9. P2 #8: proxy-headers.mjs normalizePrivateCacheControl directive edge cases
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #8: normalizePrivateCacheControl strips spaced s-maxage and clamps unsafe huge max-age', () => {
  assert.equal(
    normalizePrivateCacheControl('public, s-maxage = 3600, max-age=120', 'private, no-cache', { maxAgeCap: 60 }),
    'private, max-age=60'
  );
  assert.equal(
    normalizePrivateCacheControl('S-MaxAge = 7200', 'private, no-cache', { maxAgeCap: 60 }),
    'private, no-cache'
  );
  assert.equal(
    normalizePrivateCacheControl('private = "Set-Cookie", max-age = 30', 'private, no-cache', { maxAgeCap: 60 }),
    'private, max-age = 30'
  );
  assert.equal(
    normalizePrivateCacheControl('max-age=99999999999999999999', 'private, no-cache', { maxAgeCap: 60 }),
    'private, max-age=60'
  );
  assert.equal(
    normalizePrivateCacheControl('max-age="99999999999999999999"', 'private, no-cache', { maxAgeCap: 60 }),
    'private, max-age=60'
  );
  assert.equal(
    normalizePrivateCacheControl('max-age=99999999999999999999, no-store', 'private, no-cache', { maxAgeCap: 60 }),
    'no-store'
  );
});

// ---------------------------------------------------------------------------
// 10. UX #1: catalog.getItem() checks getCachedItem + stream.mjs caches playlists across /play -> /playlist
// ---------------------------------------------------------------------------
test('v1.10.13 UX #1: /search -> /detail -> /play -> /playlist eliminates redundant ids= and M3U8 RTTs', async () => {
  catalog.useSources(['ysgc'], []);
  let idsCalls = 0;
  let m3u8Calls = 0;
  const item = makeVodItem(801, '零冗余片', {
    vod_play_url: '第1集$https://cdn.example/801/ep1.m3u8'
  });

  const fetchText = async url => {
    const u = new URL(url);
    if (url.startsWith(`${SITES.ysgc.api}?`)) {
      if (u.searchParams.has('ids')) idsCalls++;
      return { url, body: JSON.stringify({ list: [item] }) };
    }
    if (url === 'https://cdn.example/801/ep1.m3u8') {
      m3u8Calls++;
      return { url, body: PLAYLIST };
    }
    throw new Error(`unexpected ${url}`);
  };

  // 1) /search populates item cache via wd=
  const searchRes = await callApi(`/search${q({ q: '零冗余片' })}`, { fetchText });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.results[0].id, 'ysgc:801');

  // 2) /detail hits getCachedItem -> 0 ids= calls
  const detailRes = await callApi('/detail?id=ysgc:801', { fetchText });
  assert.equal(detailRes.status, 200);
  assert.equal(idsCalls, 0, '/detail after /search must hit cached item without ids= RTT');

  // 3) /play?id= hits getCachedItem (0 ids=) and fetches M3U8 once (populates playlist cache)
  const playRes = await callApi('/play?id=ysgc:801', { fetchText });
  assert.equal(playRes.status, 200);
  assert.equal(playRes.body.stream.verified, true);
  assert.equal(idsCalls, 0, '/play?id= after /search must hit cached item without ids= RTT');
  assert.equal(m3u8Calls, 1, '/play should fetch M3U8 once');

  // 4) Follow-up /playlist hits BOTH item cache and stream playlist cache -> 0 extra upstream RTTs!
  const playlistRes = await callApi(playRes.body.stream.playlist_path.replace('/api/v1', ''), { fetchText });
  assert.equal(playlistRes.status, 200);
  assert.match(playlistRes.body, /https:\/\/cdn\.example\/801\/seg1\.ts/);
  assert.equal(idsCalls, 0, '/playlist after /play must issue 0 ids= requests');
  assert.equal(m3u8Calls, 1, '/playlist after /play must issue 0 extra M3U8 requests');

  // Different maxHeight uses a distinct cache key; separate fetchText closures do not cross-contaminate
  let callsA = 0;
  let callsB = 0;
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\nlo.m3u8\n';
  const fetcherA = async url => {
    callsA++;
    return { url, body: url.endsWith('master.m3u8') ? master : PLAYLIST };
  };
  const fetcherB = async url => {
    callsB++;
    return { url, body: PLAYLIST };
  };
  const r720 = await loadPlaylist('https://cdn.example/cache/master.m3u8', 720, fetcherA);
  const r720Hit = await loadPlaylist('https://cdn.example/cache/master.m3u8', 720, fetcherA);
  assert.equal(r720.height, 720);
  assert.deepEqual(r720Hit, r720);
  assert.equal(callsA, 2, 'second loadPlaylist with same (url, maxHeight, fetcher) must hit cache');

  const r1080 = await loadPlaylist('https://cdn.example/cache/master.m3u8', 1080, fetcherA);
  assert.equal(r1080.height, 1080);
  assert.equal(callsA, 4, 'different maxHeight must not reuse 720p cache entry');

  await loadPlaylist('https://cdn.example/cache/master.m3u8', 720, fetcherB);
  assert.equal(callsB, 1, 'separate fetchText closures must not cross-contaminate playlist cache');

  // TTL expiry triggers fresh fetch
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    clearPlaylistCache();
    let ttlCalls = 0;
    const ttlFetcher = async url => {
      ttlCalls++;
      return { url, body: PLAYLIST };
    };
    await loadPlaylist('https://cdn.example/ttl.m3u8', null, ttlFetcher);
    await loadPlaylist('https://cdn.example/ttl.m3u8', null, ttlFetcher);
    assert.equal(ttlCalls, 1);
    fakeNow += PLAYLIST_CACHE_TTL_MS + 1000;
    await loadPlaylist('https://cdn.example/ttl.m3u8', null, ttlFetcher);
    assert.equal(ttlCalls, 2, 'expired playlist cache entry must refetch');
  } finally {
    Date.now = origNow;
  }
});

// ---------------------------------------------------------------------------
// 11. UX #6: /api/v1/play?id= shares a bounded probe budget across own & fallback lines
// ---------------------------------------------------------------------------
test('v1.10.13 UX #6: /play?id= shares bounded probe budget between own and fallback lines', async () => {
  catalog.useSources(['ysgc', 'ffzy'], []);

  // Part A: own probe consumes 5200ms of 6000ms budget -> fallback line hop timeout is clamped to <= 800ms
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    const seenTimeouts = [];
    const fetchBounded = async (url, { timeout } = {}) => {
      if (url.startsWith(`${SITES.ysgc.api}?`)) {
        return { url, body: JSON.stringify({ list: [makeVodItem(1, '限预算片', { vod_play_url: '第1集$https://cdn.example/own.m3u8' })] }) };
      }
      if (url.startsWith(`${SITES.ffzy.api}?`)) {
        return { url, body: JSON.stringify({ list: [makeVodItem(2, '限预算片', { vod_play_url: '第1集$https://cdn.example/alt.m3u8' })] }) };
      }
      seenTimeouts.push({ url, timeout });
      if (url.endsWith('/own.m3u8')) {
        fakeNow += 5200;
        throw createTimeoutError();
      }
      throw createTimeoutError();
    };
    const res = await callApi('/play?id=ysgc:1', { fetchText: fetchBounded });
    assert.equal(res.status, 200);
    assert.equal(res.body.id, 'ysgc:1');
    assert.equal(res.body.stream.verified, false);
    const altProbe = seenTimeouts.find(entry => entry.url.endsWith('/alt.m3u8'));
    assert.ok(altProbe, 'fallback line should still be probed with remaining 800ms budget');
    assert.ok(altProbe.timeout <= 800, `fallback line timeout (${altProbe.timeout}ms) must be clamped to remaining <= 800ms`);

    // Part B: own probe exhausts full 6000ms -> fallback search & second probe are skipped cleanly
    catalog.clearCache();
    let altSearched = false;
    let altProbed = false;
    const fetchExhausted = async url => {
      if (url.startsWith(`${SITES.ysgc.api}?`)) {
        return { url, body: JSON.stringify({ list: [makeVodItem(3, '满预算片', { vod_play_url: '第1集$https://cdn.example/own3.m3u8' })] }) };
      }
      if (url.startsWith(`${SITES.ffzy.api}?`)) {
        altSearched = true;
        return { url, body: JSON.stringify({ list: [makeVodItem(4, '满预算片', { vod_play_url: '第1集$https://cdn.example/alt4.m3u8' })] }) };
      }
      if (url.endsWith('/own3.m3u8')) {
        fakeNow += 6100;
        throw createTimeoutError();
      }
      altProbed = true;
      throw createTimeoutError();
    };
    const resExhausted = await callApi('/play?id=ysgc:3', { fetchText: fetchExhausted });
    assert.equal(resExhausted.status, 200);
    assert.equal(resExhausted.body.id, 'ysgc:3');
    assert.equal(resExhausted.body.stream.verified, false);
    assert.equal(altSearched, false, 'when own already burned full probe budget, fallback search should short-circuit');
    assert.equal(altProbed, false, 'when own already burned full probe budget, second probe must not start');
  } finally {
    Date.now = origNow;
  }
});

// ---------------------------------------------------------------------------
// 12. UX #10: Ambiguous /similar?title= & /info?title= return 409 needs_choice
// ---------------------------------------------------------------------------
test('v1.10.13 UX #10: ambiguous /similar?title= and /info?title= return 409 needs_choice with actionable paths', async () => {
  const fetchText = async url => {
    if (url.includes('/search/movie')) {
      const wd = new URL(url).searchParams.get('q');
      if (wd === '不存在同名片') return { url, body: JSON.stringify({ items: [] }) };
      return {
        url,
        body: JSON.stringify({
          items: [
            {
              target_type: 'tv',
              target: {
                id: '1920796',
                type: 'tv',
                title: '流星花园',
                year: '2001',
                card_subtitle: '2001 / 中国台湾 / 剧情 爱情 / 蔡岳勋 / 徐熙媛 言承旭',
                cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2001.jpg'
              }
            },
            {
              target_type: 'tv',
              target: {
                id: '27018285',
                type: 'tv',
                title: '流星花园',
                year: '2018',
                card_subtitle: '2018 / 中国大陆 / 剧情 爱情 / 林合隆 / 沈月 王鹤棣',
                cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2018.jpg'
              }
            }
          ]
        })
      };
    }
    if (url.includes('/movie/1920796/recommendations')) {
      return {
        url,
        body: JSON.stringify([
          { id: '1292720', type: 'movie', title: '相关推荐一', card_subtitle: '2002 / 中国台湾 / 爱情', rating: { value: 8.5, count: 5000 } }
        ])
      };
    }
    if (url.includes('/movie/1920796')) {
      return {
        url,
        body: JSON.stringify({
          id: '1920796',
          type: 'tv',
          title: '流星花园',
          year: '2001',
          genres: ['剧情', '爱情'],
          rating: { value: 8.2, count: 100000 },
          pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2001.jpg' }
        })
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  // Ambiguous /similar?title= -> 409 needs_choice with candidates & similar_path
  const ambigSim = await callApi(`/similar${q({ title: '流星花园', family: '1', limit: '5' })}`, { fetchText });
  assert.equal(ambigSim.status, 409);
  assert.equal(ambigSim.body.error.code, 'needs_choice');
  assert.equal(ambigSim.body.error.candidates.length, 2);
  assert.deepEqual(ambigSim.body.error.candidates.map(c => c.douban_id), ['1920796', '27018285']);
  assert.equal(ambigSim.body.error.candidates[0].similar_path, '/api/v1/similar?douban_id=1920796&family=1&limit=5');
  assert.equal(ambigSim.body.error.candidates[0].poster_path, '/api/v1/poster?douban_id=1920796');

  // Following candidate similar_path returns 200
  const chosenSim = await callApi(ambigSim.body.error.candidates[0].similar_path.replace('/api/v1', ''), { fetchText });
  assert.equal(chosenSim.status, 200);
  assert.equal(chosenSim.body.source.douban_id, '1920796');
  assert.deepEqual(chosenSim.body.results.map(r => r.title), ['相关推荐一']);

  // Ambiguous /info?title= -> 409 needs_choice with candidates & info_path
  const ambigInfo = await callApi(`/info${q({ title: '流星花园' })}`, { fetchText });
  assert.equal(ambigInfo.status, 409);
  assert.equal(ambigInfo.body.error.code, 'needs_choice');
  assert.equal(ambigInfo.body.error.candidates.length, 2);
  assert.equal(ambigInfo.body.error.candidates[0].info_path, '/api/v1/info?douban_id=1920796');

  const chosenInfo = await callApi(ambigInfo.body.error.candidates[0].info_path.replace('/api/v1', ''), { fetchText });
  assert.equal(chosenInfo.status, 200);
  assert.equal(chosenInfo.body.douban_id, '1920796');
  assert.equal(chosenInfo.body.year, '2001');

  // Single match via year disambiguation still returns 200; zero match still returns 404
  const singleInfo = await callApi(`/info${q({ title: '流星花园', year: '2001' })}`, { fetchText });
  assert.equal(singleInfo.status, 200);
  assert.equal(singleInfo.body.douban_id, '1920796');

  const notFoundSim = await callApi(`/similar${q({ title: '不存在同名片' })}`, { fetchText });
  assert.equal(notFoundSim.status, 404);
  assert.equal(notFoundSim.body.error.code, 'not_found');

  // Default resolveDoubanSubjectByTitleYear (used by poster.mjs) still returns null on ambiguous match
  const defaultResolved = await resolveDoubanSubjectByTitleYear('流星花园', null, null, fetchText);
  assert.equal(defaultResolved, null, 'default resolveDoubanSubjectByTitleYear must remain fail-safe null on ambiguity');
});
