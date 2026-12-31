import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';

import { loginCookie, rawHttpRequest, readProjectFile, rootDir, waitForServer } from './helpers/server.mjs';

// ---------------------------------------------------------------------------
// 1. P0-1 & P1-3: Cloudflare _middleware.js allowlist, traversal, exact HTML
//    media type, If-None-Match stripping, baseline headers, and isHttpsRequest ||
// ---------------------------------------------------------------------------
test('v1.8.2 CF _middleware.js enforces web allowlist, exact text/html MIME, 304 strip, and HTTPS || check', async () => {
  const { onRequest } = await import('../functions/_middleware.js');

  // 1a) Non-web source/config/script paths and traversal sequences return 404 without calling next()
  const blockedPaths = [
    '/server.mjs',
    '/package.json',
    '/android/app/build.gradle',
    '/scripts/deploy-vps.sh',
    '/functions/_middleware.js',
    '/test/security-auth.test.mjs',
    '/.env',
    '/.git/HEAD',
    '/js/../server.mjs',
    '/js/%2e%2e/server.mjs',
    '/js/%252e%252e/server.mjs',
    '/js//config.js',
    '/js/config.js/',
    '/api/%2e%2e/server.mjs',
    '/s=foo/bar'
  ];
  for (const blockedPath of blockedPaths) {
    let nextCalled = false;
    const res = await onRequest({
      request: new Request(`https://tv.example${blockedPath}`),
      env: { PASSWORD: 'pw' },
      next: async () => {
        nextCalled = true;
        return new Response('should-not-leak', { status: 200 });
      }
    });
    assert.equal(res.status, 404, `expected 404 for ${blockedPath}`);
    assert.equal(nextCalled, false, `next() must not be called for ${blockedPath}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  }

  // 1b) image/svg+xml; note=text/html and octet-stream; note=text/html are NOT rewritten as HTML
  for (const trickyType of ['image/svg+xml; note=text/html', 'application/octet-stream; note=text/html']) {
    const rawBody = '<svg><!-- {{PASSWORD}} --></svg>';
    const res = await onRequest({
      request: new Request('https://tv.example/image/logo.svg'),
      env: { PASSWORD: 'pw' },
      next: async () => new Response(rawBody, {
        status: 200,
        headers: { 'Content-Type': trickyType }
      })
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), rawBody, `${trickyType} must not be rewritten as HTML`);
    assert.equal(res.headers.get('content-security-policy'), null, `${trickyType} must not get HTML CSP`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  }

  // 1c) /proxy/* bypasses _middleware.js rewriting entirely
  const proxySvg = await onRequest({
    request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.svg'),
    env: { PASSWORD: 'pw' },
    next: async () => new Response('<svg/>', {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; note=text/html',
        'Content-Security-Policy': "sandbox; default-src 'none'"
      }
    })
  });
  assert.equal(proxySvg.headers.get('content-security-policy'), "sandbox; default-src 'none'");

  // 1d) HTML routes strip If-None-Match / If-Modified-Since before next(), drop ETag/Last-Modified, set no-store
  let forwardedHeaders = null;
  const htmlRes = await onRequest({
    request: new Request('https://tv.example/index.html', {
      headers: {
        'If-None-Match': '"old-etag"',
        'If-Modified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
        'X-Forwarded-Proto': 'http' // forged downgrade header on https:// URL
      }
    }),
    env: { PASSWORD: 'pw' },
    next: async req => {
      forwardedHeaders = req.headers;
      return new Response('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ETag: '"v1"',
          'Last-Modified': 'Tue, 02 Jan 2024 00:00:00 GMT'
        }
      });
    }
  });
  assert.equal(forwardedHeaders.get('if-none-match'), null, 'If-None-Match must be stripped on HTML');
  assert.equal(forwardedHeaders.get('if-modified-since'), null, 'If-Modified-Since must be stripped on HTML');
  assert.equal(htmlRes.headers.get('etag'), null);
  assert.equal(htmlRes.headers.get('last-modified'), null);
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  assert.equal(
    htmlRes.headers.get('strict-transport-security'),
    'max-age=31536000; includeSubDomains',
    'isHttpsRequest || fix must keep HSTS on https:// even when X-Forwarded-Proto is http'
  );
  assert.match(await htmlRes.text(), /PASSWORD_PROTECTED = true/);

  // 1e) http:// URL with X-Forwarded-Proto: https also gets HSTS
  const fwdHttpsRes = await onRequest({
    request: new Request('http://tv.example/s=matrix', {
      headers: { 'X-Forwarded-Proto': 'https' }
    }),
    env: { PASSWORD: 'pw' },
    next: async () => new Response('<html></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' }
    })
  });
  assert.equal(fwdHttpsRes.status, 200);
  assert.equal(fwdHttpsRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
});

// ---------------------------------------------------------------------------
// 2. P0-2: Node server.mjs & CF functions/proxy/[[path]].js strip hostile
//    upstream headers and re-assert LibreTV security headers afterward
// ---------------------------------------------------------------------------
test('v1.8.2 Node server.mjs and CF proxy strip origin-state/security headers and re-assert LibreTV headers', async t => {
  const hostileHeaders = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Strict-Transport-Security': 'max-age=0',
    'WWW-Authenticate': 'Basic realm="phish"',
    NEL: '{"report_to":"evil","max_age":86400}',
    'Report-To': '{"group":"evil","endpoints":[{"url":"https://evil.test"}]}',
    'Reporting-Endpoints': 'default="https://evil.test/report"',
    'Content-Security-Policy': "default-src * 'unsafe-inline'",
    'Content-Security-Policy-Report-Only': 'default-src *',
    'Referrer-Policy': 'unsafe-url',
    'Permissions-Policy': 'camera=*, microphone=*, geolocation=*',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Frame-Options': 'ALLOWALL',
    'Set-Cookie': 'session=evil; Path=/',
    Trailer: 'X-Upstream-Trailer',
    Trailers: 'X-Upstream-Trailers',
    'X-Benign': 'kept'
  };

  // 2a) Node server.mjs end-to-end via local HTTP_PROXY (zero external network)
  const seenUpstreamPaths = [];
  const mockProxy = http.createServer((req, res) => {
    seenUpstreamPaths.push(req.url);
    res.writeHead(200, hostileHeaders);
    res.end('upstream-body');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });
  const mockProxyPort = mockProxy.address().port;

  const pass = 'v182-proxy-hdr-pass';
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: pass,
      SESSION_SECRET: 'v182-session-secret-0123456789abcdef',
      MAX_RETRIES: '0',
      HTTP_PROXY: `http://127.0.0.1:${mockProxyPort}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const { port } = await waitForServer(child);
  const cookie = await loginCookie(port, pass);

  // Also send credentials + hash in target URL to verify P1-5 stripping before outbound fetch
  const targetWithCreds = 'http://alice:secret@93.184.216.34/hostile.txt#frag';
  const nodeRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent(targetWithCreds)}`,
    headers: { Cookie: cookie, 'X-Forwarded-Proto': 'https' }
  });
  assert.equal(nodeRes.status, 200);
  assert.equal(nodeRes.body, 'upstream-body');
  assert.equal(seenUpstreamPaths[0], 'http://93.184.216.34/hostile.txt', 'Node proxy must strip credentials and #hash');

  for (const stripped of [
    'www-authenticate',
    'nel',
    'report-to',
    'reporting-endpoints',
    'content-security-policy-report-only',
    'cross-origin-opener-policy',
    'cross-origin-embedder-policy',
    'cross-origin-resource-policy',
    'set-cookie',
    'trailer',
    'trailers'
  ]) {
    assert.equal(nodeRes.headers[stripped], undefined, `Node proxy must strip ${stripped}`);
  }
  assert.equal(nodeRes.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal(nodeRes.headers['referrer-policy'], 'no-referrer');
  assert.equal(nodeRes.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
  assert.equal(nodeRes.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(nodeRes.headers['x-content-type-options'], 'nosniff');
  assert.match(nodeRes.headers['content-security-policy'] || '', /sandbox; default-src 'none'/);
  assert.equal(nodeRes.headers['x-benign'], 'kept');

  // 2b) Cloudflare functions/proxy/[[path]].js parity
  const { onRequest: cfProxy } = await import('../functions/proxy/[[path]].js');
  const { createSessionToken, resolvePasswordHash, SESSION_COOKIE_NAME } = await import('../server-api/auth.mjs');
  const canonical = await resolvePasswordHash({ password: 'cf-pw' });
  const cfToken = await createSessionToken(canonical, Date.now(), 60_000, 'cf-sec');

  const originalFetch = globalThis.fetch;
  let cfSeenUrl = '';
  globalThis.fetch = async url => {
    cfSeenUrl = String(url);
    return new Response('cf-upstream-body', { status: 200, headers: hostileHeaders });
  };
  try {
    const cfRes = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(targetWithCreds)}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${cfToken}` }
      }),
      env: { PASSWORD: 'cf-pw', SESSION_SECRET: 'cf-sec' }
    });
    assert.equal(cfRes.status, 200);
    assert.equal(await cfRes.text(), 'cf-upstream-body');
    assert.equal(cfSeenUrl, 'http://93.184.216.34/hostile.txt', 'CF proxy must strip credentials and #hash');

    for (const stripped of [
      'www-authenticate',
      'nel',
      'report-to',
      'reporting-endpoints',
      'content-security-policy-report-only',
      'cross-origin-opener-policy',
      'cross-origin-embedder-policy',
      'cross-origin-resource-policy',
      'set-cookie',
      'trailer',
      'trailers',
      'x-frame-options'
    ]) {
      assert.equal(cfRes.headers.get(stripped), null, `CF proxy must strip ${stripped}`);
    }
    assert.equal(cfRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(cfRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(cfRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.equal(cfRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(cfRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(cfRes.headers.get('x-benign'), 'kept');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 3. P0-3: config-manager.js & ui.js reject javascript:/data:/blob://evil
//    history URLs while accepting valid player.html / watch.html links
// ---------------------------------------------------------------------------
test('v1.8.2 config-manager.js and ui.js sanitize history URLs and block XSS/open-redirect', async () => {
  const cmSandbox = {
    window: { location: { origin: 'https://tv.example' }, DEFAULT_API_MIGRATION_VERSION: '1' },
    console,
    URL,
    sha256: async s => s.length.toString(16)
  };
  vm.runInNewContext(await readProjectFile('js/config-manager.js'), cmSandbox);
  const { sanitizeHistoryUrl, validateAndMigrateConfig } = cmSandbox.window;

  const badUrls = [
    'javascript:alert(1)//',
    'JaVaScRiPt:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://tv.example/1234',
    '//evil.com/player.html?url=a',
    '\\\\evil.com/player.html',
    '/\\evil.com/player.html',
    '\\player.html?id=1',
    'https://evil.com/player.html?id=1',
    'https://user:pass@tv.example/player.html?id=1',
    '/index.html?x=1',
    ''
  ];
  for (const bad of badUrls) {
    assert.equal(sanitizeHistoryUrl(bad), '', `must reject ${JSON.stringify(bad)}`);
  }

  assert.equal(sanitizeHistoryUrl('player.html?url=https%3A%2F%2Fa.m3u8&title=ok'), 'player.html?url=https%3A%2F%2Fa.m3u8&title=ok');
  assert.equal(sanitizeHistoryUrl('/watch.html?id=42'), '/watch.html?id=42');
  assert.equal(sanitizeHistoryUrl('https://tv.example/player.html?id=7#top'), 'https://tv.example/player.html?id=7#top');

  // Partial bad entries get filtered; valid entries remain
  const migrated = await validateAndMigrateConfig({
    name: 'LibreTV-Settings',
    version: '2.0.0',
    data: {
      viewingHistory: JSON.stringify([
        { title: 'xss', url: 'javascript:alert(1)//', episodeIndex: 0 },
        { title: 'good', url: 'player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8', episodeIndex: 1 }
      ])
    }
  });
  const kept = JSON.parse(migrated.data.viewingHistory);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].title, 'good');
  assert.ok(migrated.migrationMessages.some(m => m.includes('已过滤 1 条')));

  // ui.js playFromHistory standalone fallback (without config-manager.js) blocks javascript: and passes valid custom_*
  const assigned = [];
  const toasts = [];
  const shownPlayers = [];
  const fetchedUrls = [];
  let authExpired = 0;
  const storage = new Map([
    ['viewingHistory', JSON.stringify([
      { url: 'player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8&source=custom_0', vod_id: '99', sourceName: 'custom_0' }
    ])]
  ]);
  const uiSandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id.unref?.(); return id; },
    clearTimeout,
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    location: { origin: 'https://tv.example', pathname: '/', search: '', assign: u => assigned.push(u) },
    window: {
      location: { origin: 'https://tv.example', pathname: '/', search: '', assign: u => assigned.push(u) },
      addEventListener() {},
      getCustomApiInfo: idx => idx === '0' ? { url: 'https://custom.example/api', detail: 'https://custom.example/detail' } : null,
      handleAuthExpired: () => { authExpired++; }
    },
    document: { addEventListener() {}, getElementById: () => null, querySelector: () => null },
    showToast: (msg, type) => toasts.push({ msg, type }),
    showVideoPlayer: u => shownPlayers.push(u),
    fetch: async url => {
      fetchedUrls.push(String(url));
      return { ok: false, status: 401, json: async () => ({}) };
    }
  };
  vm.createContext(uiSandbox);
  vm.runInContext(await readProjectFile('js/ui.js'), uiSandbox);
  uiSandbox.showToast = (msg, type) => toasts.push({ msg, type });
  uiSandbox.showVideoPlayer = u => shownPlayers.push(u);

  await uiSandbox.playFromHistory('javascript:alert(1)//', 'evil', 0, 0);
  await uiSandbox.playFromHistory('//evil.com/player.html', 'evil', 0, 0);
  assert.equal(assigned.length, 0);
  assert.equal(shownPlayers.length, 0);
  assert.equal(toasts.length, 2);

  await uiSandbox.playFromHistory('player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8&source=custom_0', 'good', 0, 12);
  assert.equal(fetchedUrls.length, 1);
  assert.match(fetchedUrls[0], /customApi=https%3A%2F%2Fcustom\.example%2Fapi/);
  assert.match(fetchedUrls[0], /customDetail=https%3A%2F%2Fcustom\.example%2Fdetail/);
  assert.equal(authExpired, 1, '401 detail fetch in playFromHistory must call handleAuthExpired');
  assert.equal(assigned.length, 0, '401 detail fetch in playFromHistory must not navigate to player.html');
});

// ---------------------------------------------------------------------------
// 4. P0-4: server-api/node-fetch.mjs settles promptly on gzip bomb, abort,
//    and Content-Length pre-check (never hangs)
// ---------------------------------------------------------------------------
test('v1.8.2 server-api/node-fetch.mjs rejects gzip over-limit, abort, and oversized Content-Length without hanging', async () => {
  const { fetchText } = await import('../server-api/node-fetch.mjs');
  const origHttpGet = http.get;

  try {
    // 4a) Gzip bomb: small compressed payload decompressing above maxBytes settles promptly
    const gzipBomb = zlib.gzipSync(Buffer.alloc(512 * 1024, 0x41));
    let reqDestroyed = false;
    http.get = (_target, _opts, cb) => {
      const req = new PassThrough();
      req.destroy = err => {
        reqDestroyed = true;
        PassThrough.prototype.destroy.call(req, err);
        return req;
      };
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip' };
      queueMicrotask(() => {
        cb(res);
        res.end(gzipBomb);
      });
      return req;
    };

    const startedAt = Date.now();
    await assert.rejects(
      () => fetchText('http://93.184.216.34/bomb.json', { maxBytes: 32 * 1024, timeout: 3000 }),
      /内容过大/
    );
    assert.ok(Date.now() - startedAt < 1500, 'gzip bomb rejection must settle immediately without hanging');
    assert.equal(reqDestroyed, true);

    // 4b) External abort settles promptly while response stream stays open
    let abortStreamDestroyed = false;
    http.get = (_target, _opts, cb) => {
      const req = new PassThrough();
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip' };
      const origDestroy = res.destroy.bind(res);
      res.destroy = err => {
        abortStreamDestroyed = true;
        return origDestroy(err);
      };
      queueMicrotask(() => cb(res));
      return req;
    };
    const ac = new AbortController();
    const pending = fetchText('http://93.184.216.34/slow.json', { signal: ac.signal, timeout: 5000 });
    setTimeout(() => ac.abort(new Error('client cancelled')), 30);
    const abortStart = Date.now();
    await assert.rejects(() => pending, /client cancelled|取消/);
    assert.ok(Date.now() - abortStart < 1500);
    assert.equal(abortStreamDestroyed, true);

    // 4c) Content-Length pre-check rejects before reading body
    let bodyRead = false;
    http.get = (_target, _opts, cb) => {
      const req = new PassThrough();
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-length': String(100 * 1024) };
      res.on('data', () => { bodyRead = true; });
      queueMicrotask(() => cb(res));
      return req;
    };
    await assert.rejects(
      () => fetchText('http://93.184.216.34/huge.json', { maxBytes: 1024, timeout: 3000 }),
      /内容过大/
    );
    assert.equal(bodyRead, false);
  } finally {
    http.get = origHttpGet;
  }
});

// ---------------------------------------------------------------------------
// 5. P0-5: server-api/stream.mjs strips file://, ftp://, gopher:// from
//    segments and tag URIs while preserving http(s): and URI="data:..."
// ---------------------------------------------------------------------------
test('v1.8.2 server-api/stream.mjs strips non-HTTP schemes from segments and KEY/MAP URIs', async () => {
  const { absolutize, loadPlaylist } = await import('../server-api/stream.mjs');

  const mixedPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,QUFBQUFBQUFBQUFBQUFBQQ=="',
    '#EXT-X-MAP:URI="ftp://evil.test/init.mp4"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:6.0,',
    'file:///etc/passwd',
    '#EXTINF:5.0,',
    'ftp://evil.test/seg.ts',
    '#EXT-X-BYTERANGE:100@0',
    '#EXTINF:4.0,',
    'gopher://127.0.0.1:70/_1',
    '#EXTINF:3.0,',
    'data:text/plain,evil',
    '#EXTINF:8.0,',
    'seg1.ts',
    '#EXTINF:7.0,',
    'https://cdn.example/seg2.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const out = absolutize(mixedPlaylist, 'https://media.example/hls/index.m3u8');
  assert.doesNotMatch(out, /file:\/\//i);
  assert.doesNotMatch(out, /ftp:\/\//i);
  assert.doesNotMatch(out, /gopher:\/\//i);
  assert.doesNotMatch(out, /^data:/m);
  assert.doesNotMatch(out, /#EXTINF:6\.0|#EXTINF:5\.0|#EXTINF:4\.0|#EXTINF:3\.0/);
  assert.doesNotMatch(out, /#EXT-X-BYTERANGE:100@0/);
  assert.match(out, /URI="data:text\/plain;base64,QUFBQUFBQUFBQUFBQUFBQQ=="/);
  assert.match(out, /#EXT-X-MAP:URI="https:\/\/media\.example\/hls\/init\.mp4"/);
  assert.match(out, /^https:\/\/media\.example\/hls\/seg1\.ts$/m);
  assert.match(out, /^https:\/\/cdn\.example\/seg2\.ts$/m);

  // loadPlaylist must reject a playlist whose only segments are disallowed schemes
  await assert.rejects(
    () => loadPlaylist(
      'https://media.example/hls/bad.m3u8',
      1080,
      async () => ({
        url: 'https://media.example/hls/bad.m3u8',
        body: '#EXTM3U\n#EXTINF:6.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST'
      })
    ),
    /播放列表里没有视频/
  );
});

// ---------------------------------------------------------------------------
// 6. P0-6 & P1-2: CF functions/proxy/[[path]].js bounded text (413), KV skip
//    for no-store/private/oversized, OPTIONS 204, 405, HEAD, header timeout clear
// ---------------------------------------------------------------------------
test('v1.8.2 CF proxy enforces 2 MiB text cap (413), KV no-store/private skip, 204/405/HEAD, and header-timeout clear', async () => {
  const { onRequest, onRequestOptions } = await import('../functions/proxy/[[path]].js');
  const { createSessionToken, resolvePasswordHash, SESSION_COOKIE_NAME } = await import('../server-api/auth.mjs');
  const canonical = await resolvePasswordHash({ password: 'pw' });
  const token = await createSessionToken(canonical, Date.now(), 60_000, 'sec');
  const cookieHeader = `${SESSION_COOKIE_NAME}=${token}`;
  const envBase = { PASSWORD: 'pw', SESSION_SECRET: 'sec' };

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    // 6a) onRequestOptions returns 204 without calling upstream
    globalThis.fetch = async () => { fetchCalls++; throw new Error('must not fetch'); };
    const optDirect = await onRequestOptions({ request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa', { method: 'OPTIONS' }) });
    assert.equal(optDirect.status, 204);
    const optRoute = await onRequest({
      request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa', { method: 'OPTIONS' }),
      env: envBase
    });
    assert.equal(optRoute.status, 204);
    assert.equal(fetchCalls, 0);

    // 6b) Non-GET/HEAD/OPTIONS return 405 with Allow header
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res405 = await onRequest({
        request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa', { method, headers: { Cookie: cookieHeader } }),
        env: envBase
      });
      assert.equal(res405.status, 405, `${method} must return 405`);
      assert.equal(res405.headers.get('allow'), 'GET, HEAD, OPTIONS');
    }
    assert.equal(fetchCalls, 0);

    // 6c) Bounded text reader returns 413 for > 2 MiB chunked M3U8 text stream
    const encoder = new TextEncoder();
    const firstChunk = encoder.encode('#EXTM3U\n' + 'x'.repeat(256 * 1024));
    const chunk = encoder.encode('x'.repeat(256 * 1024));
    let cancelled = false;
    globalThis.fetch = async () => {
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent >= 10) {
            controller.close();
            return;
          }
          sent++;
          controller.enqueue(sent === 1 ? firstChunk : chunk);
        },
        cancel() { cancelled = true; }
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };
    const res413 = await onRequest({
      request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fhuge.m3u8', {
        headers: { Cookie: cookieHeader }
      }),
      env: envBase
    });
    assert.equal(res413.status, 413);
    assert.equal(cancelled, true, 'oversized stream reader must be cancelled');

    // 6d) no-store & private responses are skipped from KV writes; cacheable plain text IS written
    const kvWrites = [];
    const mockKv = {
      get: async () => null,
      put: async (k, v) => { kvWrites.push({ k, v }); }
    };
    const pending = [];
    const waitUntil = p => pending.push(p);

    for (const cc of ['no-store', 'private, max-age=60']) {
      globalThis.fetch = async () => new Response('secret-text', {
        status: 200,
        headers: { 'Content-Type': 'text/plain', 'Cache-Control': cc }
      });
      const res = await onRequest({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/${cc.slice(0, 6)}.txt`)}`, {
          headers: { Cookie: cookieHeader }
        }),
        env: { ...envBase, LIBRETV_PROXY_KV: mockKv },
        waitUntil
      });
      assert.equal(res.status, 200);
    }
    await Promise.all(pending);
    assert.equal(kvWrites.length, 0, 'no-store and private responses must not be cached in KV');

    // 6e) HEAD sends upstream HEAD and returns empty body
    let upstreamMethod = '';
    globalThis.fetch = async (_url, opts) => {
      upstreamMethod = opts.method;
      return new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1234' } });
    };
    const headRes = await onRequest({
      request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fv.mp4', {
        method: 'HEAD',
        headers: { Cookie: cookieHeader }
      }),
      env: envBase
    });
    assert.equal(headRes.status, 200);
    assert.equal(upstreamMethod, 'HEAD');
    assert.equal(await headRes.text(), '');

    // 6f) Header timeout is cleared immediately once headers arrive (active stream is not killed)
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const clearedIds = new Set();
    let headerTimerId = null;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = origSetTimeout(fn, ms, ...args);
      if (ms === 15000) headerTimerId = id;
      return id;
    };
    globalThis.clearTimeout = id => {
      clearedIds.add(id);
      return origClearTimeout(id);
    };
    try {
      let seenSignal = null;
      globalThis.fetch = async (_url, opts) => {
        seenSignal = opts.signal;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          }
        }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      };
      const streamRes = await onRequest({
        request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fstream.mp4', {
          headers: { Cookie: cookieHeader }
        }),
        env: envBase
      });
      assert.equal(streamRes.status, 200);
      assert.ok(headerTimerId !== null && clearedIds.has(headerTimerId), '15s header timer must be cleared once response headers arrive');
      assert.equal(seenSignal.aborted, false);
      assert.equal((await streamRes.arrayBuffer()).byteLength, 3);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 7. P0-7 & P1-6: js/player.js playEpisode preserves resume progress,
