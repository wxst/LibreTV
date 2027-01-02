import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { handleApi } from '../server-api/api.mjs';
import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash } from '../server-api/auth.mjs';
import * as catalog from '../server-api/catalog.mjs';
import { clearDoubanCache } from '../server-api/douban.mjs';
import { samplePrefixBytes } from '../server-api/hls-rewrite.mjs';
import { createNodeApiV1Handler } from '../server-api/node-api-adapter.mjs';
import {
  hasNonIdentityEncoding,
  parseProxyTargetPath,
  stripTransformedValidators
} from '../server-api/proxy-headers.mjs';
import {
  isStealthMode,
  isStealthProtectedPath,
  parseBooleanEnv,
  shouldEmitLogoutClearCookie,
  stealthErrorText
} from '../server-api/runtime-policy.mjs';
import { SITES } from '../server-api/shared.mjs';
import { createServer as createStandaloneServer } from '../server-api/standalone.mjs';
import { onRequest as cfMiddleware } from '../functions/_middleware.js';
import { onRequest as cfAuth } from '../functions/api/auth/[[action]].js';
import { onRequest as cfApiV1, onRequestOptions as cfApiV1Options } from '../functions/api/v1/[[path]].js';
import { onRequest as cfProxy, onRequestOptions as cfProxyOptions } from '../functions/proxy/[[path]].js';
import {
  loginCookie,
  rawHttpRequest,
  readProjectFile,
  rootDir,
  startNodeServer as startSharedNodeServer,
  stopNodeServer
} from './helpers/server.mjs';

const NODE_ONLY_SERVER_API_FILES = new Set([
  'node-fetch.mjs',
  'node-api-adapter.mjs',
  'node-net-utils.mjs',
  'standalone.mjs'
]);

const API_KEY = 'v11010-test-api-key-0123456789abcdef';
const PLAYLIST_OK = '#EXTM3U\n#EXTINF:6,\n0001.ts\n#EXT-X-ENDLIST\n';

async function loadAdFilter() {
  const src = await readProjectFile('js/hls-ad-filter.js');
  const sandbox = { window: {}, console: { warn() {} }, URL };
  vm.runInNewContext(src, sandbox);
  return sandbox.window.HlsAdFilter;
}

async function makeCfCookie(password = 'v11010-cf-pw', sessionSecret = 'v11010-cf-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

async function startNodeServer(t, extraEnv = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v11010-node-password',
    SESSION_SECRET: 'v11010-session-secret-0123456789abcdef',
    ...extraEnv
  });
  t.after(() => stopNodeServer(srv.proc));
  return srv;
}

