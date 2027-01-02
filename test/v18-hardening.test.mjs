import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { loginCookie, rawHttpRequest, readProjectFile, rootDir, waitForServer } from './helpers/server.mjs';

function generateTestCerts(dir) {
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  const leafKey = path.join(dir, 'leaf.key');
  const leafCsr = path.join(dir, 'leaf.csr');
  const leafCert = path.join(dir, 'leaf.crt');
  const extFile = path.join(dir, 'leaf.ext');

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', caKey, '-out', caCert, '-days', '2',
    '-subj', '/CN=LibreTV Test CA'
  ], { stdio: 'ignore' });

  execFileSync('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', leafKey, '-out', leafCsr,
    '-subj', '/CN=proxy-e2e.example'
  ], { stdio: 'ignore' });

  const extContent = [
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:proxy-e2e.example,IP:93.184.216.34'
  ].join('\n');
  return writeFile(extFile, extContent).then(() => {
    execFileSync('openssl', [
      'x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey,
      '-CAcreateserial', '-out', leafCert, '-days', '2', '-extfile', extFile
    ], { stdio: 'ignore' });
    return { caCert, leafKey, leafCert };
  });
}

// ---------------------------------------------------------------------------
// 1. SSRF module: trailing-dot, 192.0.0.0/24 vs 192.0.1.x, Cloudflare 172.64-67.*,
//    224/8 allowProxychainsDns, 225..239 multicast, IPv6 ranges & zone stripping
// ---------------------------------------------------------------------------
test('v1.8.0 server-api/ssrf.mjs enforces precise IPv4/IPv6 ranges and trailing-dot blocking', async () => {
  const ssrf = await import('../server-api/ssrf.mjs');

  // Fixed 192.0.0.0/16 over-blocking: block 192.0.0.0/24 & 192.0.2.0/24, allow 192.0.1.x
  assert.equal(ssrf.isPrivateAddress('192.0.0.1'), true);
  assert.equal(ssrf.isPrivateAddress('192.0.2.1'), true);
  assert.equal(ssrf.isPrivateAddress('192.0.1.1'), false);

  // Cloudflare 172.64-67.* allowed while RFC1918 172.16-31.* blocked
  assert.equal(ssrf.isPrivateAddress('172.16.0.1'), true);
  assert.equal(ssrf.isPrivateAddress('172.31.255.254'), true);
  assert.equal(ssrf.isPrivateAddress('172.64.0.1'), false);
  assert.equal(ssrf.isPrivateAddress('172.67.123.45'), false);

  // TEST-NETs, CGNAT, benchmarking, reserved
  for (const ip of ['0.0.0.1', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '240.0.0.1', '255.255.255.255']) {
    assert.equal(ssrf.isPrivateAddress(ip), true, `must block ${ip}`);
  }

  // Multicast 224.0.0.0/4: exempt ONLY 224/8 when allowProxychainsDns=true; 225..239 always blocked
  assert.equal(ssrf.isPrivateAddress('224.0.0.1'), true);
  assert.equal(ssrf.isPrivateAddress('224.0.0.1', { allowProxychainsDns: true }), false);
  assert.equal(ssrf.isPrivateAddress('225.0.0.1', { allowProxychainsDns: true }), true);
  assert.equal(ssrf.isPrivateAddress('239.255.255.250', { allowProxychainsDns: true }), true);

  // IPv6 private/reserved & %zone stripping & fail-closed malformed IPv6
  for (const ip of [
    '::', '::1', '::7f00:1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0:127.0.0.1',
    '64:ff9b::1.2.3.4', '64:ff9b:1::1', '100::1', '2001:db8::1',
    '2002:7f00:0001::1', '2002:c0a8:0101::1', 'fc00::1', 'fd12::1',
    'fe80::1%eth0', 'fec0::1', 'ff02::1', 'invalid::ipv6::addr'
  ]) {
    assert.equal(ssrf.isPrivateAddress(ip), true, `must block IPv6 ${ip}`);
  }
  assert.equal(ssrf.isPrivateAddress('2606:4700:4700::1111'), false);
  assert.equal(ssrf.isPrivateAddress('2002:5db8:d822::1'), false);

  // Trailing dots stripped before hostname/IP checks
  for (const blockedUrl of [
    'http://localhost./x',
    'https://sub.localhost.../x',
    'http://127.0.0.1./x',
    'http://169.254.169.254./latest/meta-data/',
    'http://192.0.2.1./x',
    'ftp://example.com/file'
  ]) {
    assert.equal(ssrf.isValidPublicUrl(blockedUrl), false, `must block ${blockedUrl}`);
  }
  assert.equal(ssrf.isValidPublicUrl('https://172.67.1.2/video.m3u8'), true);
  assert.equal(ssrf.isValidPublicUrl('https://192.0.1.5/video.m3u8'), true);
});

// ---------------------------------------------------------------------------
// 2. auth.mjs: 64-hex PASSWORD login + SESSION_SECRET rotation
// ---------------------------------------------------------------------------
test('v1.8.0 server-api/auth.mjs supports 64-hex PASSWORD and SESSION_SECRET rotation', async () => {
  const auth = await import('../server-api/auth.mjs');
  const hexPass = 'a'.repeat(64);
  const canonical = await auth.resolvePasswordHash({ password: hexPass });
  assert.equal(canonical, hexPass);

  // Both direct 64-hex password, sha256(64-hex) when PASSWORD_HASH is sha256, and { hash } work
  assert.equal(await auth.verifyPasswordInput({ password: hexPass }, canonical), true);
  assert.equal(await auth.verifyPasswordInput({ hash: hexPass }, canonical), true);
  const hashedHex = await auth.sha256Hex(hexPass);
  assert.equal(await auth.verifyPasswordInput({ password: hexPass }, hashedHex), true);
  assert.equal(await auth.verifyPasswordInput({ password: 'wrong' }, canonical), false);

  // SESSION_SECRET rotation invalidates old sessions while preserving backwards-compatible default
  const now = Date.now();
  const tokenNoSecret = await auth.createSessionToken(canonical, now, auth.SESSION_TTL_MS);
  const tokenSecA = await auth.createSessionToken(canonical, now, auth.SESSION_TTL_MS, 'rot-secret-A');
  const tokenSecB = await auth.createSessionToken(canonical, now, auth.SESSION_TTL_MS, 'rot-secret-B');

  assert.equal(await auth.verifySessionToken(tokenNoSecret, canonical, now + 1000), true);
  assert.equal(await auth.verifySessionToken(tokenNoSecret, canonical, now + 1000, 'rot-secret-A'), false);
  assert.equal(await auth.verifySessionToken(tokenSecA, canonical, now + 1000, 'rot-secret-A'), true);
  assert.equal(await auth.verifySessionToken(tokenSecA, canonical, now + 1000, 'rot-secret-B'), false);
  assert.equal(await auth.verifySessionToken(tokenSecB, canonical, now + 1000, 'rot-secret-B'), true);
});