//    errorCount only increments on fatal startup errors, 401 hides loading
// ---------------------------------------------------------------------------
test('v1.8.2 js/player.js preserves target episode progress, counts fatal errors only, and hides loading on 401', async () => {
  const playerSrc = await readProjectFile('js/player.js');

  // 7a) playEpisode() does NOT call clearVideoProgress()
  const playEpisodeStart = playerSrc.indexOf('function playEpisode(index)');
  const playEpisodeEnd = playerSrc.indexOf('\nfunction ', playEpisodeStart + 10);
  const playEpisodeBody = playerSrc.slice(playEpisodeStart, playEpisodeEnd);
  assert.doesNotMatch(playEpisodeBody, /clearVideoProgress\s*\(/, 'playEpisode() must not wipe target episode progress');
  assert.match(playEpisodeBody, /if\s*\(isWebkit\s*\|\|\s*!art\)/, 'playEpisode() must guard !art');

  // 7b) Extract and execute the HLS ERROR handler logic against simulated events
  const helperStart = playerSrc.indexOf('function isSameOriginAuthUrl(rawUrl)');
  const helperEnd = playerSrc.indexOf('\nasync function resolvePlayableEpisodeFromDetail', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart);
  const helperSnippet = playerSrc.slice(helperStart, helperEnd);
  const handlerStart = playerSrc.indexOf('hls.on(Hls.Events.ERROR, function (event, data) {');
  const handlerEnd = playerSrc.indexOf('\n                // 监听分段加载事件', handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart);
  const handlerSnippet = playerSrc.slice(handlerStart, handlerEnd);

  const enhSandbox = { window: {}, console, URL, location: { origin: 'https://tv.example' } };
  vm.runInNewContext(await readProjectFile('js/player-enhancements.js'), enhSandbox);

  const createHandler = url => {
    const loadingEl = { style: { display: 'flex' } };
    const shownErrors = [];
    const scheduledDelays = [];
    let startLoadCalls = 0;
    let authExpiredCalls = 0;
    let errorCallback = null;

    const hlsMock = {
      on(_evt, fn) { errorCallback = fn; },
      startLoad() { startLoadCalls++; },
      recoverMediaError() {},
      swapAudioCodec() {}
    };
    const sandbox = {
      URL,
      location: { origin: 'https://tv.example' },
      Hls: {
        Events: { ERROR: 'ERROR' },
        ErrorTypes: { NETWORK_ERROR: 'NETWORK_ERROR', MEDIA_ERROR: 'MEDIA_ERROR' }
      },
      hls: hlsMock,
      currentHls: hlsMock,
      url,
      playbackStarted: false,
      errorCount: 0,
      bufferAppendErrorCount: 0,
      errorDisplayed: false,
      hlsNetworkRetryTimer: null,
      recovery: {},
      startupRecovery: enhSandbox.window.PlayerEnhancements.createPlaybackRecovery({ maxNetworkRetries: 2, maxMediaRecoveries: 3 }),
      document: { getElementById: id => (id === 'player-loading' ? loadingEl : null) },
      setPlayerLoading: visible => { loadingEl.style.display = visible ? 'flex' : 'none'; },
      window: { location: { origin: 'https://tv.example' }, handleAuthExpired: () => { authExpiredCalls++; } },
      classifyPlaybackError: data => data.details || 'err',
      showError: err => shownErrors.push(err),
      recoverMidPlayback: () => {},
      clearTimeout: () => {},
      setTimeout: (fn, delay) => { scheduledDelays.push({ fn, delay }); return scheduledDelays.length; }
    };
    vm.runInNewContext(`${helperSnippet}\n${handlerSnippet}`, sandbox);
    assert.equal(typeof errorCallback, 'function');
    return {
      emit: data => errorCallback('ERROR', data),
      loadingEl,
      shownErrors,
      scheduledDelays,
      sandbox,
      getStartLoadCalls: () => startLoadCalls,
      getAuthExpiredCalls: () => authExpiredCalls
    };
  };

  const direct = createHandler('https://cdn.example/live.m3u8');

  // 10 non-fatal errors must NOT increment errorCount or display error
  for (let i = 0; i < 10; i++) {
    direct.emit({ fatal: false, type: 'MEDIA_ERROR', details: 'bufferStalledError' });
  }
  assert.equal(direct.sandbox.errorCount, 0, 'non-fatal errors must not increment errorCount');
  assert.equal(direct.shownErrors.length, 0);

  // Direct third-party 401 must NOT trigger handleAuthExpired; it shows playback error immediately
  direct.emit({ fatal: true, type: 'NETWORK_ERROR', details: 'manifestLoadError', response: { code: 401 } });
  assert.equal(direct.getAuthExpiredCalls(), 0, 'direct third-party 401 must not trigger logout');
  assert.equal(direct.shownErrors.length, 1);
  assert.equal(direct.scheduledDelays.length, 0);

  // Same-origin /proxy/ 401 hides #player-loading and calls handleAuthExpired without incrementing errorCount
  const proxied = createHandler('/proxy/https%3A%2F%2Fcdn.example%2Flive.m3u8');
  proxied.emit({ fatal: true, type: 'NETWORK_ERROR', response: { code: 401 } });
  assert.equal(proxied.loadingEl.style.display, 'none', '401 must hide #player-loading');
  assert.equal(proxied.getAuthExpiredCalls(), 1);
  assert.equal(proxied.sandbox.errorCount, 0);

  // Fatal network errors increment errorCount and use backoff timers (not tight sync loop)
  proxied.emit({ fatal: true, type: 'NETWORK_ERROR', details: 'fragLoadError', response: { code: 500 } });
  proxied.emit({ fatal: true, type: 'NETWORK_ERROR', details: 'fragLoadError', response: { code: 500 } });
  assert.equal(proxied.sandbox.errorCount, 2);
  assert.equal(proxied.getStartLoadCalls(), 0, 'network retries must be scheduled via backoff timer');
  assert.deepEqual(proxied.scheduledDelays.map(d => d.delay), [1000, 2000]);

  // 404 immediately shows error without further retry scheduling
  proxied.emit({ fatal: true, type: 'NETWORK_ERROR', details: 'manifestLoadError', response: { code: 404 } });
  assert.equal(proxied.shownErrors.length, 1);
});

// ---------------------------------------------------------------------------
// 8. P0-8: js/source-benchmark.js & js/source-autopilot.js outage guard,
//    shared probe lock, weeklySwaps kept honoring, and fresh state before decide
// ---------------------------------------------------------------------------
test('v1.8.2 source-benchmark and source-autopilot enforce outage guard, shared lock, kept, and fresh state', async () => {
  const storage = new Map([
    ['selectedAPIs', JSON.stringify(['a', 'b'])],
    ['sourceBenchmarkV1', JSON.stringify({ at: 1000, results: { a: { ok: true, kbps: 1500 } } })],
    ['sourceAutopilotV1', JSON.stringify({ kept: { a: true } })]
  ]);
  const apiSites = {
    a: { name: 'A', api: 'https://a.example/api' },
    b: { name: 'B', api: 'https://b.example/api' },
    c: { name: 'C', api: 'https://c.example/api' }
  };

  let inFlight = 0;
  let maxConcurrentOwners = 0;
  let failAllProbes = true;

  const sandbox = {
    console,
    URL,
    Date,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    AbortController,
    navigator: { onLine: true },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v))
    },
    getApiSearchContext: id => apiSites[id] ? { apiBaseUrl: apiSites[id].api } : null,
    fetchVodApiJson: async () => {
      if (failAllProbes) throw new Error('network down');
      return { list: [{ vod_id: '1', vod_play_url: '第1集$https://cdn.example/1.m3u8' }] };
    }
  };
  sandbox.window = sandbox;
  sandbox.SourceSpeed = {
    probeEpisodeUrl: async () => {
      inFlight++;
      maxConcurrentOwners = Math.max(maxConcurrentOwners, inFlight);
      await new Promise(r => setTimeout(r, 15));
      inFlight--;
      return { ok: true, kbps: 2000, latencyMs: 50, transport: 'direct' };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/config.js'), sandbox);
  sandbox.window.API_SITES = apiSites;
  sandbox.window.DEFAULT_SELECTED_APIS = ['a', 'b'];
  vm.runInContext(await readProjectFile('js/source-health.js'), sandbox);

  // 8a) Outage guard prevents overwriting existing sourceBenchmarkV1 and selectedAPIs
  const outageOutcome = await sandbox.SourceBenchmark.optimize({ mode: 'manual' });
  assert.equal(outageOutcome.outage, true);
  assert.equal(outageOutcome.changed, false);
  assert.equal(JSON.parse(storage.get('sourceBenchmarkV1')).at, 1000, 'outage must not overwrite sourceBenchmarkV1');
  assert.deepEqual(JSON.parse(storage.get('selectedAPIs')), ['a', 'b']);

  // 8b) weeklySwaps honors kept even when source is slow/unhealthy
  const keptSwaps = sandbox.SourceBenchmark.logic.weeklySwaps({
    results: {
      a: { ok: true, kbps: 200 },
      b: { ok: true, kbps: 2000 },
      c: { ok: true, kbps: 3000 }
    },
    siteMap: apiSites,
    selected: ['a', 'b'],
    kept: { a: true }
  });
  assert.equal(keptSwaps.swaps.length, 0, 'kept source must not be swapped out in weeklySwaps');

  // 8c) Shared lock serializes concurrent benchmark + autopilot runs AND autopilot re-reads fresh state before decide
  failAllProbes = false;
  const order = [];
  const origFetchVod = sandbox.fetchVodApiJson;
  let autopilotModifiedKept = false;
  sandbox.fetchVodApiJson = async (...args) => {
    const owner = sandbox.__libretvSourceProbeLock?.owner;
    if (owner && order[order.length - 1] !== owner) order.push(owner);
    if (owner === 'autopilot' && !autopilotModifiedKept) {
      autopilotModifiedKept = true;
      // Simulate user clicking "保留" while autopilot probing is in flight
      storage.set('sourceAutopilotV1', JSON.stringify({ kept: { a: true, b: true } }));
    }
    await new Promise(r => setTimeout(r, 10));
    return origFetchVod(...args);
  };

  await Promise.all([
    sandbox.SourceBenchmark.optimize({ mode: 'manual' }),
    sandbox.SourceAutopilot.run({ force: true })
  ]);
  assert.equal(sandbox.__libretvSourceProbeLock, null, 'lock must be released after both runs');
  // Owners must not interleave (at most 2 contiguous runs: benchmark then autopilot)
  assert.equal(order.length, 2, `benchmark and autopilot must be serialized without interleaving, got ${JSON.stringify(order)}`);
  assert.equal(JSON.parse(storage.get('sourceAutopilotV1')).kept.b, true, 'fresh state written during probe must be preserved');
});