async function collectFiles(dir, ext) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full, ext)));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      files.push(full);
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// 1. P1-01: Cross-runtime STEALTH_MODE policy across 4 CF Functions & standalone.mjs
// ---------------------------------------------------------------------------
test('v1.10.10 P1-01: runtime-policy, 4 CF Functions, and standalone.mjs enforce full STEALTH_MODE parity', async t => {
  // 1a) Shared policy unit checks
  assert.equal(parseBooleanEnv('1'), true);
  assert.equal(parseBooleanEnv('TRUE'), true);
  assert.equal(parseBooleanEnv('yes'), true);
  assert.equal(parseBooleanEnv('on'), true);
  assert.equal(parseBooleanEnv('0'), false);
  assert.equal(parseBooleanEnv(''), false);
  assert.equal(isStealthMode({ STEALTH_MODE: '1' }), true);
  assert.equal(isStealthMode({ STEALTH_MODE: '0' }), false);
  assert.equal(stealthErrorText(true, '中文', 'Neutral'), 'Neutral');
  assert.equal(stealthErrorText(false, '中文', 'Neutral'), '中文');
  assert.equal(shouldEmitLogoutClearCookie({ stealthMode: true, cookieHeader: 'other=1' }), false);
  assert.equal(shouldEmitLogoutClearCookie({ stealthMode: true, cookieHeader: `${SESSION_COOKIE_NAME}=abc` }), true);
  assert.equal(shouldEmitLogoutClearCookie({ stealthMode: false, cookieHeader: '' }), true);
  assert.equal(isStealthProtectedPath('/robots.txt'), false);
  assert.equal(isStealthProtectedPath('/'), false);
  assert.equal(isStealthProtectedPath('/VERSION.txt'), true);
  assert.equal(isStealthProtectedPath('/download/LibreTV.apk'), true);
  assert.equal(isStealthProtectedPath('/s=matrix'), true);

  const envStealth = { PASSWORD: 'v11010-cf-pw', SESSION_SECRET: 'v11010-cf-secret', STEALTH_MODE: '1' };
  const cfCookie = await makeCfCookie('v11010-cf-pw', 'v11010-cf-secret');

  // 1b) CF _middleware.js hides all stealth-protected paths when unauthenticated (404 + no-store)
  const hiddenPaths = [
    ['/VERSION.txt', 'text/plain', '202701020305'],
    ['/manifest.json', 'application/json', '{"name":"LibreTV"}'],
    ['/service-worker.js', 'application/javascript', '// sw'],
    ['/about', 'text/html', '<html>about</html>'],
    ['/about.html', 'text/html', '<html>about</html>'],
    ['/cast', 'text/html', '<html>cast</html>'],
    ['/cast.html', 'text/html', '<html>cast</html>'],
    ['/watch', 'text/html', '<html>watch</html>'],
    ['/watch.html', 'text/html', '<html>watch</html>'],
    ['/offline', 'text/html', '<html>offline</html>'],
    ['/offline.html', 'text/html', '<html>offline</html>'],
    ['/player', 'text/html', '<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>'],
    ['/player.html', 'text/html', '<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>'],
    ['/diagnostics', 'text/html', '<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>'],
    ['/diagnostics.html', 'text/html', '<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>'],
    ['/s=matrix', 'text/html', '<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>'],
    ['/download/LibreTV.apk', 'application/vnd.android.package-archive', 'PK'],
    ['/download/android-update.json', 'application/json', '{"version":"1.2.6"}']
  ];

  for (const [route, contentType, body] of hiddenPaths) {
    let nextCalled = false;
    const unauthRes = await cfMiddleware({
      request: new Request(`https://tv.example${route}`),
      env: envStealth,
      next: async () => {
        nextCalled = true;
        return new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
      }
    });
    assert.equal(unauthRes.status, 404, `unauth STEALTH_MODE=1 ${route} must return 404`);
    assert.equal(await unauthRes.text(), 'Not Found', `${route} must return neutral Not Found`);
    assert.equal(unauthRes.headers.get('cache-control'), 'no-store', `${route} 404 must be no-store`);
    assert.equal(nextCalled, false, `${route} must short-circuit before asset fetch`);

    const authRes = await cfMiddleware({
      request: new Request(`https://tv.example${route}`, {
        headers: { Cookie: cfCookie, 'If-None-Match': '"stale"' }
      }),
      env: envStealth,
      next: async req => {
        assert.equal(req.headers.get('if-none-match'), null, `${route} must strip conditional headers in stealth`);
        return new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
      }
    });
    assert.equal(authRes.status, 200, `auth STEALTH_MODE=1 ${route} must return 200`);
    assert.equal(authRes.headers.get('cache-control'), 'private, no-store', `auth STEALTH_MODE=1 ${route} must return private, no-store`);
  }

  // Homepage / and /robots.txt remain reachable unauthenticated for login UI
  for (const publicPath of ['/', '/index.html', '/robots.txt']) {
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${publicPath}`),
      env: envStealth,
      next: async () => new Response('<html>window.__ENV__.PASSWORD = "{{PASSWORD}}";</html>', {
        status: 200,
        headers: { 'Content-Type': publicPath === '/robots.txt' ? 'text/plain' : 'text/html' }
      })
    });
    assert.equal(res.status, 200, `${publicPath} must stay 200 in STEALTH_MODE=1`);
  }

  // 1c) CF functions/api/auth/[[action]].js: stealth: true post-login, suppress unauth logout Set-Cookie, neutral errors
  const unauthStatus = await cfAuth({
    request: new Request('https://tv.example/api/auth/status'),
    env: envStealth,
    params: { action: ['status'] }
  });
  assert.deepEqual(await unauthStatus.json(), { configured: true, authenticated: false });

  const authStatus = await cfAuth({
    request: new Request('https://tv.example/api/auth/status', { headers: { Cookie: cfCookie } }),
    env: envStealth,
    params: { action: ['status'] }
  });
  assert.deepEqual(await authStatus.json(), { configured: true, authenticated: true, stealth: true });

  const unauthLogout = await cfAuth({
    request: new Request('https://tv.example/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: 'other_cookie=1' }
    }),
    env: envStealth,
    params: { action: ['logout'] }
  });
  assert.equal(unauthLogout.status, 200);
  assert.equal(unauthLogout.headers.get('set-cookie'), null, 'STEALTH_MODE=1 unauth logout must not emit Set-Cookie');

  const authLogout = await cfAuth({
    request: new Request('https://tv.example/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: cfCookie }
    }),
    env: envStealth,
    params: { action: ['logout'] }
  });
  assert.equal(authLogout.status, 200);
  assert.match(authLogout.headers.get('set-cookie') || '', /libretv_session=;.*Max-Age=0/);

  const badLogin = await cfAuth({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ password: 'wrong' })
    }),
    env: envStealth,
    params: { action: ['login'] }
  });
  assert.equal(badLogin.status, 401);
  assert.deepEqual(await badLogin.json(), { ok: false, error: 'Unauthorized' });

  const badCt = await cfAuth({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hi'
    }),
    env: envStealth,
    params: { action: ['login'] }
  });
  assert.equal(badCt.status, 415);
  assert.deepEqual(await badCt.json(), { ok: false, error: 'Unsupported Media Type' });

  const crossSiteLogout = await cfAuth({
    request: new Request('https://tv.example/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }
    }),
    env: envStealth,
    params: { action: ['logout'] }
  });
  assert.equal(crossSiteLogout.status, 403);
  assert.deepEqual(await crossSiteLogout.json(), { ok: false, error: 'Forbidden' });

  const unconfiguredLogin = await cfAuth({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x' })
    }),
    env: { STEALTH_MODE: '1' },
    params: { action: ['login'] }
  });
  assert.equal(unconfiguredLogin.status, 503);
  assert.deepEqual(await unconfiguredLogin.json(), { ok: false, error: 'Service Unavailable' });

  // 1d) CF functions/api/v1/[[path]].js: stealth hides unconfigured API before OPTIONS & suppresses key_in_url
  const hiddenV1OptDirect = cfApiV1Options({
    request: new Request('https://tv.example/api/v1/search', { method: 'OPTIONS' }),
    env: { STEALTH_MODE: '1', API_KEY: '' }
  });
  assert.equal(hiddenV1OptDirect.status, 404);
  assert.equal(await hiddenV1OptDirect.text(), 'Not Found');
  assert.equal(hiddenV1OptDirect.headers.get('access-control-allow-headers'), null);

  const hiddenV1Opt = await cfApiV1({
    request: new Request('https://tv.example/api/v1/search', { method: 'OPTIONS' }),
    env: { STEALTH_MODE: '1', API_KEY: 'too-short' }
  });
  assert.equal(hiddenV1Opt.status, 404);

  const hiddenV1Get = await cfApiV1({
    request: new Request('https://tv.example/api/v1/search?q=test'),
    env: { STEALTH_MODE: '1', API_KEY: '' }
  });
  assert.equal(hiddenV1Get.status, 404);
  assert.equal(await hiddenV1Get.text(), 'Not Found');

  const stealthV1KeyInUrl = await cfApiV1({
    request: new Request(`https://tv.example/api/v1/search?q=test&key=${API_KEY}`),
    env: { STEALTH_MODE: '1', API_KEY }
  });
  assert.equal(stealthV1KeyInUrl.status, 401);
  assert.deepEqual(await stealthV1KeyInUrl.json(), {
    error: { code: 'unauthorized', message: 'Unauthorized' }
  });

  // 1e) CF functions/proxy/[[path]].js: stealth neutral 401/404 & unauth non-GET/HEAD -> 404 when no CORS_ORIGIN
  const stealthProxy401 = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`),
    env: envStealth
  });
  assert.equal(stealthProxy401.status, 401);
  assert.deepEqual(await stealthProxy401.json(), { success: false, error: 'Unauthorized' });

  for (const method of ['OPTIONS', 'POST', 'PUT', 'DELETE']) {
    const r = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`, { method }),
      env: envStealth
    });
    assert.equal(r.status, 404, `CF STEALTH_MODE=1 unauth ${method} /proxy/* without CORS_ORIGIN must return 404`);
    assert.equal(await r.text(), 'Not Found');
    assert.equal(r.headers.get('allow'), null);
  }
  const stealthProxyOptDirect = await cfProxyOptions({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`, { method: 'OPTIONS' }),
    env: envStealth
  });
  assert.equal(stealthProxyOptDirect.status, 404);

  // Authenticated OPTIONS / POST keep 204 / 405; with CORS_ORIGIN unauth OPTIONS keeps 204
  const authProxyOpt = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`, {
      method: 'OPTIONS',
      headers: { Cookie: cfCookie }
    }),
    env: envStealth
  });
  assert.equal(authProxyOpt.status, 204);
  const corsProxyOpt = await cfProxyOptions({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`, { method: 'OPTIONS' }),
    env: { ...envStealth, CORS_ORIGIN: 'https://player.example' }
  });
  assert.equal(corsProxyOpt.status, 204);
  assert.equal(corsProxyOpt.headers.get('access-control-allow-origin'), 'https://player.example');

  // 1f) server-api/standalone.mjs passes STEALTH_MODE & neutral error text to createNodeApiV1Handler
  const standalone = createStandaloneServer({ apiKey: API_KEY, stealthMode: '1' });
  await new Promise(resolve => standalone.listen(0, '127.0.0.1', resolve));
  t.after(() => { standalone.closeAllConnections?.(); standalone.close(); });
  const apiPort = standalone.address().port;

  const stKeyInUrl = await rawHttpRequest({ port: apiPort, path: `/api/v1/search?q=test&key=${API_KEY}` });
  assert.equal(stKeyInUrl.status, 401);
  assert.deepEqual(JSON.parse(stKeyInUrl.body), { error: { code: 'unauthorized', message: 'Unauthorized' } });

  const stTrace = await rawHttpRequest({ port: apiPort, method: 'TRACE', path: '/api/v1/search' });
  assert.equal(stTrace.status, 405);
  assert.deepEqual(JSON.parse(stTrace.body), { error: { code: 'method_not_allowed', message: 'Method Not Allowed' } });

  // Standalone with stealthMode=1 and missing/short apiKey hides /api/v1/* with 404 even on OPTIONS
  const hiddenStandalone = createStandaloneServer({ apiKey: '', stealthMode: '1' });
  await new Promise(resolve => hiddenStandalone.listen(0, '127.0.0.1', resolve));
  t.after(() => { hiddenStandalone.closeAllConnections?.(); hiddenStandalone.close(); });
  const hiddenPort = hiddenStandalone.address().port;
  assert.equal((await rawHttpRequest({ port: hiddenPort, method: 'OPTIONS', path: '/api/v1/search' })).status, 404);
  assert.equal((await rawHttpRequest({ port: hiddenPort, path: '/api/v1' })).status, 404);
});

// ---------------------------------------------------------------------------
// 2. P1-02: js/hls-ad-filter.js prefixed incrementing counter exemption
// ---------------------------------------------------------------------------
test('v1.10.10 P1-02: hls-ad-filter exempts prefixed incrementing counter segments (seg0.ts..seg1019.ts) while still catching real ads', async () => {
  const filter = await loadAdFilter();
  const base = 'https://cdn.example/vod/ep01/index.m3u8';
  const hdr = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0'];
  const mkSegs = (start, end, fmt, dur = 5) => {
    const out = [];
    for (let i = start; i <= end; i++) {
      out.push(`#EXTINF:${dur.toFixed(6)},`, fmt(i));
    }
    return out;
  };

  // 2a) seg0.ts..seg1019.ts with discontinuities at intro & outro: 3-digit share >= 80%, must remove 0 segments
  const cleanCounter = [
    ...hdr,
    ...mkSegs(0, 9, i => `seg${i}.ts`),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(10, 999, i => `seg${i}.ts`),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(1000, 1019, i => `seg${i}.ts`),
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resClean = filter.filterPlaylist(cleanCounter, base);
  assert.equal(resClean.removedSegments, 0, 'prefixed counter series seg0..seg1019 must not lose intro/outro segments');
  assert.equal(resClean.content, cleanCounter, 'clean playlist must be returned byte-for-byte');

  // 2b) %03d overflow (chunk_000.ts..chunk_999.ts + chunk_1000.ts..chunk_1020.ts) across discontinuity
  const overflowCounter = [
    ...hdr,
    ...mkSegs(0, 999, i => `chunk_${String(i).padStart(3, '0')}.ts`),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(1000, 1020, i => `chunk_${i}.ts`),
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resOverflow = filter.filterPlaylist(overflowCounter, base);
  assert.equal(resOverflow.removedSegments, 0, '%03d overflow tail must not be mistaken for foreign ad');
  assert.equal(resOverflow.content, overflowCounter);

  // 2c) Cross-host ad spliced into seg0.ts..seg1019.ts is STILL removed while keeping all 1020 main segments
  const withCrossHostAd = [
    ...hdr,
    ...mkSegs(0, 9, i => `seg${i}.ts`),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(0, 3, i => `https://ads.example.net/spot/ad${i}.ts`, 3),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(10, 1019, i => `seg${i}.ts`),
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resCrossAd = filter.filterPlaylist(withCrossHostAd, base);
  assert.equal(resCrossAd.removedSegments, 4);
  assert.doesNotMatch(resCrossAd.content, /ads\.example\.net/);
  assert.match(resCrossAd.content, /\nseg0\.ts\n/);
  assert.match(resCrossAd.content, /\nseg1019\.ts\n/);

  // 2d) Fixed-width zero-padded episode (vid_0001..vid_0500) + same-prefix short ad (vid_1..vid_3) STILL caught
  const paddedWithSamePrefixAd = [
    ...hdr,
    ...mkSegs(1, 200, i => `vid_${String(i).padStart(4, '0')}.ts`),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(1, 3, i => `vid_${i}.ts`, 3),
    '#EXT-X-DISCONTINUITY',
    ...mkSegs(201, 500, i => `vid_${String(i).padStart(4, '0')}.ts`),
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resSamePrefixAd = filter.filterPlaylist(paddedWithSamePrefixAd, base);
  assert.equal(resSamePrefixAd.removedSegments, 3, 'short same-prefix ad spliced into zero-padded series must still be removed');
  assert.doesNotMatch(resSamePrefixAd.content, /\nvid_[1-3]\.ts\n/);
});

// ---------------------------------------------------------------------------
// 3. P1-03: /api/v1/browse?playable=1 marks partial=true on per-item abort, budget timeout & upstream_unavailable
// ---------------------------------------------------------------------------
test('v1.10.10 P1-03: /browse?playable=1 returns partial: true on source timeout/abort and upstream_unavailable', async t => {
  t.after(() => {
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
    catalog.clearCache();
    clearDoubanCache();
  });

  const callBrowse = (query, fetchText, signal) => handleApi(
    new Request(`https://site.example/api/v1/browse?${query}`, {
      headers: { Authorization: `Bearer ${API_KEY}` }
    }),
    { apiKey: API_KEY, fetchText, signal }
  );

  const makeCandidates = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    id: String(80000 + i),
    type: 'movie',
    title: `${prefix}${i}`,
    year: '2024',
    card_subtitle: '2024 / 中国大陆 / 剧情 / 导演 / 演员',
    rating: { value: 8.6, count: 1000 },
    pic: { normal: `https://img3.doubanio.com/view/photo/s_ratio_poster/public/p${i}.jpg` }
  }));

  // 3a) All upstream VOD sources fail fast -> searchTitles throws upstream_unavailable -> partial MUST be true
  catalog.clearCache();
  clearDoubanCache();
  catalog.useSources(['ysgc'], ['ffzy']);
  {
    const fetchText = async url => {
      if (url.includes('m.douban.com')) {
        return { url, body: JSON.stringify({ total: 3, items: makeCandidates('全挂影片', 3) }) };
      }
      throw new Error('HTTP 502 upstream down');
    };
    const res = await callBrowse('kind=电影&playable=1&limit=3', fetchText);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.results, []);
    assert.equal(data.partial, true, 'all-source upstream_unavailable must set partial: true');
  }

  // 3b) All sources abort via outer/per-item timeout while returning empty -> partial MUST be true
  catalog.clearCache();
  clearDoubanCache();
  catalog.useSources(['ysgc'], []);
  {
    const outer = new AbortController();
    const fetchText = async (url, { signal } = {}) => {
      if (url.includes('m.douban.com')) {
        return { url, body: JSON.stringify({ total: 3, items: makeCandidates('中止影片', 3) }) };
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      return new Promise((_, reject) => {
        const timer = setTimeout(() => {
          outer.abort(new Error('deadline'));
        }, 15);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    };
    const res = await callBrowse('kind=电影&playable=1&limit=3', fetchText, outer.signal);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.results, []);
    assert.equal(data.partial, true, 'aborted source search must set partial: true instead of false');
  }

  // 3c) Clean empty source responses (within budget, no errors) still report partial: false
  catalog.clearCache();
  clearDoubanCache();
  catalog.useSources(['ysgc'], []);
  {
    const fetchText = async url => {
      if (url.includes('m.douban.com')) {
        return { url, body: JSON.stringify({ total: 2, items: makeCandidates('无片源', 2) }) };
      }
      return { url, body: JSON.stringify({ list: [] }) };
    };
    const res = await callBrowse('kind=电影&playable=1&limit=2', fetchText);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.results, []);
    assert.equal(data.partial, false, 'verified empty sources must keep partial: false');
  }
});