// ---------------------------------------------------------------------------
// 3. server.mjs E2E: HTTPS_PROXY CONNECT tunnel, IP-SAN verification, zero socket leaks,
//    HEAD, Range/206 Content-Length, ?probe=1 2 MiB stream cap, Cache-Control: private/no-store,
//    exact MIME (text/html; x=svg), no leaked upstream error.message
// ---------------------------------------------------------------------------
test('v1.8.0 server.mjs HTTPS_PROXY CONNECT E2E verifies TLS/IP-SAN, headers, HEAD/Range/probe, and leaks 0 tunnels', async t => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-v18-tls-'));
  t.after(() => rm(certDir, { recursive: true, force: true }));
  const { caCert, leafKey, leafCert } = await generateTestCerts(certDir);

  let lastUpstreamMethod = '';
  let lastUpstreamAcceptEncoding = '';
  const tlsServer = https.createServer({
    key: await readFile(leafKey),
    cert: await readFile(leafCert)
  }, (req, res) => {
    lastUpstreamMethod = req.method;
    lastUpstreamAcceptEncoding = req.headers['accept-encoding'] || '';
    if (req.url === '/hello' || req.url === '/ip-ok') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=60, s-maxage=300',
        Pragma: 'public',
        Expires: 'Wed, 21 Oct 2035 07:28:00 GMT'
      });
      res.end(req.method === 'HEAD' ? undefined : 'tunnel-ok');
      return;
    }
    if (req.url === '/api/data') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300'
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/tricky-svg') {
      res.writeHead(200, { 'Content-Type': 'text/html; x=svg' });
      res.end('<script>alert(1)</script>');
      return;
    }
    if (req.url === '/real-svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      return;
    }
    if (req.url === '/range-video.mp4') {
      const payload = Buffer.from('0123456789');
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-9/100',
        'Content-Length': String(payload.length),
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(payload);
      return;
    }
    if (req.url === '/probe-oversize') {
      // Chunked > 2 MiB stream to verify streaming probe byte cap
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      for (let i = 0; i < 40; i++) res.write(chunk); // 2.5 MiB
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => tlsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => tlsServer.close());
  const tlsPort = tlsServer.address().port;

  let activeTunnels = 0;
  let totalTunnels = 0;
  const connectTargets = [];
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  connectProxy.on('connect', (req, clientSocket, head) => {
    totalTunnels++;
    activeTunnels++;
    connectTargets.push(req.url);
    let decremented = false;
    const dec = () => {
      if (!decremented) {
        decremented = true;
        activeTunnels--;
      }
    };
    const upstreamSocket = net.connect(tlsPort, '127.0.0.1', () => {
      if (clientSocket.destroyed || upstreamSocket.destroyed) {
        destroyBoth();
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    let clientClosed = false;
    let upstreamClosed = false;
    const checkDone = () => {
      if (clientClosed && upstreamClosed) dec();
    };
    const destroyBoth = () => {
      clientClosed = true;
      upstreamClosed = true;
      dec();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    clientSocket.on('close', () => {
      clientClosed = true;
      if (!upstreamSocket.destroyed) {
        upstreamSocket.end();
        upstreamSocket.resume();
      }
      checkDone();
    });
    upstreamSocket.on('close', () => {
      upstreamClosed = true;
      if (!clientSocket.destroyed) {
        clientSocket.end();
        clientSocket.resume();
      }
      checkDone();
    });
    clientSocket.on('error', destroyBoth);
    upstreamSocket.on('error', destroyBoth);
  });
  await new Promise(resolve => connectProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => connectProxy.close());
  const proxyPort = connectProxy.address().port;

  const pass = 'v18-connect-test-pass';
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: pass,
      MAX_RETRIES: '0',
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      NODE_EXTRA_CA_CERTS: caCert
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const { port, getLogs } = await waitForServer(child);
  const cookie = await loginCookie(port, pass);
  const diag = (label, res) => {
    const { stderr } = getLogs();
    return `${label} failed: status=${res.status} body=${JSON.stringify(res.body)} stderr=${JSON.stringify(stderr.trim())}`;
  };

  // 1. Valid DNS SAN through CONNECT tunnel + Cache-Control: private (never public) + pragma/expires stripped
  const okDns = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/hello')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(okDns.status, 200, diag('okDns', okDns));
  assert.equal(okDns.body, 'tunnel-ok');
  assert.equal(okDns.headers['cache-control'], 'private, max-age=60');
  assert.equal(okDns.headers.pragma, undefined);
  assert.equal(okDns.headers.expires, undefined);
  assert.ok(connectTargets.includes('proxy-e2e.example:443'));

  // 2. Valid IP SAN through CONNECT tunnel
  const okIp = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://93.184.216.34/ip-ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(okIp.status, 200, diag('okIp', okIp));
  assert.equal(okIp.body, 'tunnel-ok');
  assert.ok(connectTargets.includes('93.184.216.34:443'));

  // 3. Mismatched IP SAN rejected by TLS verification (502, no raw TLS error.message leak)
  const badIp = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://93.184.216.35/ip-ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(badIp.status, 502, diag('badIp', badIp));
  assert.equal(badIp.headers['cache-control'], 'no-store');
  assert.doesNotMatch(badIp.body, /ERR_TLS_CERT_ALTNAME_INVALID|93\.184\.216\.35|altnames/i);
  assert.match(getLogs().stderr, /altnames|does not match certificate/i, `badIp must fail on TLS SAN verification, not spurious socket hang up: ${JSON.stringify(getLogs().stderr.trim())}`);

  // 4. HEAD sends upstream HEAD, not GET
  const headRes = await rawHttpRequest({
    port,
    method: 'HEAD',
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/hello')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(headRes.status, 200, diag('headRes', headRes));
  assert.equal(headRes.body, '');
  assert.equal(lastUpstreamMethod, 'HEAD');

  // 5. JSON/API response forced to no-store (never public)
  const jsonRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/api/data')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(jsonRes.status, 200, diag('jsonRes', jsonRes));
  assert.equal(jsonRes.headers['cache-control'], 'no-store');

  // 6. Exact MIME parsing: text/html; x=svg -> text/plain; image/svg+xml preserved
  const trickySvg = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/tricky-svg')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(trickySvg.status, 200, diag('trickySvg', trickySvg));
  assert.equal(trickySvg.headers['content-type'], 'text/plain; charset=utf-8');
  const realSvg = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/real-svg')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(realSvg.status, 200, diag('realSvg', realSvg));
  assert.equal(realSvg.headers['content-type'], 'image/svg+xml');

  // 7. Range request skips Accept-Encoding and preserves Content-Length on uncompressed 206
  const rangeRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/range-video.mp4')}`,
    headers: { Cookie: cookie, Range: 'bytes=0-9' }
  });
  assert.equal(rangeRes.status, 206, diag('rangeRes', rangeRes));
  assert.equal(lastUpstreamAcceptEncoding, '');
  assert.equal(rangeRes.headers['content-length'], '10');
  assert.equal(rangeRes.body, '0123456789');

  // 8. ?probe=1 streaming > 2 MiB is cut off before exceeding 2 MiB
  const probeAborted = await new Promise(resolve => {
    let bytes = 0;
    let status = 0;
    let errored = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `/proxy/${encodeURIComponent('https://proxy-e2e.example/probe-oversize')}?probe=1`,
      headers: { Cookie: cookie, Range: 'bytes=0-2048' }
    }, res => {
      status = res.statusCode;
      res.on('data', chunk => { bytes += chunk.length; });
      res.on('aborted', () => resolve({ status, bytes, aborted: true }));
      res.on('end', () => resolve({ status, bytes, aborted: false }));
      res.on('error', () => { errored = true; resolve({ status, bytes, aborted: true }); });
    });
    req.on('error', () => resolve({ status, bytes, aborted: true, errored: true }));
    req.end();
  });
  assert.equal(probeAborted.status, 200, `oversize probe must return clean 200 (stderr=${JSON.stringify(getLogs().stderr.trim())})`);
  assert.equal(probeAborted.aborted, false, 'oversize probe must terminate cleanly without aborting');
  assert.equal(probeAborted.bytes, 2 * 1024 * 1024, `probe must truncate at exact 2 MiB, got ${probeAborted.bytes}`);

  // 9. Zero leaked tunnel sockets after all requests finish
  for (let i = 0; i < 25 && activeTunnels > 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(totalTunnels >= 7, 'expected multiple CONNECT tunnels');
  assert.equal(activeTunnels, 0, `leaked ${activeTunnels} open CONNECT tunnels`);
});

// ---------------------------------------------------------------------------
// 4. server.mjs hardening: trailing-dot SSRF, login TOCTOU concurrency 429,
//    ETag/304, trailing-slash 404, TRACE/CONNECT 405, security headers,
//    COOKIE_SECURE, STEALTH_MODE=1, .env escape order, docker-entrypoint.sh
// ---------------------------------------------------------------------------
test('v1.8.0 server.mjs enforces concurrency 429, trailing-dot SSRF, ETag/304, 405, headers, and STEALTH_MODE=1', async t => {
  const pass = 'b'.repeat(64); // Also tests 64-hex PASSWORD login end-to-end!
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: pass,
      SESSION_SECRET: 'v18-session-secret',
      COOKIE_SECURE: 'true',
      STEALTH_MODE: '1',
      API_KEY: 'v18-test-api-key-0123456789'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const { port } = await waitForServer(child);

  // Security headers on HTML (Referrer-Policy, Permissions-Policy, CSP, no X-XSS-Protection, HSTS on HTTPS)
  const home = await rawHttpRequest({
    port,
    path: '/',
    headers: { 'X-Forwarded-Proto': 'https' }
  });
  assert.equal(home.status, 200);
  assert.equal(home.headers['referrer-policy'], 'no-referrer');
  assert.equal(home.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
  assert.match(home.headers['content-security-policy'] || '', /default-src 'self'/);
  assert.equal(home.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal(home.headers['x-xss-protection'], undefined);
  assert.equal(home.headers['cache-control'], 'no-store');
  assert.equal(home.headers.etag, undefined);
  assert.equal(home.headers['last-modified'], undefined);

  // ETag / 304 on static files (pre-rendered entry HTML stays no-store aligned with CF)
  const cfg = await rawHttpRequest({ port, path: '/js/config.js' });
  assert.equal(cfg.status, 200);
  assert.match(cfg.headers.etag || '', /^W\/"/);
  const cfg304 = await rawHttpRequest({ port, path: '/js/config.js', headers: { 'If-None-Match': cfg.headers.etag } });
  assert.equal(cfg304.status, 304);
  const cfgIms304 = await rawHttpRequest({ port, path: '/js/config.js', headers: { 'If-Modified-Since': cfg.headers['last-modified'] } });
  assert.equal(cfgIms304.status, 304);

  // Trailing-slash file path rejected
  const trailingSlash = await rawHttpRequest({ port, path: '/js/config.js/' });
  assert.equal(trailingSlash.status, 404);

  // STEALTH_MODE=1 hides unauth diagnostics/download/VERSION/about with neutral 404; keeps /robots.txt 200
  assert.equal((await rawHttpRequest({ port, path: '/robots.txt' })).status, 200);
  for (const stealthPath of ['/diagnostics.html', '/VERSION.txt', '/about.html', '/download/LibreTV.apk']) {
    const r = await rawHttpRequest({ port, path: stealthPath });
    assert.equal(r.status, 404, `STEALTH_MODE=1 unauth ${stealthPath} must be 404`);
    assert.equal(r.body, 'Not Found');
    assert.equal(r.headers['cache-control'], 'no-store');
  }

  // TRACE and CONNECT return 405 (never 500)
  const traceRes = await rawHttpRequest({ port, method: 'TRACE', path: '/api/v1' });
  assert.equal(traceRes.status, 405);
  const connectStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    });
    let raw = '';
    sock.on('data', d => { raw += d.toString(); });
    sock.on('end', () => resolve(raw));
    sock.on('error', reject);
  });
  assert.match(connectStatus, /^HTTP\/1\.1 405 /);

  // Login concurrency cap (MAX_CONCURRENT_LOGINS_PER_IP = 2): hold 2 slow POST bodies open -> 3rd gets 429
  const slowReqs = [];
  const openSlowLogin = () => new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '64' }
    });
    req.on('error', () => {});
    req.write('{"password":'); // incomplete JSON, keeps request in-flight
    slowReqs.push(req);
    setTimeout(resolve, 60);
  });
  await openSlowLogin();
  await openSlowLogin();
  const thirdConcurrent = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pass })
  });
  assert.equal(thirdConcurrent.status, 429, '3rd concurrent login from same IP must return 429');
  for (const r of slowReqs) r.destroy();
  await new Promise(resolve => setTimeout(resolve, 100));

  // 64-hex PASSWORD login succeeds and COOKIE_SECURE=true adds Secure even over plain HTTP
  const loginRes = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pass })
  });
  assert.equal(loginRes.status, 200);
  const rawSetCookie = Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'][0] : loginRes.headers['set-cookie'];
  assert.match(rawSetCookie, /;\s*Secure$/);
  const cookie = rawSetCookie.split(';')[0];

  // Authenticated STEALTH_MODE=1 can access diagnostics/VERSION/about with private, no-store
  for (const stealthPath of ['/diagnostics.html', '/VERSION.txt', '/about.html']) {
    const r = await rawHttpRequest({ port, path: stealthPath, headers: { Cookie: cookie } });
    assert.equal(r.status, 200, `STEALTH_MODE=1 auth ${stealthPath} must be 200`);
    assert.equal(r.headers['cache-control'], 'private, no-store');
  }

  // Trailing-dot SSRF rejected through live /proxy/
  for (const target of ['http://localhost./x', 'http://127.0.0.1./x', 'http://169.254.169.254./latest/meta-data/']) {
    const r = await rawHttpRequest({
      port,
      path: `/proxy/${encodeURIComponent(target)}`,
      headers: { Cookie: cookie }
    });
    assert.equal(r.status, 400, `server.mjs proxy must reject ${target}`);
  }
});

