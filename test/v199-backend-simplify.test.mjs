import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash } from '../server-api/auth.mjs';
import {
  applyProxyCorsHeaders,
  buildApiCorsHeaders,
  mergeCorsHeaders,
  parseCsvList
} from '../server-api/http-utils.mjs';
import {
  HSTS_HEADER,
  HTML_CSP,
  PERMISSIONS_POLICY,
  PROXY_CONTENT_SECURITY_POLICY,
  applyBaselineSecurityHeaders
} from '../server-api/proxy-headers.mjs';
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

async function startNodeServer(t, extraEnv = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v199-test-password',
    SESSION_SECRET: 'v199-session-secret-0123456789abcdef',
    ...extraEnv
  });
  t.after(() => stopNodeServer(srv.proc));
  return srv;
}

async function makeCfCookie(password = 'v199-cf-pw', sessionSecret = 'v199-cf-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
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
// 1. V21a: Config drift cleanup (Dockerfile, .env.example, docker-compose.yml)
// ---------------------------------------------------------------------------
test('v1.9.9 V21a: Dockerfile, .env.example, and docker-compose.yml align defaults and allow PASSWORD_HASH-only boot', async () => {
  const dockerfile = await readProjectFile('Dockerfile');
  const envExample = await readProjectFile('.env.example');
  const dockerCompose = await readProjectFile('docker-compose.yml');

  // Dockerfile aligns REQUEST_TIMEOUT with server.mjs v1.9.5 default (8000)
  assert.match(dockerfile, /^ENV REQUEST_TIMEOUT=8000$/m);
  assert.doesNotMatch(dockerfile, /^ENV REQUEST_TIMEOUT=5000$/m);

  // .env.example aligns REQUEST_TIMEOUT=8000, removes stale Chrome/91 UA, comments out optional overrides duplicating built-ins
  assert.match(envExample, /^REQUEST_TIMEOUT=8000$/m);
  assert.doesNotMatch(envExample, /Chrome\/91\./, '.env.example must not pin stale Chrome/91 UA');
  assert.match(envExample, /^#\s*USER_AGENT=.*Chrome\/122\./m);
  assert.doesNotMatch(envExample, /^USER_AGENT=/m, 'USER_AGENT should stay commented out so upgrades inherit built-in default');
  assert.doesNotMatch(envExample, /^BLOCKED_IP_PREFIXES=/m, 'redundant active BLOCKED_IP_PREFIXES must be commented out');
  assert.doesNotMatch(envExample, /^FILTERED_HEADERS=/m, 'redundant active FILTERED_HEADERS must be commented out');

  // docker-compose.yml allows PASSWORD_HASH-only deployments without failing compose validation
  assert.doesNotMatch(dockerCompose, /\$\{PASSWORD:\?/, 'docker-compose.yml must not reject PASSWORD_HASH-only .env via ${PASSWORD:?...}');
  assert.match(dockerCompose, /PASSWORD=\$\{PASSWORD:-\}/);
  assert.match(dockerCompose, /PASSWORD_HASH=\$\{PASSWORD_HASH:-\}/);
});

// ---------------------------------------------------------------------------
// 2. V21b: Shared parseCsvList, mergeCorsHeaders, applyProxyCorsHeaders & applyBaselineSecurityHeaders
// ---------------------------------------------------------------------------
test('v1.9.9 V21b: shared http-utils & proxy-headers helpers unify CSV parsing, CORS/Vary merging, and baseline security headers across all 6 entrypoints', async () => {
  // 2a) Unit tests for parseCsvList, mergeCorsHeaders, applyProxyCorsHeaders, applyBaselineSecurityHeaders
  assert.deepEqual(parseCsvList(' X-Foo , x-bar, ,X-BAZ '), ['x-foo', 'x-bar', 'x-baz']);
  assert.deepEqual(parseCsvList(undefined, 'LocalHost, 127.0.0.1'), ['localhost', '127.0.0.1']);
  assert.deepEqual(parseCsvList('', ''), []);

  // Plain object CORS/Vary merge returns shallow copy, deduplicates Vary case-insensitively, replaces mixed-case ACAO
  const original = { vary: 'Accept-Encoding', 'access-control-allow-origin': 'https://old.example', 'Cache-Control': 'no-store' };
  const mergedObj = applyProxyCorsHeaders(original, 'https://app.example');
  assert.notEqual(mergedObj, original);
  assert.equal(original.vary, 'Accept-Encoding', 'plain object input must not be mutated');
  assert.equal(mergedObj.vary, 'Accept-Encoding, Origin');
  assert.equal(mergedObj['Access-Control-Allow-Origin'], 'https://app.example');
  assert.equal(mergedObj['access-control-allow-origin'], undefined);
  assert.equal(applyProxyCorsHeaders(original, ''), original, 'empty CORS returns target untouched');

  // Web Headers merge preserves existing Vary tokens and avoids duplicates
  const webHeaders = new Headers({ Vary: 'Accept-Encoding' });
  applyProxyCorsHeaders(webHeaders, 'https://app.example', { preflight: true });
  applyProxyCorsHeaders(webHeaders, 'https://app.example', { preflight: true });
  assert.equal(webHeaders.get('vary'), 'Accept-Encoding, Origin');
  assert.equal(webHeaders.get('access-control-allow-origin'), 'https://app.example');
  assert.equal(webHeaders.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');

  // Node ServerResponse-like target merges Vary via getHeader/setHeader
  const nodeBag = { vary: 'Accept-Encoding' };
  const fakeRes = {
    getHeader(k) { return nodeBag[k.toLowerCase()]; },
    setHeader(k, v) { nodeBag[k.toLowerCase()] = v; }
  };
  mergeCorsHeaders(fakeRes, buildApiCorsHeaders('https://client.example'));
  assert.equal(nodeBag.vary, 'Accept-Encoding, Origin');
  assert.equal(nodeBag['access-control-allow-origin'], 'https://client.example');

  // applyBaselineSecurityHeaders supports optional contentSecurityPolicy and frameOptions: null
  const proxyHdrs = applyBaselineSecurityHeaders(new Headers(), {
    isHttps: true,
    includeNoStore: true,
    frameOptions: null,
    contentSecurityPolicy: PROXY_CONTENT_SECURITY_POLICY
  });
  assert.equal(proxyHdrs.get('x-content-type-options'), 'nosniff');
  assert.equal(proxyHdrs.get('x-frame-options'), null);
  assert.equal(proxyHdrs.get('referrer-policy'), 'no-referrer');
  assert.equal(proxyHdrs.get('permissions-policy'), PERMISSIONS_POLICY);
  assert.equal(proxyHdrs.get('content-security-policy'), PROXY_CONTENT_SECURITY_POLICY);
  assert.equal(proxyHdrs.get('strict-transport-security'), HSTS_HEADER);
  assert.equal(proxyHdrs.get('cache-control'), 'no-store');

  // 2b) functions/api/auth/[[action]].js now includes X-Frame-Options: DENY across all responses
  for (const [label, res] of [
    ['status HTTPS', await cfAuth({
      request: new Request('https://tv.example/api/auth/status'),
      env: { PASSWORD: 'pw' },
      params: { action: ['status'] }
    })],
    ['login 401 HTTP', await cfAuth({
      request: new Request('http://tv.example/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' })
      }),
      env: { PASSWORD: 'pw' },
      params: { action: ['login'] }
    })],
    ['logout 200 HTTPS', await cfAuth({
      request: new Request('https://tv.example/api/auth/logout', { method: 'POST' }),
      env: { PASSWORD: 'pw' },
      params: { action: ['logout'] }
    })],
    ['unknown 404 HTTPS', await cfAuth({
      request: new Request('https://tv.example/api/auth/unknown'),
      env: { PASSWORD: 'pw' },
      params: { action: ['unknown'] }
    })]
  ]) {
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options DENY`);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${label}: Referrer-Policy`);
    assert.equal(res.headers.get('permissions-policy'), PERMISSIONS_POLICY, `${label}: Permissions-Policy`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${label}: Cache-Control`);
    if (label.includes('HTTPS')) {
      assert.equal(res.headers.get('strict-transport-security'), HSTS_HEADER, `${label}: HSTS`);
    } else {
      assert.equal(res.headers.get('strict-transport-security'), null, `${label}: no HSTS on HTTP`);
    }
  }

  // 2c) functions/_middleware.js, functions/api/v1/[[path]].js, functions/proxy/[[path]].js unified headers
  const mwHtml = await cfMiddleware({
    request: new Request('https://tv.example/about.html'),
    env: { PASSWORD: 'pw' },
    next: async () => new Response('<html>about</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
  });
  assert.equal(mwHtml.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(mwHtml.headers.get('content-security-policy'), HTML_CSP);
  assert.equal(mwHtml.headers.get('strict-transport-security'), HSTS_HEADER);

  const v1Opt = cfApiV1Options({
    request: new Request('https://tv.example/api/v1/search', { method: 'OPTIONS' }),
    env: { CORS_ORIGIN: 'https://client.example' }
  });
  assert.equal(v1Opt.status, 204);
  assert.equal(v1Opt.headers.get('x-frame-options'), 'DENY');
  assert.equal(v1Opt.headers.get('vary'), 'Origin');
  assert.equal(v1Opt.headers.get('cache-control'), 'no-store');

  const v1Unauth = await cfApiV1({
    request: new Request('https://tv.example/api/v1'),
    env: { API_KEY: 'v199-api-key-0123456789', CORS_ORIGIN: 'https://client.example' }
  });
  assert.equal(v1Unauth.status, 401);
  assert.equal(v1Unauth.headers.get('x-frame-options'), 'DENY');
  assert.equal(v1Unauth.headers.get('vary'), 'Origin');

  const proxyOpt = await cfProxyOptions({
    request: new Request('https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.ts', { method: 'OPTIONS' }),
    env: { CORS_ORIGIN: 'https://client.example' }
  });
  assert.equal(proxyOpt.status, 204);
  assert.equal(proxyOpt.headers.get('x-frame-options'), null);
  assert.equal(proxyOpt.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(proxyOpt.headers.get('permissions-policy'), PERMISSIONS_POLICY);
  assert.equal(proxyOpt.headers.get('strict-transport-security'), HSTS_HEADER);
  assert.equal(proxyOpt.headers.get('vary'), 'Origin');

  // 2d) Structural deduplication across all 6 entrypoints
  for (const relPath of [
    'server.mjs',
    'server-api/standalone.mjs',
    'functions/_middleware.js',
    'functions/api/auth/[[action]].js',
    'functions/api/v1/[[path]].js',
    'functions/proxy/[[path]].js'
  ]) {
    const src = await readProjectFile(relPath);
    assert.match(src, /applyBaselineSecurityHeaders\(/, `${relPath} must use shared applyBaselineSecurityHeaders`);
    assert.doesNotMatch(src, /['"]Referrer-Policy['"]/, `${relPath} must not hardcode Referrer-Policy`);
    assert.doesNotMatch(src, /['"]Permissions-Policy['"]/, `${relPath} must not hardcode Permissions-Policy`);
    assert.doesNotMatch(src, /['"]Strict-Transport-Security['"]/, `${relPath} must not hardcode Strict-Transport-Security`);
  }

  const serverSrc = await readProjectFile('server.mjs');
  const nodeFetchSrc = await readProjectFile('server-api/node-fetch.mjs');
  const cfProxySrc = await readProjectFile('functions/proxy/[[path]].js');

  assert.doesNotMatch(serverSrc, /function\s+withProxyCors\b/, 'server.mjs must not duplicate withProxyCors');
  assert.doesNotMatch(cfProxySrc, /function\s+applyProxyCorsHeaders\b/, 'CF proxy must import shared applyProxyCorsHeaders');
  assert.doesNotMatch(serverSrc, /function\s+parseCsvList\b/, 'server.mjs must import shared parseCsvList');
  assert.doesNotMatch(nodeFetchSrc, /function\s+parseCsvList\b/, 'node-fetch.mjs must import shared parseCsvList');
});

// ---------------------------------------------------------------------------
// 3. V21c: server.mjs startup FILTERED_HEADERS, Vary merge, zero dead etag & async single-stat static serving
// ---------------------------------------------------------------------------
test('v1.9.9 V21c: server.mjs parses FILTERED_HEADERS once, merges Vary cleanly, removes dead code & sync static statSync calls', async t => {
  const serverSrc = await readProjectFile('server.mjs');
  assert.doesNotMatch(serverSrc, /cached\.etag\b/, 'PRE_RENDERED_PAGES must not keep dead cached.etag');
  assert.match(serverSrc, /EFFECTIVE_DROPPED_PROXY_HEADERS/);

  const proxyHeadersFnStart = serverSrc.indexOf('function proxyResponseHeaders(');
  const proxyHeadersFnEnd = serverSrc.indexOf('\nfunction ', proxyHeadersFnStart + 10);
  const proxyHeadersBody = serverSrc.slice(proxyHeadersFnStart, proxyHeadersFnEnd);
  assert.doesNotMatch(proxyHeadersBody, /process\.env\.FILTERED_HEADERS/, 'proxyResponseHeaders must not re-parse FILTERED_HEADERS per request');

  const serveStaticStart = serverSrc.indexOf('async function serveStaticFile(');
  const clampStart = serverSrc.indexOf('\nfunction clampProxyRangeHeader(', serveStaticStart);
  const staticBlock = serverSrc.slice(serveStaticStart, clampStart);
  assert.doesNotMatch(staticBlock, /fs\.statSync\b/, 'static serving path must not call synchronous fs.statSync');
  assert.doesNotMatch(staticBlock, /fs\.realpathSync\b/, 'static serving path must not call synchronous fs.realpathSync');

  // E2E check: custom FILTERED_HEADERS + CORS_ORIGIN Vary merge + static file serving (root & subdir)
  const mockProxy = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/plain',
      'X-Custom-Drop': 'secret-header',
      'X-Keep-Me': 'visible',
      Vary: 'Accept-Encoding'
    });
    res.end('ok-body');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`,
    FILTERED_HEADERS: 'X-Custom-Drop, x-extra-drop',
    CORS_ORIGIN: 'https://app.example'
  });
  const cookie = await loginCookie(port, 'v199-test-password');

  const proxyRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://mock.upstream.test/data')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(proxyRes.status, 200);
  assert.equal(proxyRes.body, 'ok-body');
  assert.equal(proxyRes.headers['x-custom-drop'], undefined, 'startup FILTERED_HEADERS must be stripped');
  assert.equal(proxyRes.headers['x-keep-me'], 'visible');
  assert.equal(proxyRes.headers['access-control-allow-origin'], 'https://app.example');
  assert.equal(proxyRes.headers.vary, 'Accept-Encoding, Origin');

  // Static files: root file & subdirectory + 304 + 404 on missing/dotfile
  const robots = await rawHttpRequest({ port, path: '/robots.txt' });
  assert.equal(robots.status, 200);
  assert.equal(robots.headers['x-frame-options'], 'SAMEORIGIN');
  assert.ok(robots.headers.etag);
  const robots304 = await rawHttpRequest({
    port,
    path: '/robots.txt',
    headers: { 'If-None-Match': robots.headers.etag }
  });
  assert.equal(robots304.status, 304);

  const asset = await rawHttpRequest({ port, path: '/libs/sha256.min.js' });
  assert.equal(asset.status, 200);
  assert.match(asset.headers['cache-control'] || '', /max-age=/);

  const missing = await rawHttpRequest({ port, path: '/js/does-not-exist-v199.js' });
  assert.equal(missing.status, 404);
});