// ---------------------------------------------------------------------------
// 4. P1-04: episodeNumber strips resolution tags & /play fallback_episode preserves episode on cold switch
// ---------------------------------------------------------------------------
test('v1.10.10 P1-04: episodeNumber ignores resolution tags and /play switch_line_path preserves exact episode via fallback_episode', async t => {
  t.after(() => {
    catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
    catalog.clearCache();
  });

  // 4a) episodeNumber strips resolution & frame-rate tags while keeping genuine episode numbers
  for (const label of ['HD720P', 'HD1080P', 'BD1080p中字', '4K', 'UHD4K', 'HDR4K臻彩', '2K', '8K', '2160p', '1440p', '480p', '360p', '1080i', '4K 60fps']) {
    assert.equal(catalog.episodeNumber(label), null, `episodeNumber(${label}) must be null`);
  }
  assert.equal(catalog.episodeNumber('第1集 1080P'), 1);
  assert.equal(catalog.episodeNumber('第12集(4K)'), 12);
  assert.equal(catalog.episodeNumber('03 720p'), 3);
  assert.equal(catalog.episodeNumber('第720集'), 720);
  assert.equal(catalog.episodeNumber('第4集'), 4);

  const hdMovieEps = [
    { name: 'HD720P', url: 'https://cdn.example/720.m3u8' },
    { name: 'HD1080P', url: 'https://cdn.example/1080.m3u8' }
  ];
  assert.equal(catalog.findEpisode(hdMovieEps, '1'), 0);
  assert.equal(catalog.findEpisode(hdMovieEps, '2'), 1);
  assert.equal(catalog.findEpisode(hdMovieEps, '720'), -1);

  const uhdMovieEps = [
    { name: 'HD1080P', url: 'https://cdn.example/1080.m3u8' },
    { name: '4K', url: 'https://cdn.example/4k.m3u8' }
  ];
  assert.equal(catalog.findEpisode(uhdMovieEps, '1'), 0);
  assert.equal(catalog.findEpisode(uhdMovieEps, '4'), -1, 'episode=4 must not falsely match 4K');
  assert.equal(catalog.findEpisode(uhdMovieEps, '4K'), 1, 'exact 4K match must still work');

  // 4b) /play parameter validation for fallback_episode
  const callApi = (apiPath, fetchText = async () => { throw new Error('unused'); }) => handleApi(
    new Request(`https://site.example/api/v1${apiPath}`, { headers: { Authorization: `Bearer ${API_KEY}` } }),
    { apiKey: API_KEY, fetchText }
  );
  const badWithoutId = await callApi('/play?title=测试&fallback_episode=第1期下');
  assert.equal(badWithoutId.status, 400);
  assert.equal((await badWithoutId.json()).error.code, 'invalid_parameter');

  const badWithoutFallbackTitle = await callApi('/play?id=ysgc:1&index=2&fallback_episode=第1期下');
  assert.equal(badWithoutFallbackTitle.status, 400);
  assert.equal((await badWithoutFallbackTitle.json()).error.code, 'invalid_parameter');

  // 4c) Cold-cache switch_line_path for variety ("第1期下") and drama with "先导片"
  catalog.clearCache();
  catalog.useSources(['ysgc', 'ffzy'], []);
  {
    const varietyA = {
      vod_id: '701',
      vod_name: '冷缓存综艺',
      vod_year: '2025',
      type_name: '大陆综艺',
      vod_play_from: 'm3u8',
      vod_play_url: '第1期上$https://cdn.example/a/1a.m3u8#第1期下$https://cdn.example/a/1b.m3u8#第2期上$https://cdn.example/a/2a.m3u8'
    };
    const varietyB = {
      vod_id: '702',
      vod_name: '冷缓存综艺',
      vod_year: '2025',
      type_name: '大陆综艺',
      vod_play_from: 'm3u8',
      vod_play_url: '第1期上$https://cdn.example/b/1a.m3u8#第1期下$https://cdn.example/b/1b.m3u8#第2期上$https://cdn.example/b/2a.m3u8'
    };
    const fetchText = async url => {
      if (url.startsWith(`${SITES.ysgc.api}?`)) return { url, body: JSON.stringify({ list: [varietyA] }) };
      if (url.startsWith(`${SITES.ffzy.api}?`)) return { url, body: JSON.stringify({ list: [varietyB] }) };
      return { url, body: PLAYLIST_OK };
    };
    const first = await (await callApi('/play?title=%E5%86%B7%E7%BC%93%E5%AD%98%E7%BB%BC%E8%89%BA&episode=%E7%AC%AC1%E6%9C%9F%E4%B8%8B', fetchText)).json();
    assert.equal(first.episode.name, '第1期下');
    assert.equal(first.episode.index, 2);
    const switchUrl = new URL(`https://site.example${first.switch_line_path}`);
    assert.equal(switchUrl.searchParams.get('fallback_episode'), '第1期下');

    // Simulate CF stateless / cold cache before following switch_line_path
    catalog.clearCache();
    const switchedRes = await callApi(first.switch_line_path.replace('/api/v1', ''), fetchText);
    assert.equal(switchedRes.status, 200);
    const switched = await switchedRes.json();
    assert.notEqual(switched.id, first.id);
    assert.equal(switched.episode.name, '第1期下', 'cold-cache variety switch must stay on 第1期下 instead of jumping to 第2期上');
  }

  // Drama with 先导片 on source A vs without 先导片 on source B
  catalog.clearCache();
  catalog.useSources(['ysgc', 'ffzy'], []);
  {
    const dramaA = {
      vod_id: '801',
      vod_name: '先导剧',
      vod_year: '2025',
      type_name: '国产剧',
      vod_play_from: 'm3u8',
      vod_play_url: '先导片$https://cdn.example/d/0.m3u8#第1集$https://cdn.example/d/1.m3u8#第2集$https://cdn.example/d/2.m3u8'
    };
    const dramaB = {
      vod_id: '802',
      vod_name: '先导剧',
      vod_year: '2025',
      type_name: '国产剧',
      vod_play_from: 'm3u8',
      vod_play_url: '第1集$https://cdn.example/db/1.m3u8#第2集$https://cdn.example/db/2.m3u8'
    };
    const fetchText = async url => {
      if (url.startsWith(`${SITES.ysgc.api}?`)) return { url, body: JSON.stringify({ list: [dramaA] }) };
      if (url.startsWith(`${SITES.ffzy.api}?`)) return { url, body: JSON.stringify({ list: [dramaB] }) };
      return { url, body: PLAYLIST_OK };
    };
    const res = await callApi('/play?id=ysgc:801&index=2&fallback_title=%E5%85%88%E5%AF%BC%E5%89%A7&fallback_year=2025&fallback_kind=%E5%89%A7%E9%9B%86&fallback_episode=%E7%AC%AC1%E9%9B%86&exclude=ysgc:801', fetchText);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.id, 'ffzy:802');
    assert.equal(data.episode.name, '第1集', 'cold-cache switch with 先导片 offset must resolve to 第1集');
    assert.equal(data.episode.index, 1);
  }

  // Single-episode movie with different quality label (HD1080P -> 超清) still switches on cold cache
  catalog.clearCache();
  catalog.useSources(['ysgc', 'ffzy'], []);
  {
    const movieB = {
      vod_id: '902',
      vod_name: '单集电影',
      vod_year: '2025',
      type_name: '动作片',
      vod_play_from: 'm3u8',
      vod_play_url: '超清$https://cdn.example/mb/1.m3u8'
    };
    const fetchText = async url => {
      if (url.startsWith(`${SITES.ffzy.api}?`)) return { url, body: JSON.stringify({ list: [movieB] }) };
      if (url.startsWith(`${SITES.ysgc.api}?`)) return { url, body: JSON.stringify({ list: [] }) };
      return { url, body: PLAYLIST_OK };
    };
    const res = await callApi('/play?id=ysgc:901&index=1&fallback_title=%E5%8D%95%E9%9B%86%E7%94%B5%E5%BD%B1&fallback_year=2025&fallback_kind=%E7%94%B5%E5%BD%B1&fallback_episode=HD1080P&exclude=ysgc:901', fetchText);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.id, 'ffzy:902');
    assert.equal(data.episode.name, '超清');
  }
});