test('v1.8.0 docker-entrypoint.sh percent-decodes creds, supports /?# in password, writes 0600, and rejects control chars', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-v18-entry-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const binDir = path.join(tmpDir, 'bin');
  const scriptSrc = await readProjectFile('docker-entrypoint.sh');
  const confPath = path.join(tmpDir, 'proxychains.conf');
  const testScript = path.join(tmpDir, 'entrypoint-test.sh');
  await writeFile(testScript, scriptSrc.replace('conf="/tmp/proxychains.conf"', `conf="${confPath}"`));
  await execFileSync('mkdir', ['-p', binDir]);
  const stub = path.join(binDir, 'proxychains4');
  await writeFile(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // Valid PROXY_URL with percent-encoded user & raw /?# in password
  execFileSync('sh', [testScript], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PROXY_URL: 'socks5://u%2B1:p/a?s#w%3Dd@10.0.0.2:1080' }
  });
  const confText = await readFile(confPath, 'utf8');
  assert.match(confText, /socks5 10\.0\.0\.2 1080 u\+1 p\/a\?s#w=d/);

  // Encoded newline/space/NUL rejected without echoing secrets
  for (const bad of ['http://u:p%0ainject@10.0.0.2:8080', 'http://u:p%20space@10.0.0.2:8080', 'http://u:p%00nul@10.0.0.2:8080']) {
    let failed = false;
    try {
      execFileSync('sh', [testScript], {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PROXY_URL: bad },
        stdio: 'pipe'
      });
    } catch (err) {
      failed = true;
      assert.doesNotMatch(String(err.stderr || ''), /inject|space|nul/);
    }
    assert.equal(failed, true, `must reject ${bad}`);
  }
});