// ---------------------------------------------------------------------------
// 4. V21d: CF proxy drops recursive flattening and achieves byte-for-byte ABR master parity with Node
// ---------------------------------------------------------------------------
test('v1.9.9 V21d: CF proxy removes processMasterPlaylist/isMediaFile and matches Node byte-for-byte on multi-bitrate ABR master playlists', async t => {
  const cfProxySrc = await readProjectFile('functions/proxy/[[path]].js');
  assert.doesNotMatch(cfProxySrc, /\bprocessMasterPlaylist\b/);
  assert.doesNotMatch(cfProxySrc, /\bprocessM3u8Content\b/);
  assert.doesNotMatch(cfProxySrc, /\bpickStricterCacheControl\b/);
  assert.doesNotMatch(cfProxySrc, /\bisMediaFile\b/);
  assert.doesNotMatch(cfProxySrc, /\bMAX_RECURSION\b/);

  const abrMaster = [
    '\uFEFF#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080',
    '1080p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=9999999,RESOLUTION=3840x2160',
    'javascript:alert(1)',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=2560x1440',
    'file:///etc/passwd'
  ].join('\r\n') + '\r\n';

  const mockProxy = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    if (parsed.pathname === '/abr/start.m3u8') {
      res.writeHead(302, { Location: 'http://cdn.abr.test/hls/v1/master.m3u8' });
      res.end();
      return;
    }
    if (parsed.pathname === '/hls/v1/master.m3u8') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'public, max-age=1800'
      });
      res.end(abrMaster);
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
  const nodeCookie = await loginCookie(port, 'v199-test-password');

  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'v199-cf-pw', SESSION_SECRET: 'v199-cf-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const cfFetched = [];
  globalThis.fetch = async url => {
    const target = String(url);
    cfFetched.push(target);
    if (target === 'http://cdn.abr.test/abr/start.m3u8') {
      return new Response(null, { status: 302, headers: { Location: 'http://cdn.abr.test/hls/v1/master.m3u8' } });
    }
    if (target === 'http://cdn.abr.test/hls/v1/master.m3u8') {
      return new Response(abrMaster, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=1800' }
      });
    }
    return new Response('unexpected', { status: 404 });
  };

  const targetPath = `/proxy/${encodeURIComponent('http://cdn.abr.test/abr/start.m3u8')}`;
  const nodeRes = await rawHttpRequest({ port, path: targetPath, headers: { Cookie: nodeCookie } });
  const cfRes = await cfProxy({
    request: new Request(`https://tv.example${targetPath}`, { headers: { Cookie: cfCookie } }),
    env: cfEnv
  });

  assert.equal(nodeRes.status, 200);
  assert.equal(cfRes.status, 200);
  const cfBody = await cfRes.text();
  assert.equal(cfBody, nodeRes.body, 'CF and Node ABR master playlist rewrites must match byte-for-byte');
  assert.ok(cfBody.includes('/proxy/http%3A%2F%2Fcdn.abr.test%2Fhls%2Fv1%2F720p%2Findex.m3u8'));
  assert.ok(cfBody.includes('/proxy/http%3A%2F%2Fcdn.abr.test%2Fhls%2Fv1%2F1080p%2Findex.m3u8'));
  assert.doesNotMatch(cfBody, /javascript:|file:|3840x2160|2560x1440/i, 'disallowed variant URIs and orphan STREAM-INF tags must be dropped');
  assert.deepEqual(cfFetched, [
    'http://cdn.abr.test/abr/start.m3u8',
    'http://cdn.abr.test/hls/v1/master.m3u8'
  ], 'CF proxy must only follow the HTTP redirect and never recursively fetch sub-playlists');
  assert.equal(nodeRes.headers['cache-control'], 'private, max-age=60');
  assert.equal(cfRes.headers.get('cache-control'), 'private, max-age=60');
});

// ---------------------------------------------------------------------------
// 5. Workers zero node:* import redline across ALL shared server-api/* & functions/*
// ---------------------------------------------------------------------------
test('v1.9.9 redline: zero node:* imports across all Workers-shared server-api/* and functions/*', async () => {
  const serverApiFiles = await collectFiles(path.join(rootDir, 'server-api'), '.mjs');
  const functionFiles = await collectFiles(path.join(rootDir, 'functions'), '.js');
  assert.ok(serverApiFiles.length > 0 && functionFiles.length > 0);

  for (const fullPath of [...serverApiFiles, ...functionFiles]) {
    const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (relPath.startsWith('server-api/') && NODE_ONLY_SERVER_API_FILES.has(path.basename(relPath))) {
      continue;
    }
    const src = await readProjectFile(relPath);
    assert.doesNotMatch(src, /from\s+['"]node:|import\s*\(\s*['"]node:/, `${relPath} must never import node:*`);
  }
});