// ---------------------------------------------------------------------------
// 5. P2-01 & P2-02 & HLS simplification: implicit BYTERANGE offset & multi-KEYFORMAT syncEmittedKeys
// ---------------------------------------------------------------------------
test('v1.10.10 P2-01 & P2-02: hls-ad-filter rewrites implicit BYTERANGE offsets, fails safe when underivable, and clears stale KEYFORMAT', async () => {
  const filter = await loadAdFilter();
  const base = 'https://cdn.example/vod/single/index.m3u8';

  // 5a) P2-01: Single-file implicit #EXT-X-BYTERANGE with lookalike ad break removed
  const part1 = [];
  for (let i = 0; i < 35; i++) {
    const dur = i % 4 === 3 ? '3.128122' : '4.170833'; // 23.976 fps grid (~137s >= CONTENT_MIN_SECONDS=120)
    part1.push(`#EXTINF:${dur},`, i === 0 ? '#EXT-X-BYTERANGE:100000@0' : '#EXT-X-BYTERANGE:100000', 'ep.mp4');
  }
  const adBreak = [
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:5.933333,',
    '#EXT-X-BYTERANGE:50000',
    'ep.mp4',
    '#EXTINF:3.333333,',
    '#EXT-X-BYTERANGE:60000',
    'ep.mp4',
    '#EXT-X-DISCONTINUITY'
  ];
  const part2 = [];
  for (let i = 0; i < 35; i++) {
    const dur = i % 4 === 3 ? '3.128122' : '4.170833';
    part2.push(`#EXTINF:${dur},`, '#EXT-X-BYTERANGE:100000', 'ep.mp4');
  }
  const byteRangePlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    ...part1,
    ...adBreak,
    ...part2,
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');

  const resBr = filter.filterPlaylist(byteRangePlaylist, base);
  assert.equal(resBr.removedSegments, 2);
  // First segment after the removed 50000+60000 ad block must carry explicit @3610000 (35*100000 + 110000)
  const lines = resBr.content.split('\n');
  const discIdx = lines.indexOf('#EXT-X-DISCONTINUITY');
  assert.ok(discIdx > 0);
  assert.equal(lines[discIdx + 2], '#EXT-X-BYTERANGE:100000@3610000', 'first kept implicit BYTERANGE after ad removal must become explicit @origOffset');
  // Next contiguous segment stays implicit
  assert.equal(lines[discIdx + 5], '#EXT-X-BYTERANGE:100000', 'subsequent contiguous implicit BYTERANGE may remain implicit');

  // 5a-pre) Pre-roll lookalike ad on same file with implicit BYTERANGE on first kept segment -> explicit @110000
  const preRollBrPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:5.933333,',
    '#EXT-X-BYTERANGE:50000@0',
    'ep.mp4',
    '#EXTINF:3.333333,',
    '#EXT-X-BYTERANGE:60000',
    'ep.mp4',
    '#EXT-X-DISCONTINUITY',
    ...part2,
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resPreBr = filter.filterPlaylist(preRollBrPlaylist, base);
  assert.equal(resPreBr.removedSegments, 2);
  const preLines = resPreBr.content.split('\n');
  const firstBrLine = preLines.find(line => line.startsWith('#EXT-X-BYTERANGE:'));
  assert.equal(firstBrLine, '#EXT-X-BYTERANGE:100000@110000', 'first kept implicit BYTERANGE after pre-roll ad removal must become explicit @110000');

  // 5b) P2-01 fail-safe: underivable implicit BYTERANGE on kept segment returns unchanged
  const underivablePlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    ...part1.map((line, idx) => (idx === 1 ? '#EXT-X-BYTERANGE:100000' : line)), // first segment missing @0!
    ...adBreak,
    ...part2,
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const resFailSafe = filter.filterPlaylist(underivablePlaylist, base);
  assert.equal(resFailSafe.removedSegments, 0, 'underivable implicit BYTERANGE must fail safe and return unchanged');
  assert.equal(resFailSafe.content, underivablePlaylist);

  // 5c) P2-02: Multi-KEYFORMAT -> METHOD=NONE + single KEYFORMAT after ad block emits METHOD=NONE
  const segName = i => `a1b2c3d4e5f6a7b8${String(i).padStart(6, '0')}.m4s`;
  const mkSegs = (count, offset, fn = i => segName(offset + i), dur = 6) =>
    Array.from({ length: count }, (_, i) => [`#EXTINF:${dur.toFixed(6)},`, fn(i)]).flat();
  const multiFmtPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key",IV=0x11111111111111111111111111111111',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key",KEYFORMAT="com.apple.streamingkeydelivery"',
    ...mkSegs(20, 0),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    ...mkSegs(4, 0, i => `https://ads.example.net/spot/ad${i}.m4s`, 3),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key",IV=0x11111111111111111111111111111111',
    ...mkSegs(20, 20),
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');

  const resMultiFmt = filter.filterPlaylist(multiFmtPlaylist, base);
  assert.equal(resMultiFmt.removedSegments, 4);
  const outLines = resMultiFmt.content.split('\n');
  const outDisc = outLines.indexOf('#EXT-X-DISCONTINUITY');
  assert.ok(outDisc > 0);
  const afterDisc = outLines.slice(outDisc + 1, outDisc + 6);
  const nonePos = afterDisc.indexOf('#EXT-X-KEY:METHOD=NONE');
  const aesPos = afterDisc.findIndex(line => line.startsWith('#EXT-X-KEY:METHOD=AES-128'));
  assert.ok(nonePos >= 0, 'must emit #EXT-X-KEY:METHOD=NONE to clear stale com.apple.streamingkeydelivery KEYFORMAT');
  assert.ok(aesPos > nonePos, 'must re-emit active identity key after METHOD=NONE');

  // 5d) Structural checks: zero external deps & dead branch removed & syncEmittedKeys extracted
  const hlsSrc = await readProjectFile('js/hls-ad-filter.js');
  assert.doesNotMatch(hlsSrc, /\b(?:import|require)\s*\(/);
  assert.doesNotMatch(hlsSrc, /^\s*import\s+/m);
  assert.match(hlsSrc, /const syncEmittedKeys\s*=/);
  assert.doesNotMatch(hlsSrc, /if\s*\(\s*KEY_TAG\.test\(line\)\s*\)\s*\{\s*const parsedKey/);
});

// ---------------------------------------------------------------------------
// 6. P2-03: server.mjs isInternalUpstreamHost / getExpectedRequestOrigin under reverse proxies
// ---------------------------------------------------------------------------
test('v1.10.10 P2-03: server.mjs honors X-Forwarded-Host for internal upstream Hosts while keeping real Host priority', async t => {
  // 6a) TRUST_PROXY=auto (loopback): local Nginx with Host: 127.0.0.1:<port> + XFH succeeds; real Host still beats forged XFH
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'auto' });
    const cookie = await loginCookie(port, 'v11010-node-password');

    const localNginxOk = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'tv.example.com',
        Origin: 'https://tv.example.com',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(localNginxOk.status, 200, 'TRUST_PROXY=auto with loopback Host must accept matching X-Forwarded-Host');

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
    assert.equal(forgedXfh.status, 403, 'non-internal Host must beat forged X-Forwarded-Host under TRUST_PROXY=auto');
  }

  // 6b) TRUST_PROXY=1 (always): private IP Host & single-label Docker service Host adopt XFH; public Host/IP beats forged XFH
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: '1' });
    const cookie = await loginCookie(port, 'v11010-node-password');

    for (const internalHost of ['172.18.0.2:8080', '10.0.10.5:8080', 'libretv:8080', '[fd00::2]:8080']) {
      const ok = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/logout',
        headers: {
          Host: internalHost,
          Cookie: cookie,
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'tv.example.com',
          Origin: 'https://tv.example.com',
          'Sec-Fetch-Site': 'same-origin'
        }
      });
      assert.equal(ok.status, 200, `TRUST_PROXY=1 with internal Host=${internalHost} must accept X-Forwarded-Host`);
    }

    for (const publicHost of ['tv.example.com', '8.8.8.8:8080', '[2606:4700:4700::1111]:8080']) {
      const blocked = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/logout',
        headers: {
          Host: publicHost,
          Cookie: cookie,
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'evil.example',
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'same-origin'
        }
      });
      assert.equal(blocked.status, 403, `TRUST_PROXY=1 with public Host=${publicHost} must reject forged X-Forwarded-Host`);
    }
  }

  // 6c) TRUST_PROXY=private (list): Docker single-label service name Host: libretv:8080 also adopts XFH
  {
    const { port } = await startNodeServer(t, { TRUST_PROXY: 'private' });
    const cookie = await loginCookie(port, 'v11010-node-password');
    const dockerSvcOk = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: {
        Host: 'libretv:8080',
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'tv.example.com',
        Origin: 'https://tv.example.com',
        'Sec-Fetch-Site': 'same-origin'
      }
    });
    assert.equal(dockerSvcOk.status, 200, 'TRUST_PROXY=private with Docker service Host must accept X-Forwarded-Host');
  }
});