// ---------------------------------------------------------------------------
// 5. Cloudflare Pages: _middleware headers, auth concurrent brute-force 429 & HEAD & KV,
//    proxy KV cache (SHA-256 keys, finalUrl, stripped CE/CL), streaming binary,
//    2 MiB probe cap, #EXT-X-MEDIA preservation, Cache-Control: private, MIME check
// ---------------------------------------------------------------------------
test('v1.8.0 Cloudflare Functions enforce security headers, concurrent 429, KV cache, streaming binary, and EXT-X-MEDIA', async () => {
  const { onRequest: mwOnRequest } = await import('../functions/_middleware.js');
  const { onRequest: authOnRequest } = await import('../functions/api/auth/[[action]].js');
  const { onRequest: proxyOnRequest } = await import('../functions/proxy/[[path]].js');

  // _middleware strips ETag & Content-Length and adds security headers
  const mwRes = await mwOnRequest({
    request: new Request('https://tv.example/'),
    env: { PASSWORD: 'pw', SESSION_SECRET: 'sec-1' },
    next: async () => new Response('<script>window.__ENV__.PASSWORD = "{{PASSWORD}}";</script>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"abc"', 'Content-Length': '58' }
    })
  });
  assert.equal(mwRes.headers.get('etag'), null);
  assert.equal(mwRes.headers.get('content-length'), null);
  assert.equal(mwRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(mwRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.match(mwRes.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(mwRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.doesNotMatch(await mwRes.text(), /sec-1/);

  // auth: HEAD /api/auth/status -> 200 empty body
  const headStatus = await authOnRequest({
    request: new Request('https://tv.example/api/auth/status', { method: 'HEAD' }),
    env: { PASSWORD: 'pw' },
    params: { action: ['status'] }
  });
  assert.equal(headStatus.status, 200);
  assert.equal(await headStatus.text(), '');

  // auth: 15 concurrent bad logins from same CF-Connecting-IP must NOT overwrite counter -> 16th returns 429!
  const attackerIp = '203.0.113.77';
  const kvStore = new Map();
  const mockAuthKv = {
    get: async k => kvStore.get(k) ?? null,
    put: async (k, v) => { kvStore.set(k, v); },
    delete: async k => { kvStore.delete(k); }
  };
  const pendingWrites = [];
  const waitUntil = p => pendingWrites.push(p);
  const burst = await Promise.all(Array.from({ length: 15 }, () => authOnRequest({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': attackerIp },
      body: JSON.stringify({ password: 'wrong' })
    }),
    env: { PASSWORD: 'pw', AUTH_RATE_LIMIT_KV: mockAuthKv },
    params: { action: ['login'] },
    waitUntil
  })));
  await Promise.all(pendingWrites);
  assert.ok(burst.every(r => r.status === 401));
  const locked = await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': attackerIp },
      body: JSON.stringify({ password: 'pw' })
    }),
    env: { PASSWORD: 'pw', AUTH_RATE_LIMIT_KV: mockAuthKv },
    params: { action: ['login'] },
    waitUntil
  });
  assert.equal(locked.status, 429, '15 concurrent bad logins must trigger 429 lockout');
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);

  // Login from clean IP with SESSION_SECRET
  const loginRes = await authOnRequest({
    request: new Request('https://tv.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
      body: JSON.stringify({ password: 'pw' })
    }),
    env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1' },
    params: { action: ['login'] }
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  // Session rejected when SESSION_SECRET rotated
  const rotatedRes = await proxyOnRequest({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`, { headers: { Cookie: cookie } }),
    env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-2' },
    waitUntil() {}
  });
  assert.equal(rotatedRes.status, 401);

  // Proxy tests with mocked fetch & KV
  const origFetch = globalThis.fetch;
  try {
    // Trailing-dot SSRF blocked; Cloudflare 172.67.* allowed
    const dotRes = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('http://localhost./secret')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1' },
      waitUntil() {}
    });
    assert.equal(dotRes.status, 403);

    const proxyKvMap = new Map();
    const kvPuts = [];
    const proxyKv = {
      get: async k => proxyKvMap.get(k) ?? null,
      put: async (k, v, opts) => { proxyKvMap.set(k, v); kvPuts.push({ k, v, opts }); }
    };
    const kvWait = [];
    let upstreamCalls = 0;

    // 1st call: redirects to finalUrl under /sub/dir/playlist.m3u8 with Content-Encoding: gzip & public Cache-Control
    globalThis.fetch = async url => {
      upstreamCalls++;
      if (url === 'https://172.67.1.2/start.m3u8') {
        return new Response(null, { status: 302, headers: { Location: 'https://cdn.example/sub/dir/master.m3u8' } });
      }
      if (url === 'https://cdn.example/sub/dir/master.m3u8') {
        return new Response([
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ZH",URI="audio/zh.m3u8"',
          '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="aud"',
          'video/v.m3u8'
        ].join('\n'), {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Content-Encoding': 'gzip',
            'Content-Length': '999',
            'Cache-Control': 'public, max-age=120'
          }
        });
      }
      if (url === 'https://cdn.example/huge.ts') {
        const stream = new ReadableStream({
          start(controller) {
            const chunk = new Uint8Array(512 * 1024); // 512 KiB
            for (let i = 0; i < 6; i++) controller.enqueue(chunk); // 3 MiB total
            controller.close();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'video/mp2t', 'Cache-Control': 'public, max-age=3600' }
        });
      }
      if (url === 'https://cdn.example/tricky') {
        return new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html; x=svg' } });
      }
      if (url === 'https://cdn.example/boom') {
        throw new Error('SECRET_INTERNAL_UPSTREAM_HOST:10.1.2.3');
      }
      return new Response('ok');
    };

    // CACHE_TTL=10 (<60) falls back to 86400 while M3U8 is capped at <= 60s (>= MIN_CACHE_TTL 60); #EXT-X-MEDIA preserved & rewritten against finalUrl; data: URI untouched
    const m3u8First = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://172.67.1.2/start.m3u8')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1', LIBRETV_PROXY_KV: proxyKv, CACHE_TTL: '10' },
      waitUntil: p => kvWait.push(p)
    });
    await Promise.all(kvWait);
    assert.equal(m3u8First.status, 200);
    assert.match(m3u8First.headers.get('cache-control') || '', /^private,/);
    const body1 = await m3u8First.text();
    assert.ok(body1.includes('/proxy/https%3A%2F%2Fcdn.example%2Fsub%2Fdir%2Faudio%2Fzh.m3u8'));
    assert.ok(body1.includes('/proxy/https%3A%2F%2Fcdn.example%2Fsub%2Fdir%2Fvideo%2Fv.m3u8'));
    assert.ok(body1.includes('URI="data:text/plain;base64,AAAA"'));

    // Inspect KV entry: SHA-256 key, stripped content-encoding & content-length, finalUrl persisted, M3U8 TTL == 60 (>= 60 min & <= 60 M3U8 cap)
    assert.equal(kvPuts.length, 1);
    assert.match(kvPuts[0].k, /^proxy_raw:[a-f0-9]{64}$/);
    assert.equal(kvPuts[0].opts.expirationTtl, 60);
    const stored = JSON.parse(kvPuts[0].v);
    assert.equal(stored.finalUrl, 'https://cdn.example/sub/dir/master.m3u8');
    const storedHeaders = JSON.parse(stored.headers);
    assert.equal(storedHeaders['content-encoding'], undefined);
    assert.equal(storedHeaders['content-length'], undefined);

    // 2nd call hits KV without calling upstream and still resolves relative URLs against finalUrl
    const prevCalls = upstreamCalls;
    const m3u8Cached = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://172.67.1.2/start.m3u8')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1', LIBRETV_PROXY_KV: proxyKv },
      waitUntil() {}
    });
    assert.equal(upstreamCalls, prevCalls);
    assert.equal(await m3u8Cached.text(), body1);

    // Streaming binary ?probe=1 enforces 2 MiB hard byte cap on 3 MiB stream
    const probeRes = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/huge.ts')}?probe=1`, {
        headers: { Cookie: cookie, Range: 'bytes=0-2048' }
      }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1' },
      waitUntil() {}
    });
    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.headers.get('cache-control'), 'no-store');
    const probeBytes = new Uint8Array(await probeRes.arrayBuffer());
    assert.equal(probeBytes.byteLength, 2 * 1024 * 1024);

    // Exact MIME check: text/html; x=svg -> text/plain
    const tricky = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/tricky')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1' },
      waitUntil() {}
    });
    assert.equal(tricky.headers.get('content-type'), 'text/plain; charset=utf-8');

    // 502 never leaks raw upstream error.message
    const boom = await proxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/boom')}`, { headers: { Cookie: cookie } }),
      env: { PASSWORD: 'pw', SESSION_SECRET: 'cf-sec-1' },
      waitUntil() {}
    });
    assert.equal(boom.status, 502);
    assert.doesNotMatch(await boom.text(), /SECRET_INTERNAL_UPSTREAM_HOST/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 6. server-api: switch_line_path + max_height + '其他' + nextExclude<=400 +
//    stream.mjs malformed URI + catalog no empty cache + standalone TRACE 405
// ---------------------------------------------------------------------------
test('v1.8.0 server-api handles switch_line_path fallback, max_height, 其他 kind, stream malformed URI, and standalone 405', async t => {
  const { handleApi } = await import('../server-api/api.mjs');
  const { clearCache } = await import('../server-api/catalog.mjs');
  const { absolutize, loadPlaylist } = await import('../server-api/stream.mjs');
  const { createServer } = await import('../server-api/standalone.mjs');

  // stream.mjs malformed URI handling
  const malformedM3u8 = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://[::invalid"\n#EXT-X-MAP:URI="data:video/mp4;base64,AA=="\nhttp://[::bad\nok.ts\n';
  const abs = absolutize(malformedM3u8, 'https://cdn.example/dir/index.m3u8');
  assert.ok(abs.includes('URI="http://[::invalid"'));
  assert.ok(abs.includes('URI="data:video/mp4;base64,AA=="'));
  assert.ok(abs.includes('http://[::bad'));
  assert.ok(abs.includes('https://cdn.example/dir/ok.ts'));

  // loadPlaylist skips malformed variant URI and picks valid variant
  const loaded = await loadPlaylist('https://cdn.example/master.m3u8', 720, async url => {
    if (url.endsWith('master.m3u8')) {
      return {
        url,
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9999999,RESOLUTION=1920x1080\nhttp://[::broken\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n720p/p.m3u8\n'
      };
    }
    return { url, body: '#EXTM3U\n#EXTINF:10,\ns1.ts\n' };
  });
  assert.equal(loaded.height, 720);
  assert.ok(loaded.content.includes('https://cdn.example/720p/s1.ts'));

  // api.mjs: max_height checks remaining lines when own is 1080p, failing own not double-fetched,
  // '其他' kind wildcard, switch_line_path fallback_title on 404, nextExclude <= 400
  clearCache();
  const KEY = 'v18-api-test-key-0123456789';
  const ownItem = {
    vod_id: '101', vod_name: '测试剧', vod_year: '2024', type_name: '其他',
    vod_play_from: 'm3u8', vod_play_url: 'https://own.example/1080.m3u8'
  };
  const altItem = {
    vod_id: '202', vod_name: '测试剧', vod_year: '2024', type_name: '国产剧',
    vod_play_from: 'm3u8', vod_play_url: '第1集$https://alt.example/720.m3u8'
  };
  let ownPlaylistFetches = 0;
  let ownItemMissing = false;
  let ownPlaylistFail = false;

  const mockFetch = async url => {
    if (url.includes('ids=101')) {
      if (ownItemMissing) return { url, body: JSON.stringify({ list: [] }) };
      return { url, body: JSON.stringify({ list: [ownItem] }) };
    }
    if (url.includes('ids=202')) {
      return { url, body: JSON.stringify({ list: [altItem] }) };
    }
    if (url.includes('wd=')) {
      if (url.includes('ffzy')) return { url, body: JSON.stringify({ list: [altItem] }) };
      return { url, body: JSON.stringify({ list: [] }) };
    }
    if (url === 'https://own.example/1080.m3u8') {
      ownPlaylistFetches++;
      if (ownPlaylistFail) throw new Error('blocked');
      return { url, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\n1080/p.m3u8\n' };
    }
    if (url === 'https://own.example/1080/p.m3u8') return { url, body: '#EXTM3U\n#EXTINF:10,\ns1.ts\n' };
    if (url === 'https://alt.example/720.m3u8') {
      return { url, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\n720/p.m3u8\n' };
    }
    if (url === 'https://alt.example/720/p.m3u8') return { url, body: '#EXTM3U\n#EXTINF:10,\ns1.ts\n' };
    throw new Error('unexpected ' + url);
  };

  const apiCall = pathAndQuery => handleApi(new Request(`https://tv.example${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${KEY}` }
  }), { apiKey: KEY, fetchText: mockFetch });

  // max_height=720: own (ysgc:101, kind '其他', 1080p) is too high -> finds alt (ffzy:202, kind '剧集', 720p) via wildcard '其他'
  const r1 = await apiCall('/api/v1/play?id=ysgc:101&index=1&max_height=720');
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.id, 'ffzy:202');
  assert.equal(d1.stream.height, 720);
  assert.match(d1.switch_line_path, /id=ffzy%3A202/);
  assert.match(d1.switch_line_path, /fallback_title=/);

  // Failing own is NOT double-fetched
  clearCache();
  ownPlaylistFetches = 0;
  ownPlaylistFail = true;
  const r2 = await apiCall('/api/v1/play?id=ysgc:101&index=1&exclude=ffzy:202');
  assert.equal(r2.status, 200);
  assert.equal(ownPlaylistFetches, 1, 'failing own must be fetched once, not pushed back into lines');
  ownPlaylistFail = false;

  // switch_line_path fallback_title recovers when original id returns 404
  clearCache();
  ownItemMissing = true;
  const r3 = await apiCall('/api/v1/play?id=ysgc:101&index=1&fallback_title=%E6%B5%8B%E8%AF%95%E5%89%A7&fallback_year=2024&exclude=ysgc:101');
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).id, 'ffzy:202');

  // nextExclude capped <= 400 chars keeping most recent IDs (36 * 11 - 1 = 395 chars; + ',ffzy:202' would be 404 -> drops oldest)
  clearCache();
  ownItemMissing = false;
  const longExclude = Array.from({ length: 36 }, (_, i) => `ysgc:${10000 + i}`).join(',');
  assert.ok(longExclude.length <= 400 && longExclude.length + 9 > 400);
  const r4 = await apiCall(`/api/v1/play?id=ffzy:202&index=1&exclude=${encodeURIComponent(longExclude)}`);
  assert.equal(r4.status, 200);
  const d4 = await r4.json();
  const nextExclude = new URL(`https://tv.example${d4.switch_line_path}`).searchParams.get('exclude') || '';
  assert.ok(nextExclude.length <= 400, `nextExclude length ${nextExclude.length} > 400`);
  assert.ok(nextExclude.endsWith('ffzy:202'));
  assert.ok(!nextExclude.includes('ysgc:10000'), 'oldest ID must be dropped when exceeding 400 chars');

  // unknown_parameter hides suspicious/long names & key_in_url catches key inside param name
  const rUnknown = await apiCall('/api/v1/search?q=a&this_is_a_very_long_suspicious_param_name_12345=1');
  assert.equal(rUnknown.status, 400);
  assert.doesNotMatch((await rUnknown.json()).error.message, /this_is_a_very_long/);
  const rKeyInName = await apiCall(`/api/v1/search?q=a&${KEY}=1`);
  assert.equal(rKeyInName.status, 401);
  assert.equal((await rKeyInName.json()).error.code, 'key_in_url');

  // standalone.mjs returns 405 on TRACE & CONNECT (not 500), 200 on HEAD /js/hls-ad-filter.js
  const srv = createServer({ apiKey: KEY, fetcher: mockFetch });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const stPort = srv.address().port;

  const stTrace = await rawHttpRequest({ port: stPort, method: 'TRACE', path: '/api/v1' });
  assert.equal(stTrace.status, 405);
  assert.equal(stTrace.headers.allow, 'GET');
  assert.equal(JSON.parse(stTrace.body).error.code, 'method_not_allowed');

  const stHeadAd = await rawHttpRequest({ port: stPort, method: 'HEAD', path: '/js/hls-ad-filter.js' });
  assert.equal(stHeadAd.status, 200);
  assert.equal(stHeadAd.headers['cache-control'], 'no-cache');
  assert.equal(stHeadAd.headers['x-content-type-options'], 'nosniff');
});