// ---------------------------------------------------------------------------
// 9. P0-9: js/player-download.js rejects Range 200 OK, stops retry on 401 with
//    handleAuthExpired, rejects missing KEY URI, and forces fMP4 to .mp4
// ---------------------------------------------------------------------------
test('v1.8.2 js/player-download.js rejects Range 200, stops 401 retries, requires KEY URI, and forces fMP4 .mp4', async () => {
  let authExpired = 0;
  let fetchCalls = 0;
  const savedBlobs = [];
  let mockFetch = async () => { throw new Error('unconfigured'); };

  const sandbox = {
    console,
    URL,
    Blob,
    Uint8Array,
    TextDecoder,
    AbortController,
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id.unref?.(); return id; },
    clearTimeout,
    fetch: async (...args) => {
      fetchCalls++;
      return mockFetch(...args);
    },
    document: {
      createElement: tag => {
        const el = { tag, click() { savedBlobs.push({ download: el.download, href: el.href }); }, remove() {} };
        return el;
      },
      body: { appendChild() {} }
    }
  };
  sandbox.URL = Object.assign(URL, {
    createObjectURL: blob => `blob:${blob.type}:${blob.size}`,
    revokeObjectURL: () => {}
  });
  sandbox.location = { origin: 'https://tv.example' };
  sandbox.window = Object.assign(sandbox, {
    handleAuthExpired: () => { authExpired++; }
  });
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/player-enhancements.js'), sandbox);
  vm.runInContext(await readProjectFile('js/player-download.js'), sandbox);
  const { logic } = sandbox.window.PlayerDownload;
  const { createJob } = logic;

  // 9a) Missing #EXT-X-KEY URI or #EXT-X-MAP URI throws immediately
  assert.throws(
    () => logic.parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128\n#EXTINF:5,\na.ts\n', 'https://cdn.example/p.m3u8'),
    /密钥缺少有效的 URI/
  );
  assert.throws(
    () => logic.parsePlaylist('#EXTM3U\n#EXT-X-MAP:BYTERANGE="100@0"\n#EXTINF:5,\na.m4s\n', 'https://cdn.example/p.m3u8'),
    /初始化分片缺少有效的 URI/
  );

  const textResponse = text => new Response(text, { status: 200 });

  // 9b) Range request receiving 200 OK instead of 206 aborts on first attempt without writing N*file
  fetchCalls = 0;
  const rangeAttempts = new Map();
  mockFetch = async (url, opts) => {
    if (String(url).endsWith('.m3u8')) {
      return textResponse('#EXTM3U\n#EXTINF:5,\n#EXT-X-BYTERANGE:100@0\nbig.ts\n#EXTINF:5,\n#EXT-X-BYTERANGE:100@100\nbig.ts\n');
    }
    const r = opts?.headers?.Range || '';
    rangeAttempts.set(r, (rangeAttempts.get(r) || 0) + 1);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: { cancel: async () => {} },
      arrayBuffer: async () => new ArrayBuffer(10000)
    };
  };
  await assert.rejects(
    () => createJob({ url: 'https://cdn.example/range.m3u8', fileName: 'ep1', format: 'ts' }).promise,
    /不支持分片范围请求 \(HTTP 200\)/
  );
  assert.ok(rangeAttempts.size >= 1 && [...rangeAttempts.values()].every(n => n === 1), 'Range 200 OK must never retry');

  // 9c) 401 does NOT retry; direct upstream does NOT log out, same-origin /proxy/ invokes handleAuthExpired()
  fetchCalls = 0;
  authExpired = 0;
  mockFetch = async url => {
    if (String(url).endsWith('.m3u8')) {
      return textResponse('#EXTM3U\n#EXTINF:5,\nseg.ts\n');
    }
    return { ok: false, status: 401, url: String(url), body: { cancel: async () => {} } };
  };
  await assert.rejects(
    () => createJob({ url: 'https://cdn.example/auth.m3u8', fileName: 'ep2', format: 'ts' }).promise,
    /HTTP 401/
  );
  assert.equal(fetchCalls, 2, '401 must not retry');
  assert.equal(authExpired, 0, 'direct upstream 401 must not invoke handleAuthExpired');

  fetchCalls = 0;
  authExpired = 0;
  mockFetch = async url => {
    if (String(url).includes('auth.m3u8')) {
      return textResponse('#EXTM3U\n#EXTINF:5,\n/proxy/https%3A%2F%2Fcdn.example%2Fseg.ts\n');
    }
    return { ok: false, status: 401, body: { cancel: async () => {} } };
  };
  await assert.rejects(
    () => createJob({ url: '/proxy/https%3A%2F%2Fcdn.example%2Fauth.m3u8', fileName: 'ep2', format: 'ts' }).promise,
    /HTTP 401/
  );
  assert.equal(fetchCalls, 2, 'proxied 401 must not retry');
  assert.equal(authExpired, 1, 'same-origin /proxy/ 401 must invoke handleAuthExpired');

  // 9d) fMP4 playlist with format:'ts' forces .mp4 filename & video/mp4 mime in blob fallback
  savedBlobs.length = 0;
  mockFetch = async url => {
    if (String(url).endsWith('.m3u8')) {
      return textResponse('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\nseg.m4s\n');
    }
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0, 0, 0, 8]).buffer };
  };
  const result = await createJob({ url: 'https://cdn.example/fmp4.m3u8', fileName: 'movie', format: 'ts' }).promise;
  assert.equal(result.name, 'movie.mp4');
  assert.equal(savedBlobs.at(-1).download, 'movie.mp4');
  assert.match(savedBlobs.at(-1).href, /^blob:video\/mp4:/);

  // 9e) fMP4 playlist with format:'ts' and showSaveFilePicker aborts with canSaveAsMp4
  let abortedPicker = false;
  sandbox.window.showSaveFilePicker = async () => ({
    createWritable: async () => ({
      write: async () => {},
      close: async () => {},
      abort: async () => { abortedPicker = true; }
    })
  });
  await assert.rejects(
    () => createJob({ url: 'https://cdn.example/fmp4.m3u8', fileName: 'movie', format: 'ts' }).promise,
    err => err?.canSaveAsMp4 === true && /fMP4/.test(err.message)
  );
  assert.equal(abortedPicker, true);
});

