import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs, { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import vm from 'node:vm';

import * as auth from '../server-api/auth.mjs';
import { onRequest as middlewareOnRequest } from '../functions/_middleware.js';
import { onRequest as authOnRequest } from '../functions/api/auth/[[action]].js';
import { onRequest as proxyOnRequest, onRequestOptions as proxyOnOptions } from '../functions/proxy/[[path]].js';
import { getFreePort, rawHttpStatus, readProjectFile, rootDir, startNodeServer, stopNodeServer } from './helpers/server.mjs';

test('server-api/auth.mjs exports exact contract and enforces HMAC session security', async () => {
  assert.deepEqual(Object.keys(auth).sort(), [
    'SESSION_COOKIE_NAME',
    'SESSION_TTL_MS',
    'buildClearCookieHeader',
    'buildSetCookieHeader',
    'createSessionToken',
    'parseCookies',
    'renderEnvInjection',
    'resolvePasswordHash',
    'sha256Hex',
    'timingSafeEqualHex',
    'verifyPasswordInput',
    'verifySessionToken'
  ]);
  assert.equal(auth.SESSION_COOKIE_NAME, 'libretv_session');
  assert.equal(auth.SESSION_TTL_MS, 7 * 24 * 60 * 60 * 1000);

  // Known SHA-256 vector
  assert.equal(await auth.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const samplePass = 'test-pass-!@#';
  const sampleHash = await auth.sha256Hex(samplePass);
  const otherHash = await auth.sha256Hex('other-pass');

  // resolvePasswordHash precedence
  assert.equal(await auth.resolvePasswordHash({ password: samplePass, passwordHash: otherHash.toUpperCase() }), otherHash);
  assert.equal(await auth.resolvePasswordHash({ password: sampleHash.toUpperCase() }), sampleHash);
  assert.equal(await auth.resolvePasswordHash({ password: samplePass }), sampleHash);
  assert.equal(await auth.resolvePasswordHash({ password: samplePass, passwordHash: 'not-64-hex' }), sampleHash);
  assert.equal(await auth.resolvePasswordHash({}), '');

  // timingSafeEqualHex
  assert.equal(auth.timingSafeEqualHex(sampleHash, sampleHash.toUpperCase()), true);
  assert.equal(auth.timingSafeEqualHex(sampleHash, otherHash), false);
  assert.equal(auth.timingSafeEqualHex('', ''), false);
  assert.equal(auth.timingSafeEqualHex('abcd', 'abcde'), false);
  assert.equal(auth.timingSafeEqualHex(null, sampleHash), false);

  // parseCookies edge cases & prototype pollution guard
  const parsed = auth.parseCookies('a=1; libretv_session="v1.123"; libretv_session=second; __proto__=bad; constructor=bad; bad=%E0%A4%A; eq=x=y');
  assert.equal(parsed.a, '1');
  assert.equal(parsed.libretv_session, 'v1.123');
  assert.equal(parsed.bad, '%E0%A4%A');
  assert.equal(parsed.eq, 'x=y');
  assert.equal(Object.hasOwn(parsed, '__proto__'), false);
  assert.equal(Object.hasOwn(parsed, 'constructor'), false);

  // Session token creation, verification, expiry, clock skew, tampering, rotation
  const now = 1_750_000_000_000;
  const token = await auth.createSessionToken(sampleHash, now, auth.SESSION_TTL_MS);
  assert.match(token, /^v1\.\d+\.[a-f0-9]{32}\.[a-f0-9]{64}$/);
  assert.equal(await auth.verifySessionToken(token, sampleHash, now + 1000), true);
  assert.equal(await auth.verifySessionToken(token, sampleHash, now + auth.SESSION_TTL_MS), false, 'expired token');
  assert.equal(await auth.verifySessionToken(token, otherHash, now + 1000), false, 'rotated password');

  const tamperedSig = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
  assert.equal(await auth.verifySessionToken(tamperedSig, sampleHash, now + 1000), false);

  const farFutureToken = await auth.createSessionToken(sampleHash, now, auth.SESSION_TTL_MS + 120_000);
  assert.equal(await auth.verifySessionToken(farFutureToken, sampleHash, now), false, 'beyond TTL+skew');

  // verifyPasswordInput
  assert.equal(await auth.verifyPasswordInput({ password: samplePass }, sampleHash), true);
  assert.equal(await auth.verifyPasswordInput({ hash: sampleHash.toUpperCase() }, sampleHash), true);
  assert.equal(await auth.verifyPasswordInput({ password: 'wrong' }, sampleHash), false);
  assert.equal(await auth.verifyPasswordInput({ hash: 'short' }, sampleHash), false);
  assert.equal(await auth.verifyPasswordInput({ password: samplePass }, ''), false);

  // Cookie builders
  assert.equal(
    auth.buildSetCookieHeader('tok', { secure: true, maxAgeSeconds: 604800 }),
    'libretv_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure'
  );
  assert.equal(
    auth.buildSetCookieHeader('tok', { secure: false, maxAgeSeconds: 604800 }),
    'libretv_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800'
  );
  assert.equal(
    auth.buildClearCookieHeader({ secure: true }),
    'libretv_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure'
  );

  // renderEnvInjection never leaks password or hash
  const renderedTrue = auth.renderEnvInjection('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script><!-- {{PASSWORD}} -->', { passwordConfigured: true });
  assert.ok(renderedTrue.includes('window.__ENV__.PASSWORD_PROTECTED = true; window.__ENV__.AUTH_MODE = "session";'));
  assert.ok(!renderedTrue.includes('{{PASSWORD}}'));
  const renderedFalse = auth.renderEnvInjection('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', { passwordConfigured: false });
  assert.ok(renderedFalse.includes('window.__ENV__.PASSWORD_PROTECTED = false; window.__ENV__.AUTH_MODE = "session";'));
});

test('Cloudflare Pages middleware, auth endpoint, and proxy enforce session cookies, SSRF, binary safety, and CORS stripping', async () => {
  const pass = 'cf-unit-pass-' + crypto.randomBytes(6).toString('hex');
  const hash = await auth.sha256Hex(pass);

  // Middleware
  const rawHtml = '<script>window.__ENV__ = {}; window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>';
  const mwRes = await middlewareOnRequest({
    env: { PASSWORD_HASH: hash },
    next: async () => new Response(rawHtml, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(rawHtml.length) }
    })
  });
  assert.equal(mwRes.headers.get('content-length'), null);
  const mwHtml = await mwRes.text();
  assert.ok(mwHtml.includes('window.__ENV__.PASSWORD_PROTECTED = true; window.__ENV__.AUTH_MODE = "session";'));
  assert.ok(!mwHtml.includes(hash));
  assert.ok(!mwHtml.includes('{{PASSWORD}}'));

  // Auth endpoint: unconfigured, methods, content-type, limits, login, status, logout
  const jsonHeaders = { 'Content-Type': 'application/json' };
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ password: 'x' }) }),
    env: {},
    params: { action: ['login'] }
  })).status, 503);
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'GET' }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  })).status, 405);
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', body: JSON.stringify({ password: pass }) }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  })).status, 415);
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ password: 'a'.repeat(5000) }) }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  })).status, 413);
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', headers: jsonHeaders, body: '{bad' }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  })).status, 400);
  assert.equal((await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ password: 'wrong' }) }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  })).status, 401);

  const loginRes = await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ password: pass }) }),
    env: { PASSWORD: pass },
    params: { action: ['login'] }
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get('cache-control'), 'no-store');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /^libretv_session=v1\.\d+\.[a-f0-9]{32}\.[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure$/);
  const cookie = setCookie.split(';')[0];

  const statusRes = await authOnRequest({
    request: new Request('https://tv.example/api/auth/status', { headers: { Cookie: cookie } }),
    env: { PASSWORD: pass },
    params: { action: ['status'] }
  });
  assert.deepEqual(await statusRes.json(), { configured: true, authenticated: true });

  const logoutRes = await authOnRequest({
    request: new Request('https://tv.example/api/auth/logout', { method: 'POST' }),
    env: { PASSWORD: pass },
    params: { action: ['logout'] }
  });
  assert.match(logoutRes.headers.get('set-cookie') || '', /libretv_session=;.*Max-Age=0; Secure$/);

  // Proxy function
  const origFetch = globalThis.fetch;
  try {
    // Rejects legacy ?auth= without cookie
    const unauth = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}?auth=${hash}`),
      env: { PASSWORD: pass },
      waitUntil() {}
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('access-control-allow-origin'), null);

    // onOptions emits no wildcard ACAO
    const optRes = await proxyOnOptions();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);

    // SSRF blocking (IPv4, CGNAT, IPv6, hex-compressed IPv4-mapped, NAT64, 6to4)
    for (const target of [
      'http://localhost/x', 'http://sub.localhost/x', 'http://127.0.0.1/x',
      'http://10.0.0.1/x', 'http://100.100.100.200/latest/meta-data/', 'http://169.254.169.254/latest/meta-data/',
      'http://172.16.0.1/x', 'http://192.168.1.1/x', 'http://198.18.0.1/x', 'http://0.0.0.0/x',
      'http://[::1]/x', 'http://[::7f00:1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://[::ffff:7f00:1]/x',
      'http://[64:ff9b::7f00:1]/x', 'http://[64:ff9b:1::1]/x', 'http://[fc00::1]/x', 'http://[fe80::1]/x',
      'http://[2002:7f00:0001::1]/x', 'http://2130706433/x', 'http://0x7f000001/x'
    ]) {
      const r = await proxyOnRequest({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(target)}`, { headers: { Cookie: cookie } }),
        env: { PASSWORD: pass },
        waitUntil() {}
      });
      assert.equal(r.status, 403, `CF proxy must block ${target}`);
    }

    // Redirect to SSRF target blocked with 403
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
    const redir = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/hop')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: pass },
      waitUntil() {}
    });
    assert.equal(redir.status, 403);

    // Binary .m4s / .key preserved + Range forwarded + 206 + upstream ACAO/ACAC/Set-Cookie stripped
    const rawBytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x81, 0xde, 0xad, 0xbe, 0xef]);
    for (const ext of ['.m4s', '.key']) {
      let seenSignal = false;
      let seenRange = null;
      globalThis.fetch = async (_url, opts) => {
        seenSignal = Boolean(opts.signal);
        seenRange = opts.headers.get('Range');
        return new Response(rawBytes, {
          status: 206,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Range': 'bytes 0-8/100',
            'Set-Cookie': 'evil=1',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Credentials': 'true'
          }
        });
      };
      const r = await proxyOnRequest({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/item${ext}`)}`, {
          headers: { Cookie: cookie, Range: 'bytes=0-8' }
        }),
        env: { PASSWORD: pass },
        waitUntil() {}
      });
      assert.equal(seenSignal, true);
      assert.equal(seenRange, 'bytes=0-8');
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('set-cookie'), null);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
      assert.equal(r.headers.get('access-control-allow-credentials'), null);
      assert.deepEqual(Array.from(new Uint8Array(await r.arrayBuffer())), Array.from(rawBytes));
    }

    // .m3u8 with application/octet-stream still rewritten as text without ?auth=
    globalThis.fetch = async () => new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:6,\ns0.m4s\n', {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*' }
    });
    const m3u8Res = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/v/index.m3u8')}`, {
        headers: { Cookie: cookie }
      }),
      env: { PASSWORD: pass },
      waitUntil() {}
    });
    assert.equal(m3u8Res.status, 200);
    assert.equal(m3u8Res.headers.get('access-control-allow-origin'), null);
    const m3u8Text = await m3u8Res.text();
    assert.ok(m3u8Text.includes('/proxy/https%3A%2F%2Fcdn.example%2Fv%2Fk.key'));
    assert.ok(m3u8Text.includes('/proxy/https%3A%2F%2Fcdn.example%2Fv%2Fs0.m4s'));
    assert.ok(!m3u8Text.includes('?auth='));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('frontend password.js, api.js, and diagnostics.js use session auth without duplicate events or leaks', async () => {
  assert.equal(existsSync(path.join(rootDir, 'js/proxy-auth.js')), false, 'obsolete js/proxy-auth.js should be removed');
  assert.equal(existsSync(path.join(rootDir, 'js/sha256.js')), false, 'obsolete js/sha256.js should be removed');
  const storage = new Map([
    ['userPassword', 'legacy-secret'],
    ['passwordHash', 'a'.repeat(64)],
    ['proxyAuthHash', 'a'.repeat(64)]
  ]);
  const localStorage = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  };
  let verifiedEvents = 0;
  let authStatusPayload = { configured: true, authenticated: true };
  const fetchCalls = [];
  const baseFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    fetchCalls.push({ url, init });
    if (url === '/api/auth/status') {
      return new Response(JSON.stringify(authStatusPayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/api/auth/login') {
      const body = JSON.parse(init.body || '{}');
      return new Response(JSON.stringify({ ok: body.password === 'good' }), {
        status: body.password === 'good' ? 200 : 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url === '/api/v1/play') {
      return new Response(JSON.stringify({ ok: true, passthrough: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('ok', { status: 200 });
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    Request,
    Response,
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
    localStorage,
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
    document: {
      addEventListener() {},
      getElementById() { return null; },
      dispatchEvent(ev) { if (ev?.type === 'passwordVerified') verifiedEvents++; }
    },
    fetch: baseFetch,
    window: {
      __ENV__: { PASSWORD_PROTECTED: true, AUTH_MODE: 'session' },
      location: { origin: 'https://tv.example' },
      fetch: baseFetch
    }
  };
  sandbox.window.localStorage = localStorage;
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/config.js'), sandbox);
  vm.runInContext(await readProjectFile('js/password.js'), sandbox);
  vm.runInContext(await readProjectFile('js/api.js'), sandbox);
  vm.runInContext(await readProjectFile('js/diagnostics.js'), sandbox);

  assert.equal(typeof sandbox.window.checkSession, 'function');
  assert.equal(typeof sandbox.window.waitForPasswordReady, 'function');
  assert.equal(typeof sandbox.window.handleAuthExpired, 'function');

  // api.js passes /api/auth/*, /api/v1/*, and removed dead route /api/special straight through to original fetch,
  // and blocks unverified /api/search and /api/detail with 401 JSON Response
  const v1Res = await sandbox.window.fetch('/api/v1/play');
  assert.equal(v1Res.status, 200);
  assert.equal((await v1Res.json()).passthrough, true);

  const specialRes = await sandbox.window.fetch('/api/special');
  assert.equal(specialRes.status, 200);
  assert.equal(await specialRes.text(), 'ok');

  for (const blockedPath of ['/api/search?wd=test', '/api/detail?id=1']) {
    const res = await sandbox.window.fetch(blockedPath);
    assert.ok(res instanceof Response, `${blockedPath} must return Response, not undefined`);
    assert.equal(res.status, 401, `${blockedPath} must return 401 when unverified`);
  }

  // initPasswordProtection: unverified -> authenticated dispatches passwordVerified ONCE and clears legacy storage
  await sandbox.window.initPasswordProtection();
  assert.equal(verifiedEvents, 1);
  assert.equal(sandbox.window.isPasswordVerified(), true);
  assert.equal(storage.has('userPassword'), false);
  assert.equal(storage.has('passwordHash'), false);
  assert.equal(storage.has('proxyAuthHash'), false);
  const stored = JSON.parse(storage.get('passwordVerified'));
  assert.equal(stored.verified, true);
  assert.equal('passwordHash' in stored, false);

  // Re-running initPasswordProtection when ALREADY verified must NOT dispatch a duplicate passwordVerified event
  await sandbox.window.initPasswordProtection();
  assert.equal(verifiedEvents, 1, 'already-verified session must not double-dispatch passwordVerified');

  // If backend reports authenticated: false, stale localStorage flag is cleared
  authStatusPayload = { configured: true, authenticated: false };
  await sandbox.window.initPasswordProtection();
  assert.equal(sandbox.window.isPasswordVerified(), false);
  assert.equal(storage.has('passwordVerified'), false);

  // verifyPassword uses POST /api/auth/login with same-origin credentials and stores no secret
  assert.equal(await sandbox.window.verifyPassword('wrong'), false);
  assert.equal(await sandbox.window.verifyPassword('good'), true);
  const loginCall = fetchCalls.filter(c => c.url === '/api/auth/login').at(-1);
  assert.equal(loginCall.init.credentials, 'same-origin');
  assert.equal(storage.has('passwordHash'), false);
});

test('legacy unverified platform files and unused node-fetch dependency are removed', async () => {
  for (const removed of [
    'api/proxy/[...path].mjs',
    'vercel.json',
    'middleware.js',
    'netlify/edge-functions/inject-env.js',
    'netlify/functions/proxy.mjs',
    'netlify.toml',
    'render.yaml'
  ]) {
    assert.equal(existsSync(path.join(rootDir, removed)), false, `${removed} should be removed`);
  }
  const pkg = JSON.parse(await readProjectFile('package.json'));
  assert.equal(pkg.dependencies['node-fetch'], undefined);
  const lockRaw = await readProjectFile('package-lock.json');
  assert.ok(!lockRaw.includes('"node_modules/node-fetch"'), 'node-fetch should not remain in package-lock.json');
});

test('server.mjs enforces static allowlist, HttpOnly session auth, brute-force limit, SSRF, and proxy limits', async t => {
  const pass = 'node-e2e-' + crypto.randomBytes(6).toString('hex');
  const hash = await auth.sha256Hex(pass);

  // 1) Unconfigured server
  {
    const srv = await startNodeServer({ PASSWORD: '', PASSWORD_HASH: '' });
    t.after(() => stopNodeServer(srv.proc));
    const html = await (await fetch(`${srv.base}/`)).text();
    assert.ok(html.includes('window.__ENV__.PASSWORD_PROTECTED = false; window.__ENV__.AUTH_MODE = "session";'));
    assert.deepEqual(await (await fetch(`${srv.base}/api/auth/status`)).json(), { configured: false, authenticated: false });
    assert.equal((await fetch(`${srv.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x' })
    })).status, 503);
    assert.equal((await fetch(`${srv.base}/proxy/${encodeURIComponent('https://example.com/')}`)).status, 401);
    await stopNodeServer(srv.proc);
  }

  // 2) Configured server with PASSWORD_HASH + mock forward proxy for streaming/retry/SSRF-redirect tests
  const hits = { '/404': 0, '/503-then-ok': 0, '/redirect-ssrf': 0 };
  let slowStreamClosed = false;
  let slowTimer = null;
  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/404') {
      hits['/404']++;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    if (pathname === '/503-then-ok') {
      hits['/503-then-ok']++;
      if (hits['/503-then-ok'] === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('retry me');
      } else {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': 'evil=1',
          'Access-Control-Allow-Origin': '*'
        });
        res.end('<script>alert(1)</script>');
      }
      return;
    }
    if (pathname === '/redirect-ssrf') {
      hits['/redirect-ssrf']++;
      res.writeHead(302, { Location: 'http://127.0.0.1:80/secret' });
      res.end();
      return;
    }
    if (pathname === '/oversize-declared') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000' });
      res.end(Buffer.alloc(5000, 65));
      return;
    }
    if (pathname === '/oversize-chunked-first') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(2048, 66));
      res.end();
      return;
    }
    if (pathname === '/slow-stream') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(64, 69));
      res.on('close', () => {
        slowStreamClosed = true;
        if (slowTimer) clearInterval(slowTimer);
      });
      slowTimer = setInterval(() => {
        if (!res.destroyed) res.write(Buffer.alloc(16, 69));
      }, 40);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (slowTimer) clearInterval(slowTimer); mockProxy.close(); });

  const srv = await startNodeServer({
    PASSWORD: '',
    PASSWORD_HASH: hash,
    API_KEY: 'test-api-key-0123456789',
    HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`,
    PROXY_MAX_BYTES: '1024',
    PROXY_RATE_LIMIT: '12',
    MAX_RETRIES: '2'
  });
  t.after(() => stopNodeServer(srv.proc));

  const startupLog = srv.logs.join('');
  assert.ok(startupLog.includes('用户登录密码已设置'));
  assert.ok(!startupLog.includes('未设置 PASSWORD'));
  assert.ok(!startupLog.includes(hash));

  // HTML injection, no x-powered-by, no global ACAO
  for (const pagePath of ['/', '/index.html', '/player.html', '/diagnostics.html', '/s=test']) {
    const r = await fetch(`${srv.base}${pagePath}`);
    assert.equal(r.status, 200, pagePath);
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    const html = await r.text();
    assert.ok(html.includes('window.__ENV__.PASSWORD_PROTECTED = true; window.__ENV__.AUTH_MODE = "session";'));
    assert.ok(!html.includes('{{PASSWORD}}'));
    assert.ok(!html.includes(hash));
  }

  // Static allowlist & traversal denial
  for (const blocked of [
    '/server.mjs', '/package.json', '/Dockerfile', '/server-api/auth.mjs',
    '/scripts/deploy-api.sh', '/test/open-api.test.mjs', '/functions/_middleware.js',
    '/README.md', '/.git/HEAD', '/.env', '/css/../server.mjs', '/css/%2e%2e/server.mjs',
    '/js/..%2fpackage.json', '/SERVER.MJS', '//about.html'
  ]) {
    assert.equal(await rawHttpStatus(srv.port, blocked), 404, `Must return 404 for ${blocked}`);
  }
  assert.equal((await fetch(`${srv.base}/js/config.js`)).headers.get('cache-control'), 'no-cache');
  assert.match((await fetch(`${srv.base}/libs/sha256.min.js`)).headers.get('cache-control') || '', /max-age=/);

  // Scoped CORS on /api/v1 only
  const v1Opt = await fetch(`${srv.base}/api/v1/search`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'GET' }
  });
  assert.equal(v1Opt.status, 204);
  assert.equal(v1Opt.headers.get('access-control-allow-origin'), '*');
  assert.match(v1Opt.headers.get('access-control-allow-headers') || '', /X-API-Key/i);

  // Auth validation
  assert.equal((await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad'
  })).status, 400);
  assert.equal((await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a'.repeat(5000) })
  })).status, 413);

  const loginRes = await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pass })
  });
  assert.equal(loginRes.status, 200);
  const sc = loginRes.headers.get('set-cookie') || '';
  assert.match(sc, /^libretv_session=v1\.\d+\.[a-f0-9]{32}\.[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/);
  const cookie = sc.split(';')[0];

  const httpsLogin = await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ hash })
  });
  assert.match(httpsLogin.headers.get('set-cookie') || '', /; Secure$/);

  assert.deepEqual(await (await fetch(`${srv.base}/api/auth/status`, { headers: { Cookie: cookie } })).json(), {
    configured: true, authenticated: true
  });

  // Legacy ?auth= rejected on /proxy/
  assert.equal((await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}?auth=${hash}`)).status, 401);

  // SSRF direct & redirect blocked with 400 and ZERO retries
  for (const target of [
    'http://127.0.0.1:80/', 'http://[::ffff:7f00:1]/', 'http://[64:ff9b::7f00:1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/', 'http://2130706433/'
  ]) {
    assert.equal((await fetch(`${srv.base}/proxy/${encodeURIComponent(target)}`, { headers: { Cookie: cookie } })).status, 400, target);
  }
  const redirRes = await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/redirect-ssrf')}`, {
    headers: { Cookie: cookie }
  });
  assert.equal(redirRes.status, 400, 'SSRF redirect must return 400');
  assert.equal(hits['/redirect-ssrf'], 1, 'SSRF redirect must NOT be retried');

  // 4xx no-retry, 5xx retry + header hardening
  const r404 = await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/404')}`, { headers: { Cookie: cookie } });
  assert.equal(r404.status, 404);
  assert.equal(hits['/404'], 1);

  const r503 = await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/503-then-ok')}`, { headers: { Cookie: cookie } });
  assert.equal(r503.status, 200);
  assert.equal(hits['/503-then-ok'], 2);
  assert.equal(r503.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r503.headers.get('set-cookie'), null);
  assert.equal(r503.headers.get('access-control-allow-origin'), null);
  assert.match(r503.headers.get('content-security-policy') || '', /sandbox/);

  // PROXY_MAX_BYTES enforcement (declared & chunked)
  assert.equal((await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/oversize-declared')}`, { headers: { Cookie: cookie } })).status, 413);
  assert.equal((await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/oversize-chunked-first')}`, { headers: { Cookie: cookie } })).status, 413);

  // Client disconnect aborts upstream promptly
  const ac = new AbortController();
  await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/slow-stream')}`, {
    headers: { Cookie: cookie },
    signal: ac.signal
  }).then(async r => {
    const reader = r.body.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => {});
  }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(slowStreamClosed, true, 'Upstream stream must close promptly on client disconnect');

  // PROXY_RATE_LIMIT (limit=12; 12 requests already consumed -> 13th gets 429)
  const rLimited = await fetch(`${srv.base}/proxy/${encodeURIComponent('http://mock.upstream.test/ok')}`, { headers: { Cookie: cookie } });
  assert.equal(rLimited.status, 429);
  assert.ok(Number(rLimited.headers.get('retry-after')) > 0);

  // Logout clears cookie
  const logout = await fetch(`${srv.base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /libretv_session=;.*Max-Age=0/);

  // Brute-force login rate limit (15 failures -> 16th gets 429 even with correct password)
  for (let i = 1; i <= 15; i++) {
    assert.equal((await fetch(`${srv.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: `wrong-${i}` })
    })).status, 401);
  }
  const locked = await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pass })
  });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
});