// ---------------------------------------------------------------------------
// 7. Frontend: Douban tag XSS, config-manager tag sanitization, logoutPassword +
//    global 401 + clearLocalStorage, index.html defer & window.__ENV__ & diagnostics #passwordModal
// ---------------------------------------------------------------------------
test('v1.8.0 frontend blocks Douban tag XSS, enforces logout/401, and keeps script defer + DOM contracts', async () => {
  const indexHtml = await readProjectFile('index.html');
  const diagHtml = await readProjectFile('diagnostics.html');

  // index.html: window.__ENV__ in <head>, all external scripts deferred, logout button present, no proxy-auth.js
  const headHtml = indexHtml.slice(indexHtml.indexOf('<head>'), indexHtml.indexOf('</head>'));
  assert.match(headHtml, /window\.__ENV__\.PASSWORD\s*=\s*"\{\{PASSWORD\}\}";/);
  const bodyScripts = [...indexHtml.matchAll(/<script\s+src="([^"]+)"([^>]*)><\/script>/g)];
  assert.ok(bodyScripts.length >= 25);
  for (const [, src, attrs] of bodyScripts) {
    assert.match(attrs, /\bdefer\b/, `index.html script ${src} must carry defer`);
  }
  assert.doesNotMatch(indexHtml, /libs\/sha256\.min\.js/);
  assert.ok(indexHtml.indexOf('js/config.js') < indexHtml.indexOf('js/password.js'));
  const passwordJs = await readProjectFile('js/password.js');
  assert.match(passwordJs, /loadJsSha256Fallback/);
  assert.match(passwordJs, /resolvePasswordAppPath\('libs\/sha256\.min\.js'\)|\/libs\/sha256\.min\.js/);
  assert.match(indexHtml, /onclick="logoutPassword\(\)"/);
  assert.doesNotMatch(indexHtml, /js\/proxy-auth\.js/);
  assert.match(diagHtml, /id="passwordModal"/);
  assert.doesNotMatch(diagHtml, /js\/proxy-auth\.js|libs\/sha256\.min\.js/);

  // Douban tag XSS: stored malicious tag renders via textContent/dataset.tag (zero raw HTML interpolation)
  const createdNodes = [];
  const makeEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      id: '',
      type: '',
      dataset: {},
      style: {},
      children: [],
      _text: '',
      _html: '',
      set textContent(v) { this._text = String(v); },
      get textContent() { return this._text; },
      set innerHTML(v) { this._html = String(v); },
      get innerHTML() { return this._html; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) { this.children = this.children.filter(c => c !== child); },
      addEventListener() {},
      querySelector(sel) {
        if (sel === '#tagsGrid') return tagsGrid;
        return null;
      }
    };
    createdNodes.push(el);
    return el;
  };
  const tagsGrid = makeEl('div');
  const bodyEl = makeEl('body');
  const toasts = [];
  const evilTag = '<img src=x onerror=alert(1)>';
  const storage = new Map([['userMovieTags', JSON.stringify(['热门', evilTag])]]);
  const doubanSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast: (msg, type) => toasts.push({ msg, type }),
    escapeHtmlAttr: v => String(v),
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v))
    },
    document: {
      body: bodyEl,
      addEventListener() {},
      createElement: makeEl,
      getElementById(id) {
        if (id === 'tagManageModal') return null;
        if (['closeTagModal', 'resetTagsBtn', 'addTagForm', 'newTagInput'].includes(id)) return makeEl('div');
        return null;
      }
    },
    window: { scrollTo() {} }
  };
  vm.createContext(doubanSandbox);
  vm.runInContext(await readProjectFile('js/douban.js'), doubanSandbox);
  doubanSandbox.loadUserTags();
  doubanSandbox.showTagManageModal();

  // Modal innerHTML must NEVER contain the raw evilTag; it must live in span.textContent & button.dataset.tag
  const modalNode = bodyEl.children[0];
  assert.ok(!modalNode.innerHTML.includes('<img'), 'modal innerHTML must never interpolate custom tags');
  const evilRow = tagsGrid.children.find(row => row.children.some(c => c.textContent === evilTag.slice(0, 24)));
  assert.ok(evilRow, 'sanitized tag rendered via textContent');
  const delBtn = evilRow.children.find(c => c.tagName === 'BUTTON');
  assert.equal(delBtn.dataset.tag, evilTag.slice(0, 24));

  // addTag rejects forbidden chars and >24 chars
  doubanSandbox.addTag('<script>x</script>');
  assert.match(toasts.at(-1).msg, /特殊字符/);
  doubanSandbox.addTag('a'.repeat(25));
  assert.match(toasts.at(-1).msg, /24/);

  // config-manager sanitizes userMovieTags / userTvTags
  const cfgSandbox = { window: { DEFAULT_API_MIGRATION_VERSION: 'v1' }, console, sha256: async s => String(s.length) };
  vm.runInNewContext(await readProjectFile('js/config-manager.js'), cfgSandbox);
  const migrated = await cfgSandbox.window.validateAndMigrateConfig({
    name: 'LibreTV-Settings',
    version: '2.0.0',
    data: { userMovieTags: JSON.stringify(['  动作\x00\x07  ', '动作', 'x'.repeat(40), '   ']) }
  });
  assert.deepEqual(JSON.parse(migrated.data.userMovieTags), ['动作', 'x'.repeat(24)]);

  // password.js: logoutPassword POSTs /api/auth/logout, clears state, opens modal; handleAuthExpired debounces
  const calls = [];
  let modalShown = 0;
  const pwStorage = new Map([['passwordVerified', JSON.stringify({ verified: true, timestamp: Date.now() })]]);
  const pwModalEl = {
    style: { display: 'none' },
    querySelector: () => ({ textContent: '', style: {} })
  };
  const pwSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    setTimeout: () => 1,
    clearTimeout() {},
    localStorage: {
      getItem: k => pwStorage.get(k) ?? null,
      setItem: (k, v) => pwStorage.set(k, String(v)),
      removeItem: k => pwStorage.delete(k)
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    document: {
      addEventListener() {},
      getElementById(id) {
        if (id === 'passwordModal') {
          modalShown++;
          return pwModalEl;
        }
        return null;
      },
      dispatchEvent() {}
    },
    window: {
      __ENV__: { PASSWORD_PROTECTED: true },
      sha256: s => 'js-' + s
    }
  };
  vm.createContext(pwSandbox);
  vm.runInContext(await readProjectFile('js/config.js'), pwSandbox);
  assert.equal(typeof pwSandbox.window._jsSha256, 'function', 'config.js must preserve window._jsSha256');
  assert.equal(typeof pwSandbox.window.SourceUtils.mapWithConcurrency, 'function');
  vm.runInContext(await readProjectFile('js/password.js'), pwSandbox);

  await pwSandbox.window.logoutPassword();
  assert.equal(calls.at(-1).url, '/api/auth/logout');
  assert.equal(calls.at(-1).init.method, 'POST');
  assert.equal(pwSandbox.window.isPasswordVerified(), false);
  assert.equal(pwModalEl.style.display, 'flex');

  // handleAuthExpired debounces concurrent 401 bursts to a single modal trigger
  modalShown = 0;
  pwSandbox.window.handleAuthExpired();
  pwSandbox.window.handleAuthExpired();
  pwSandbox.window.handleAuthExpired();
  assert.equal(modalShown, 1);

  // search.js triggers handleAuthExpired on 401
  let expiredTriggered = 0;
  const searchSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    PROXY_URL: '/proxy/',
    API_CONFIG: { search: { headers: {}, path: '?ac=videolist&wd=', pagePath: '?ac=videolist&wd={query}&pg={page}', maxPages: 1 } },
    API_SITES: { ysgc: { api: 'https://api.example/vod', name: 'YS' } },
    normalizeImageUrl: v => v,
    fetch: async () => new Response('unauthorized', { status: 401 }),
    window: { handleAuthExpired: () => { expiredTriggered++; } }
  };
  vm.createContext(searchSandbox);
  vm.runInContext(await readProjectFile('js/search.js'), searchSandbox);
  await searchSandbox.fetchVodApiJson('https://api.example/vod?ac=videolist&wd=test');
  assert.equal(expiredTriggered, 1);
});