// ---------------------------------------------------------------------------
// 7. P2-04: node-api-adapter returns 401 (not 405) for non-ASCII auth headers
// ---------------------------------------------------------------------------
test('v1.10.10 P2-04: node-api-adapter treats non-ASCII Authorization/X-API-Key headers as 401 unauthorized instead of 405', async () => {
  const handler = createNodeApiV1Handler({ apiKey: API_KEY });

  const runMock = async ({ method = 'GET', url = '/api/v1/search?q=test', headers = {} }) => {
    const req = Object.assign(new EventEmitter(), { method, url, headers });
    const resHeaders = {};
    let bodyBuf = Buffer.alloc(0);
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableEnded: false,
      destroyed: false,
      setHeader(k, v) { resHeaders[k.toLowerCase()] = String(v); },
      getHeader(k) { return resHeaders[k.toLowerCase()]; },
      hasHeader(k) { return Object.hasOwn(resHeaders, k.toLowerCase()); },
      removeHeader(k) { delete resHeaders[k.toLowerCase()]; },
      end(chunk) {
        if (chunk) bodyBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this.writableEnded = true;
      }
    });
    await handler(req, res);
    return { status: res.statusCode, headers: resHeaders, body: JSON.parse(bodyBuf.toString('utf8')) };
  };

  const nonAsciiBearer = await runMock({ headers: { authorization: 'Bearer 你的密钥' } });
  assert.equal(nonAsciiBearer.status, 401, 'non-ASCII Authorization must return 401, never 405');
  assert.equal(nonAsciiBearer.body.error.code, 'unauthorized');
  assert.equal(nonAsciiBearer.headers['www-authenticate'], 'Bearer');

  const nonAsciiApiKey = await runMock({ headers: { 'x-api-key': '密钥🔑' } });
  assert.equal(nonAsciiApiKey.status, 401, 'non-ASCII X-API-Key must return 401, never 405');
  assert.equal(nonAsciiApiKey.body.error.code, 'unauthorized');
  assert.equal(nonAsciiApiKey.headers['www-authenticate'], 'Bearer');

  // Invalid X-API-Key must not fall back to valid Authorization
  const mixedBadKey = await runMock({
    headers: { authorization: `Bearer ${API_KEY}`, 'x-api-key': '你的密钥' }
  });
  assert.equal(mixedBadKey.status, 401);

  // Forbidden method still returns 405
  const traceRes = await runMock({ method: 'TRACE' });
  assert.equal(traceRes.status, 405);
  assert.equal(traceRes.body.error.code, 'method_not_allowed');
});