test('zero-dependency server.mjs runs without node_modules, resists XFF spoofing, rejects unsupported encodings, and enforces gzip bomb limits', async t => {
  const pkg = JSON.parse(await readProjectFile('package.json'));
  assert.deepEqual(pkg.dependencies, {}, 'server.mjs must have zero runtime dependencies');
  const lockRaw = await readProjectFile('package-lock.json');
  for (const removed of ['express', 'axios', 'cors', 'dotenv']) {
    assert.ok(!lockRaw.includes(`"node_modules/${removed}"`), `${removed} must not remain in package-lock.json`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-zerodep-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  for (const entry of [
    'server.mjs', 'package.json', 'VERSION.txt', 'robots.txt', 'manifest.json', 'service-worker.js',
    'index.html', 'player.html', 'diagnostics.html', 'about.html', 'cast.html', 'watch.html', 'offline.html',
    'server-api', 'css', 'js', 'libs', 'image', 'download'
  ]) {
    fs.cpSync(path.join(rootDir, entry), path.join(tmpDir, entry), { recursive: true });
  }
  assert.equal(existsSync(path.join(tmpDir, 'node_modules')), false);

  const envPass = 'dotenv-pass-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(path.join(tmpDir, '.env'), `# comment\nPASSWORD="${envPass}"\n`);

  const mockProxy = http.createServer((req, res) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/gzip-ok') {
      const gz = zlib.gzipSync(Buffer.from('hello zero-dep gzip'));
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'GZIP', 'Content-Length': String(gz.length) });
      res.end(gz);
      return;
    }
    if (pathname === '/gzip-bomb') {
      const gz = zlib.gzipSync(Buffer.alloc(4096, 65));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) });
      res.end(gz);
      return;
    }
    if (pathname === '/zstd') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'zstd' });
      res.end(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => mockProxy.close());

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH,
      NODE_PATH: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      PROXY_MAX_BYTES: '1024',
      HTTP_PROXY: `http://127.0.0.1:${mockProxy.address().port}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => stopNodeServer(proc));

  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/VERSION.txt`)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 60));
  }

  // Non-JSON login rejected with 415
  const r415 = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ password: envPass })
  });
  assert.equal(r415.status, 415);

  // Rightmost X-Forwarded-Proto determines Secure flag
  const spoofedProto = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https, http' },
    body: JSON.stringify({ password: envPass })
  });
  assert.equal(spoofedProto.status, 200);
  assert.ok(!(spoofedProto.headers.get('set-cookie') || '').includes('; Secure'), 'spoofed leftmost https must not set Secure');

  const realHttps = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'http, https' },
    body: JSON.stringify({ password: envPass })
  });
  assert.equal(realHttps.status, 200);
  assert.match(realHttps.headers.get('set-cookie') || '', /; Secure$/);
  const cookie = (realHttps.headers.get('set-cookie') || '').split(';')[0];

  // Gzip ok, gzip bomb -> 413, unsupported zstd -> 502
  const rGz = await fetch(`${base}/proxy/${encodeURIComponent('http://mock.upstream.test/gzip-ok')}`, { headers: { Cookie: cookie } });
  assert.equal(rGz.status, 200);
  assert.equal(await rGz.text(), 'hello zero-dep gzip');
  assert.equal((await fetch(`${base}/proxy/${encodeURIComponent('http://mock.upstream.test/gzip-bomb')}`, { headers: { Cookie: cookie } })).status, 413);
  assert.equal((await fetch(`${base}/proxy/${encodeURIComponent('http://mock.upstream.test/zstd')}`, { headers: { Cookie: cookie } })).status, 502);

  // Spoofed leftmost X-Forwarded-For behind trusted proxy cannot bypass brute-force limiter
  for (let i = 1; i <= 15; i++) {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.9` },
      body: JSON.stringify({ password: 'wrong' })
    });
    assert.equal(r.status, 401);
  }
  const blocked = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99, 203.0.113.9' },
    body: JSON.stringify({ password: envPass })
  });
  assert.equal(blocked.status, 429, 'rightmost XFF must enforce rate limit despite randomized leftmost spoofing');

  // Clean SIGTERM exit 0
  proc.kill('SIGTERM');
  const exitCode = await new Promise(resolve => proc.once('exit', code => resolve(code)));
  assert.equal(exitCode, 0);
});

test('Wave 2 frontend fixes: watch.js immediate redirect & returnUrl sanitization, SVG escaping, version-check cache, SW precache, version consistency, and docker-entrypoint PROXY_URL', async () => {
  // 1) watch.js 0ms location.replace + strict same-origin sanitization of returnUrl & back
  const runWatch = async search => {
    let replacedUrl = null;
    const storage = new Map();
    const sandbox = {
      URL,
      URLSearchParams,
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v))
      },
      document: {
        referrer: '',
        getElementById: () => null,
        querySelector: () => null
      },
      window: {
        location: {
          origin: 'https://tv.example',
          search,
          replace: url => { replacedUrl = url; }
        }
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(await readProjectFile('js/watch.js'), sandbox);
    return { replacedUrl: new URL(replacedUrl), storage };
  };

  const validWatch = await runWatch('?id=1&source=ysgc&url=https%3A%2F%2Fcdn.example%2Fa.m3u8&returnUrl=https%3A%2F%2Ftv.example%2Fs%3Dmatrix');
  assert.equal(validWatch.replacedUrl.pathname, '/player.html');
  assert.equal(validWatch.replacedUrl.searchParams.get('returnUrl'), 'https://tv.example/s=matrix');
  assert.equal(validWatch.storage.get('cameFromSearch'), 'true');

  for (const evilSearch of [
    '?url=https%3A%2F%2Fcdn.example%2Fa.m3u8&returnUrl=https%3A%2F%2Fevil.example%2Fphish',
    '?url=https%3A%2F%2Fcdn.example%2Fa.m3u8&returnUrl=javascript%3Aalert(1)',
    '?url=https%3A%2F%2Fcdn.example%2Fa.m3u8&back=%2F%2Fevil.example%2Fx'
  ]) {
    const res = await runWatch(evilSearch);
    assert.equal(res.replacedUrl.searchParams.get('returnUrl'), '/', `Must neutralize ${evilSearch}`);
  }
  assert.match(await readProjectFile('watch.html'), /content="0; url=player\.html"/);

  // 2) createImagePlaceholder escapes XML special characters
  const cfgSandbox = { window: {}, URL, console };
  vm.createContext(cfgSandbox);
  vm.runInContext(await readProjectFile('js/config.js'), cfgSandbox);
  const svgUri = cfgSandbox.createImagePlaceholder('A&B<script>"');
  const svgText = decodeURIComponent(svgUri.slice('data:image/svg+xml;charset=UTF-8,'.length));
  assert.ok(svgText.includes('A&amp;B&lt;script&gt;&quot;'));
  assert.ok(!svgText.includes('<script>'));

  // 3) api.js removes stale 'heimuer' default source fallback
  assert.doesNotMatch(await readProjectFile('js/api.js'), /['"]heimuer['"]/);

  // 4) version-check.js caches remote latest version for 12 hours
  let remoteFetches = 0;
  const vStorage = new Map();
  const vSandbox = {
    AbortController,
    clearTimeout,
    setTimeout,
    console: { log() {}, warn() {}, error() {} },
    localStorage: {
      getItem: k => vStorage.get(k) ?? null,
      setItem: (k, v) => vStorage.set(k, String(v))
    },
    document: { createElement: () => ({}), head: { appendChild() {} }, addEventListener() {} },
    fetch: async url => {
      if (url === '/VERSION.txt') return { ok: true, text: async () => '202612282119\n' };
      remoteFetches++;
      return { ok: true, text: async () => '202612282120\n' };
    }
  };
  vm.createContext(vSandbox);
  vm.runInContext(await readProjectFile('js/version-check.js'), vSandbox);
  assert.equal((await vSandbox.checkForUpdates()).latest, '202612282120');
  assert.equal((await vSandbox.checkForUpdates()).latest, '202612282120');
  assert.equal(remoteFetches, 1, 'second check within 12h must reuse cached latest version');

  // 5) service-worker.js uses pure runtime cacheFirst for versioned /libs/* (not precached)
  const sw = await readProjectFile('service-worker.js');
  const precacheList = sw.match(/const APP_SHELL_ASSETS = \[([\s\S]*?)\];/)?.[1] || '';
  assert.doesNotMatch(precacheList, /'\/libs\//);
  assert.match(sw, /const pathname = toAppRelativePathname\(url\.pathname\);[\s\S]*?pathname\.startsWith\('\/libs\/'\)/);
  assert.match(sw, /async function cacheFirst\(request\)/);
  assert.doesNotMatch(sw, /cacheFirstWithRefresh/);
  assert.match(sw, /const shellAssets = APP_SHELL_ASSETS\.map\(resolveAppAsset\);[\s\S]*?cache\.addAll\(shellAssets\)/);
  assert.equal(existsSync(path.join(rootDir, 'libs/mux-mp4.min.js')), true);

  // 6) Version consistency across package.json, js/config.js, VERSION.txt, and service-worker.js
  const pkg = JSON.parse(await readProjectFile('package.json'));
  const versionTxt = (await readProjectFile('VERSION.txt')).trim();
  const configJs = await readProjectFile('js/config.js');
  assert.equal(configJs.match(/SITE_CONFIG\s*=\s*\{[\s\S]*?version\s*:\s*['"]([^'"]+)['"]/)[1], pkg.version);
  assert.match(versionTxt, /^\d{12}$/);
  assert.equal(sw.match(/const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/)[1], versionTxt);

  // 7) docker-entrypoint.sh PROXY_URL parsing with credentials, IPv6, and zero secret leakage
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-ep-'));
  try {
    fs.writeFileSync(path.join(binDir, 'proxychains4'), '#!/bin/sh\ncat "$3"\n', { mode: 0o755 });
    const okIpv6 = spawnSync('sh', [path.join(rootDir, 'docker-entrypoint.sh')], {
      env: { PATH: `${binDir}:${process.env.PATH}`, PROXY_URL: 'socks5://u1:p@ss:word@[2001:db8::1]:1080' },
      encoding: 'utf8'
    });
    assert.equal(okIpv6.status, 0);
    assert.ok(okIpv6.stdout.includes('socks5 2001:db8::1 1080 u1 p@ss:word'));

    const badInject = spawnSync('sh', [path.join(rootDir, 'docker-entrypoint.sh')], {
      env: { PATH: `${binDir}:${process.env.PATH}`, PROXY_URL: 'socks5://u1:SECRET123@127.0.0.1:1080\nsocks5 1.2.3.4 9999' },
      encoding: 'utf8'
    });
    assert.notEqual(badInject.status, 0);
    assert.ok(!badInject.stderr.includes('SECRET123') && !badInject.stdout.includes('SECRET123'));
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