// ---------------------------------------------------------------------------
// 8. Player fixes: danmaku bounded MangoTV window, hls-ad-filter #EXT-X-MAP,
//    goBack() open redirect, PlayerUrlUtils & preloadEpisode credentials,
//    cast-receiver scheme validation, player.js re-auth loading guard
// ---------------------------------------------------------------------------
test('v1.8.0 player fixes: danmaku MangoTV cap, hls-ad-filter EXT-X-MAP, goBack open redirect, URL utils, and cast schemes', async () => {
  // 1. hls-ad-filter removes #EXT-X-MAP and ad-private #EXT-X-KEY inside ad blocks while preserving main #EXT-X-MAP and #EXT-X-KEY
  const adSandbox = { window: {}, console, URL };
  vm.runInNewContext(await readProjectFile('js/hls-ad-filter.js'), adSandbox);
  const fmp4Playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/keep.key"',
    '#EXT-X-MAP:URI="main_init.mp4"',
    ...Array.from({ length: 12 }, (_, i) => `#EXTINF:6.0,\nhttps://cdn.example/show/seg${String(i).padStart(2, '0')}.m4s`),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="https://ads.example/ad_init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ads.example/ad_only.key"',
    '#EXTINF:5.0,',
    'https://ads.example/ad01.m4s',
    '#EXTINF:5.0,',
    'https://ads.example/ad02.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="main_init.mp4"',
    ...Array.from({ length: 8 }, (_, i) => `#EXTINF:6.0,\nhttps://cdn.example/show/seg${String(i + 12).padStart(2, '0')}.m4s`),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const filtered = adSandbox.window.HlsAdFilter.filterPlaylist(fmp4Playlist, 'https://cdn.example/show/index.m3u8');
  assert.equal(filtered.removedSegments, 2);
  assert.doesNotMatch(filtered.content, /ad_init\.mp4/);
  assert.doesNotMatch(filtered.content, /ad_only\.key/);
  assert.match(filtered.content, /main_init\.mp4/);
  assert.match(filtered.content, /keep\.key/);

  // 2. danmaku.js MangoTV bounded window (<= 12 reqs even with duration=0, concurrency <= 3, lazy loadAround)
  let inFlightMgtv = 0;
  let maxConcurrentMgtv = 0;
  const mgtvTimes = [];
  const dmSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    DecompressionStream: class {},
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      if (url.includes('360kan.com')) {
        return new Response(JSON.stringify({
          data: {
            longData: {
              rows: [{
                titleTxt: '芒果测试',
                cat_id: 2,
                year: '2025',
                seriesPlaylinks: ['https://www.mgtv.com/b/100/200.html']
              }]
            }
          }
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('episode/list')) return { data: { list: [] } };
        if (url.includes('rdbarrage')) {
          inFlightMgtv++;
          maxConcurrentMgtv = Math.max(maxConcurrentMgtv, inFlightMgtv);
          mgtvTimes.push(Number(new URL(url).searchParams.get('time')));
          await new Promise(resolve => setTimeout(resolve, 5));
          inFlightMgtv--;
          return { data: { items: [{ content: '弹幕', time: 1000, up: 1 }] } };
        }
        return { data: {} };
      }
    }
  };
  vm.createContext(dmSandbox);
  vm.runInContext(await readProjectFile('js/danmaku.js'), dmSandbox);
  const dmResult = await dmSandbox.window.Danmaku.load({ title: '芒果测试', year: '2025', kind: 'tv', index: 0, duration: 0, from: 0 });
  assert.ok(dmResult);
  assert.ok(mgtvTimes.length <= 12, `MangoTV initial window must fetch <= 12 mins, got ${mgtvTimes.length}`);
  assert.ok(maxConcurrentMgtv <= 3, `MangoTV max concurrency must be <= 3, got ${maxConcurrentMgtv}`);
  assert.equal(typeof dmResult.loadAround, 'function');
  const prevCount = mgtvTimes.length;
  await dmResult.loadAround(1800, 3600);
  assert.ok(mgtvTimes.length > prevCount && mgtvTimes.length <= prevCount + 6, 'lazy loadAround fetches bounded step');

  // 3. PlayerUrlUtils percent-encoded /proxy/...m3u8%3Fk%3D1 & preloadEpisode credentials
  const enhSandbox = {
    window: {},
    location: { origin: 'https://tv.example' },
    URL,
    console
  };
  vm.runInNewContext(await readProjectFile('js/player-enhancements.js'), enhSandbox);
  const { isM3u8Url, parseProxyUrl } = enhSandbox.window.PlayerUrlUtils;
  assert.equal(isM3u8Url('/proxy/https%3A%2F%2Fcdn.example%2Fv.m3u8%3Fk%3D1'), true);
  assert.equal(isM3u8Url('/proxy/https%3A%2F%2Fcdn.example%2Fv.mp4%3Fk%3D1'), false);
  assert.equal(parseProxyUrl('/proxy/https%3A%2F%2Fcdn.example%2Fv.m3u8%3Fk%3D1').targetUrl, 'https://cdn.example/v.m3u8?k=1');

  const preloadCreds = [];
  await enhSandbox.window.PlayerEnhancements.preloadEpisode('/proxy/https%3A%2F%2Fcdn.example%2Flist.m3u8%3Ft%3D1', {
    fetchImpl: async (u, opts) => {
      preloadCreds.push({ u, credentials: opts.credentials });
      if (u.includes('list.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:6,\nhttps://ext.example/seg0.ts\n', { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
  });
  assert.equal(preloadCreds[0].credentials, 'same-origin');
  assert.equal(preloadCreds[1].credentials, 'omit');

  // 4. player.js goBack() blocks cross-origin referrer with ?s= and allows same-origin /s=
  const playerSrc = await readProjectFile('js/player.js');
  const goBackEnd = playerSrc.indexOf('// 页面加载');
  const navSnippet = playerSrc.slice(0, goBackEnd);
  const loc = { origin: 'https://tv.example', href: 'https://tv.example/player.html?url=x', search: '' };
  let backCalls = 0;
  const navSandbox = {
    URL,
    URLSearchParams,
    console,
    DEFAULT_SELECTED_APIS: [],
    Artplayer: {},
    localStorage: { getItem: () => null },
    history: { length: 1, back() { backCalls++; } },
    document: { referrer: 'https://evil.example/?s=phish', addEventListener() {} },
    window: { location: loc, history: { length: 1, back() { backCalls++; } }, self: null, top: null, addEventListener() {} },
    location: loc
  };
  navSandbox.window.self = navSandbox.window;
  navSandbox.window.top = navSandbox.window;
  vm.createContext(navSandbox);
  vm.runInContext(navSnippet, navSandbox);
  navSandbox.goBack({ preventDefault() {} });
  assert.equal(loc.href, 'https://tv.example/player.html?url=x', 'cross-origin referrer with ?s= must NOT redirect to evil.example');
  assert.equal(backCalls, 1, 'cross-origin referrer falls back to history.back()');

  loc.href = 'https://tv.example/player.html?url=x';
  navSandbox.document.referrer = 'https://tv.example/s=%E4%B8%89%E4%BD%93';
  navSandbox.goBack({ preventDefault() {} });
  assert.equal(loc.href, 'https://tv.example/s=%E4%B8%89%E4%BD%93', 'same-origin search referrer allowed');

  // Verify player.js re-auth loading overlay guard from #67
  assert.match(playerSrc, /document\.addEventListener\('passwordVerified',\s*\(\)\s*=>\s*\{\s*if\s*\(pageInitialized\)\s*return;/);

  // 5. cast-receiver.js validates stream URL schemes (rejects javascript:/data:, accepts https:// & same-origin /proxy/)
  const statusEl = { textContent: '' };
  const videoEl = { setAttribute() {}, addEventListener() {}, load() {}, src: '' };
  const enhSrc = await readProjectFile('js/player-enhancements.js');
  const castSrc = await readProjectFile('js/cast-receiver.js');
  const runCastWithUrl = streamUrl => {
    statusEl.textContent = '';
    videoEl.src = '';
    const castLoc = { origin: 'https://tv.example', search: `?url=${encodeURIComponent(streamUrl)}` };
    const castSandbox = {
      URL,
      URLSearchParams,
      console,
      location: castLoc,
      document: {
        title: '',
        addEventListener() {},
        getElementById: id => (id === 'castVideo' ? videoEl : id === 'castStatus' ? statusEl : { textContent: '' })
      },
      window: {
        location: castLoc,
        addEventListener() {}
      }
    };
    vm.createContext(castSandbox);
    vm.runInContext(enhSrc, castSandbox);
    vm.runInContext(castSrc, castSandbox);
    castSandbox.window.initCastReceiver();
    return { src: videoEl.src, status: statusEl.textContent };
  };
  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', '//evil.example/a.mp4']) {
    const r = runCastWithUrl(bad);
    assert.equal(r.src, '', `cast-receiver must reject ${bad}`);
    assert.match(r.status, /不支持/);
  }
  const okProxy = runCastWithUrl('/proxy/https%3A%2F%2Fcdn.example%2Fa.mp4');
  assert.equal(okProxy.src, 'https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.mp4');
});