// ---------------------------------------------------------------------------
// 8. P2-05 & CF Proxy simplification: limitStreamBytes exact boundary, 144 B sniff fake-M3U8 502, shared helpers
// ---------------------------------------------------------------------------
test('v1.10.10 P2-05: CF proxy cancels immediately on exact 2 MiB probe boundary, rejects >2 MiB fake M3U8 with 502 at 144 B, and shares zero-node helpers', async t => {
  const cfCookie = await makeCfCookie();
  const env = { PASSWORD: 'v11010-cf-pw', SESSION_SECRET: 'v11010-cf-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  // 8a) Shared helper unit checks
  assert.deepEqual(
    Array.from(samplePrefixBytes([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])], 4)),
    [1, 2, 3, 4]
  );
  assert.equal(hasNonIdentityEncoding('gzip'), true);
  assert.equal(hasNonIdentityEncoding('identity'), false);
  assert.equal(hasNonIdentityEncoding(''), false);

  const hdrObj = { etag: '"1"', 'content-md5': 'abc', 'accept-ranges': 'bytes', 'content-type': 'text/plain' };
  stripTransformedValidators(hdrObj);
  assert.equal(hdrObj.etag, undefined);
  assert.equal(hdrObj['content-md5'], undefined);
  assert.equal(hdrObj['accept-ranges'], undefined);
  assert.equal(hdrObj['content-type'], 'text/plain');

  assert.equal(parseProxyTargetPath('/proxy/').reason, 'not_found');
  assert.equal(parseProxyTargetPath('/proxy/https://cdn.example/a.ts').reason, 'not_found');
  assert.equal(parseProxyTargetPath('/proxy/not-a-url').reason, 'invalid_url');
  assert.equal(parseProxyTargetPath('/proxy/%E0%A4%A').reason, 'invalid_encoding');
  assert.equal(
    parseProxyTargetPath(`/proxy/${encodeURIComponent('https://u:p@cdn.example/a.m3u8#frag')}`).targetUrl,
    'https://cdn.example/a.m3u8'
  );

  // Unencoded slash on CF proxy now aligns with Node (404)
  const unencodedSlash = await cfProxy({
    request: new Request('https://tv.example/proxy/https://cdn.example/a.ts', { headers: { Cookie: cfCookie } }),
    env
  });
  assert.equal(unencodedSlash.status, 404);

  // 8b) Exact 2 MiB probe boundary: two 1 MiB chunks (highWaterMark: 0 so pull === reader.read()) -> cancels immediately with 0 extra reads
  {
    let pullCount = 0;
    let cancelled = false;
    const oneMb = new Uint8Array(1024 * 1024).fill(0x5a);
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        pullCount++;
        if (pullCount <= 2) {
          controller.enqueue(oneMb);
          return;
        }
        throw new Error('limitStreamBytes must not pull a 3rd chunk after reaching exact 2 MiB');
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 }), { status: 206, headers: { 'Content-Type': 'video/mp2t', 'Content-Range': 'bytes 0-2097151/10000000' } });

    const probeRes = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/speed.ts')}?probe=1`, {
        headers: { Cookie: cfCookie, Range: 'bytes=0-2097151' }
      }),
      env
    });
    assert.equal(probeRes.status, 206);
    const buf = new Uint8Array(await probeRes.arrayBuffer());
    assert.equal(buf.byteLength, 2 * 1024 * 1024);
    assert.equal(pullCount, 2, 'must stop immediately on exact 2 MiB without an extra reader.read()');
    assert.equal(cancelled, true, 'must cancel upstream reader immediately on exact boundary');
  }

  // 8c) >2 MiB fake M3U8 (Content-Type: application/vnd.apple.mpegurl, HTML body) returns 502 at 144 B sniff (never 413)
  {
    let pulls = 0;
    let cancelled = false;
    const htmlChunk = new TextEncoder().encode('<!doctype html><html><body>Access Denied</body></html>' + 'x'.repeat(256 * 1024));
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls > 10) {
          controller.close();
          return;
        }
        controller.enqueue(htmlChunk);
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 }), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(htmlChunk.byteLength * 10)
      }
    });

    const fakeM3u8Res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/fake.m3u8')}`, {
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(fakeM3u8Res.status, 502, 'oversized fake M3U8 must return 502 at 144 B sniff, not 413');
    assert.equal(pulls, 1, 'must stop on first chunk during 144 B sniff without reading 2 MiB');
    assert.equal(cancelled, true, 'must cancel upstream reader immediately on fake M3U8');
  }

  // 8d) Structural deduplication & Workers zero node:* redline
  const cfProxySrc = await readProjectFile('functions/proxy/[[path]].js');
  const serverSrc = await readProjectFile('server.mjs');
  assert.doesNotMatch(cfProxySrc, /function\s+samplePrefixBytes\b/);
  assert.doesNotMatch(cfProxySrc, /function\s+getTargetUrlFromPath\b/);
  assert.doesNotMatch(cfProxySrc, /\breadResponseTextWithLimit\b/);
  assert.doesNotMatch(serverSrc, /function\s+readSniffSample\b/);
  assert.doesNotMatch(serverSrc, /function\s+parseBooleanEnv\b/);

  const serverApiFiles = await collectFiles(path.join(rootDir, 'server-api'), '.mjs');
  const functionFiles = await collectFiles(path.join(rootDir, 'functions'), '.js');
  for (const fullPath of [...serverApiFiles, ...functionFiles]) {
    const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (rel.startsWith('server-api/') && NODE_ONLY_SERVER_API_FILES.has(path.basename(rel))) continue;
    const src = await readProjectFile(rel);
    assert.doesNotMatch(src, /from\s+['"]node:|import\s*\(\s*['"]node:/, `${rel} must never import node:*`);
  }
});