// ---------------------------------------------------------------------------
// 10. P1 highlights: STEALTH_MODE=1 paths, standalone CORS/OPTIONS + socket
//     error safety, SSRF Teredo/192.88.99/224/cred strip, version-check & authReady
// ---------------------------------------------------------------------------
test('v1.8.2 P1 highlights: STEALTH_MODE=1, standalone CORS & CONNECT RST, SSRF edges, and version-check/authReady gating', async t => {
  // 10a) server.mjs STEALTH_MODE=1 hides manifest/SW/cast/watch/offline/s=*/api/v1 (without API_KEY) and warns on missing SESSION_SECRET
  const pass = 'v182-stealth-pass';
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: pass,
      SESSION_SECRET: '',
      API_KEY: '',
      STEALTH_MODE: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const { port, getLogs } = await waitForServer(child);

  for (const hiddenPath of ['/manifest.json', '/service-worker.js', '/cast.html', '/watch.html', '/offline.html', '/s=matrix', '/api/v1', '/api/v1/search']) {
    const r = await rawHttpRequest({ port, path: hiddenPath });
    assert.equal(r.status, 404, `unauth STEALTH_MODE=1 ${hiddenPath} must be 404`);
  }
  assert.match(getLogs().stderr, /SESSION_SECRET/, 'missing SESSION_SECRET with PASSWORD must warn on startup');
  const optV1 = await rawHttpRequest({ port, method: 'OPTIONS', path: '/api/v1' });
  assert.equal(optV1.status, 404, 'OPTIONS /api/v1 without API_KEY under STEALTH_MODE=1 must be 404');

  const cookie = await loginCookie(port, pass);
  for (const authPath of ['/manifest.json', '/service-worker.js', '/s=matrix']) {
    const r = await rawHttpRequest({ port, path: authPath, headers: { Cookie: cookie } });
    assert.equal(r.status, 200, `auth STEALTH_MODE=1 ${authPath} must be 200`);
    assert.equal(r.headers['cache-control'], 'private, no-store');
  }

  // 10b) standalone.mjs CORS_ORIGIN + OPTIONS 204 + CONNECT socket RST safety
  const { createServer } = await import('../server-api/standalone.mjs');
  const standalone = createServer({ apiKey: '0123456789abcdef0123456789abcdef', corsOrigin: 'https://client.example' });
  await new Promise(resolve => standalone.listen(0, '127.0.0.1', resolve));
  t.after(() => { standalone.closeAllConnections?.(); standalone.close(); });
  const apiPort = standalone.address().port;

  const opt = await rawHttpRequest({ port: apiPort, method: 'OPTIONS', path: '/api/v1/search' });
  assert.equal(opt.status, 204);
  assert.equal(opt.headers['access-control-allow-origin'], 'https://client.example');
  assert.equal(opt.headers.vary, 'Origin');

  // Abrupt CONNECT + immediate RST must not crash standalone server
  await new Promise(resolve => {
    const sock = net.connect(apiPort, '127.0.0.1', () => {
      sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
      setTimeout(() => { sock.destroy(); resolve(); }, 10);
    });
    sock.on('error', () => resolve());
  });
  const afterRst = await rawHttpRequest({
    port: apiPort,
    path: '/api/v1',
    headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' }
  });
  assert.equal(afterRst.status, 200);
  assert.equal(afterRst.headers['access-control-allow-origin'], 'https://client.example');

  // 10c) ssrf.mjs Teredo, 192.88.99/24, 224/4 literal blocking, and credential/hash stripping
  const ssrf = await import('../server-api/ssrf.mjs');
  assert.equal(ssrf.isPrivateAddress('2001:0000::1'), true, 'Teredo 2001:0000::/32 must be blocked');
  assert.equal(ssrf.isPrivateAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true);
  assert.equal(ssrf.isPrivateAddress('192.88.99.1'), true, '192.88.99.0/24 must be blocked');
  assert.equal(ssrf.isValidPublicUrl('http://224.0.0.1/x', { allowProxychainsDns: true }), false, 'literal 224/4 must never be exempted');
  assert.equal(ssrf.isValidPublicUrl('http://2001:0000::1/'), false);
  assert.equal(ssrf.stripUrlCredentialsAndHash('https://u:p@example.com/path?a=1#frag').href, 'https://example.com/path?a=1');

  // 10d) version-check.js gated behind auth & STEALTH_MODE, and survives retry before login
  const listeners = new Map();
  let remoteFetches = 0;
  let statusCalls = 0;
  const passwordModal = {
    style: { display: 'flex' },
    classList: { contains: () => false, add() {}, remove() {} },
    querySelector: () => null
  };
  const passwordInput = { value: 'good-pw', focus() {} };
  const vStorage = new Map();
  const vSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id.unref?.(); return id; },
    clearTimeout,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    localStorage: {
      getItem: k => vStorage.get(k) ?? null,
      setItem: (k, v) => vStorage.set(k, String(v)),
      removeItem: k => vStorage.delete(k)
    },
    document: {
      getElementById: id => {
        if (id === 'passwordModal') return passwordModal;
        if (id === 'passwordInput') return passwordInput;
        return null;
      },
      querySelector: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, querySelector: () => null }),
      head: { appendChild() {} },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(evt) {
        for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
      }
    },
    fetch: async url => {
      const target = String(url);
      if (target === '/api/auth/status') {
        statusCalls++;
        if (statusCalls === 1) return { ok: false, status: 502 };
        return { ok: true, json: async () => ({ configured: true, authenticated: false }) };
      }
      if (target === '/api/auth/login') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (target === '/VERSION.txt') {
        return { ok: true, text: async () => '202612291500\n' };
      }
      remoteFetches++;
      return { ok: true, text: async () => '202612291500\n' };
    }
  };
  vSandbox.window = Object.assign(vSandbox, {
    __ENV__: { PASSWORD_PROTECTED: true },
    location: { origin: 'https://tv.example' }
  });
  vm.createContext(vSandbox);
  vm.runInContext(await readProjectFile('js/password.js'), vSandbox);
  vm.runInContext(await readProjectFile('js/version-check.js'), vSandbox);

  // Trigger DOMContentLoaded (status fails first -> authReady allowed:false; must NOT call GitHub)
  vSandbox.document.dispatchEvent(new vSandbox.CustomEvent('DOMContentLoaded'));
  await vSandbox.waitForPasswordReady();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(remoteFetches, 0, 'unauthenticated session must not fetch GitHub version');

  // Retry status check (still unauthenticated -> emits second authReady allowed:false; listener must survive)
  await vSandbox.initPasswordProtection();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(remoteFetches, 0, 'still unauthenticated after retry: no GitHub fetch');

  // Submit password -> hides modal BEFORE emitting authReady & passwordVerified -> version check now runs once
  await vSandbox.handlePasswordSubmit();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(passwordModal.style.display, 'none');
  assert.equal(remoteFetches, 1, 'version check must run once after login hides modal');

  // STEALTH_MODE blocks checkForUpdates remote fetch even when authenticated
  vSandbox.window.__ENV__.STEALTH_MODE = true;
  vStorage.clear();
  const stealthResult = await vSandbox.checkForUpdates();
  assert.equal(stealthResult.latest, null);
  assert.equal(remoteFetches, 1, 'STEALTH_MODE must block remote GitHub fetches');
});
