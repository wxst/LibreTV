import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';

import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash, sha256Hex } from '../server-api/auth.mjs';
import { createNodeApiV1Handler } from '../server-api/node-api-adapter.mjs';
import { fetchBinary as nodeFetchBinary, fetchText as nodeFetchText } from '../server-api/node-fetch.mjs';
import {
  isSecureProxyRequest,
  isTrustedProxyAddress,
  normalizeIpAddress,
  parseTrustProxySetting
} from '../server-api/node-net-utils.mjs';
import { createServer as createStandaloneServer } from '../server-api/standalone.mjs';
import { loadPlaylist } from '../server-api/stream.mjs';
import { onRequest as cfProxy } from '../functions/proxy/[[path]].js';
import {
  loginCookie,
  rawHttpRequest,
  readProjectFile,
  rootDir,
  startNodeServer as startSharedNodeServer,
  stopNodeServer
} from './helpers/server.mjs';

const BASE = 'https://v.cdn.example/20261231/ep01/2000k/hls/index.m3u8';
const segName = i => `a1b2c3d4e5f6a7b8${String(i).padStart(6, '0')}.ts`;
const makeSegs = (count, nameFn, duration = 6) =>
  Array.from({ length: count }, (_, i) => [`#EXTINF:${duration.toFixed(6)},`, nameFn(i)]).flat();

async function loadStandaloneAdFilter() {
  const src = await readProjectFile('js/hls-ad-filter.js');
  const sandbox = { window: {}, console: { warn() {} }, URL };
  vm.runInNewContext(src, sandbox);
  return sandbox.window.HlsAdFilter;
}

// Strict RFC 8216 Media Playlist parser: resolves every segment's effective (method, uri, ivHex).
function parseRfc8216EffectiveKeys(m3u8Text) {
  let mediaSequence = 0n;
  let activeKey = { method: 'NONE', uri: '', iv: '' };
  const segments = [];
  for (const raw of String(m3u8Text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = BigInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = {};
      for (const m of line.slice('#EXT-X-KEY:'.length).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
        attrs[m[1]] = m[2].replace(/^"|"$/g, '');
      }
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        activeKey = { method: 'NONE', uri: '', iv: '' };
      } else {
        activeKey = { method, uri: attrs.URI || '', iv: (attrs.IV || '').toLowerCase() };
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    const seq = mediaSequence + BigInt(segments.length);
    let effectiveIv = '';
    if (activeKey.method === 'AES-128' || activeKey.method === 'SAMPLE-AES') {
      effectiveIv = activeKey.iv
        ? '0x' + activeKey.iv.replace(/^0x/i, '').padStart(32, '0').slice(-32)
        : '0x' + seq.toString(16).padStart(32, '0');
    }
    segments.push({
      uri: line,
      seq,
      method: activeKey.method,
      keyUri: activeKey.uri,
      ivHex: effectiveIv
    });
  }
  return { mediaSequence, segments };
}

async function makeCfCookie(password = 'v1102-cf-pw', sessionSecret = 'v1102-cf-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

async function startNodeServer(t, extraEnv = {}, options = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v1102-test-password',
    SESSION_SECRET: 'v1102-session-secret-0123456789abcdef',
    MAX_RETRIES: '0',
    ...extraEnv
  }, {
    readyPath: extraEnv.STEALTH_MODE === '1' ? '/api/auth/status' : '/VERSION.txt',
    ...options
  });
  t.after(() => stopNodeServer(srv.proc));
  return srv;
}

async function collectFiles(dir, ext) {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectFiles(full, ext)));
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. P1 #1: js/hls-ad-filter.js AES-128 implicit IV preservation & ad key isolation
// ---------------------------------------------------------------------------
test('v1.10.2 P1 #1: hls-ad-filter preserves per-segment RFC 8216 AES-128 IV across mid-roll, pre-roll & key rotations', async () => {
  const filter = await loadStandaloneAdFilter();
  const adA = i => `https://ads.example.net/spot-a/ad${i}.ts`;
  const adB = i => `https://ads.example.net/spot-b/ad${i}.ts`;

  // 1a) Mid-roll ads removed with non-zero EXT-X-MEDIA-SEQUENCE & implicit IV:
  //     unshifted segments keep single key tag; EVERY shifted segment gets exact explicit IV=0x<32-hex(origSeq)>.
  const midrollPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-KEY:METHOD=AES-128,URI="key1.key"',
    ...makeSegs(20, i => segName(i)),               // origSeq 100..119 (unshifted)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(5, adA, 3),                         // origSeq 120..124 (removed)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => segName(20 + i)),          // origSeq 125..144 -> newSeq 120..139 (shifted by +5)
    '#EXT-X-KEY:METHOD=AES-128,URI="key2.key"',
    ...makeSegs(10, i => segName(40 + i)),          // origSeq 145..154 -> newSeq 140..149 (key rotation, shifted)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, adB, 3),                         // origSeq 155..158 (removed)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(15, i => segName(50 + i)),          // origSeq 159..173 -> newSeq 150..164 (shifted by +9)
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(5, i => segName(65 + i)),           // unencrypted tail
    '#EXT-X-KEY:METHOD=AES-128,URI="key3.key",IV=0x0123456789abcdef0123456789abcdef',
    ...makeSegs(5, i => segName(70 + i)),           // explicit IV tail (must NOT bloat per segment)
    '#EXT-X-ENDLIST'
  ].join('\n');

  const origParsed = parseRfc8216EffectiveKeys(midrollPlaylist);
  const filtered = filter.filterPlaylist(midrollPlaylist, BASE);
  assert.equal(filtered.removedSegments, 9);
  const outParsed = parseRfc8216EffectiveKeys(filtered.content);

  const origKept = origParsed.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.equal(outParsed.segments.length, origKept.length);
  for (let i = 0; i < origKept.length; i++) {
    assert.equal(outParsed.segments[i].uri, origKept[i].uri, `segment ${i} uri`);
    assert.equal(outParsed.segments[i].method, origKept[i].method, `segment ${i} method`);
    assert.equal(outParsed.segments[i].keyUri, origKept[i].keyUri, `segment ${i} keyUri`);
    assert.equal(outParsed.segments[i].ivHex, origKept[i].ivHex, `segment ${i} RFC 8216 IV mismatch`);
  }

  // Verify no bloat on unshifted prefix, NONE tail, or explicit-IV tail
  const lines = filtered.content.split('\n');
  const firstDiscIdx = lines.indexOf('#EXT-X-DISCONTINUITY');
  const keyTagsBeforeFirstDisc = lines.slice(0, firstDiscIdx).filter(l => l.startsWith('#EXT-X-KEY:'));
  assert.deepEqual(keyTagsBeforeFirstDisc, ['#EXT-X-KEY:METHOD=AES-128,URI="key1.key"'], 'unshifted prefix must keep single key tag');

  // Verify exact explicit IV format (32 lowercase hex digits) on shifted segment origSeq=125 (0x7d) & origSeq=159 (0x9f)
  assert.match(filtered.content, /#EXT-X-KEY:METHOD=AES-128,URI="key1\.key",IV=0x0000000000000000000000000000007d\n#EXTINF:6\.000000,\na1b2c3d4e5f6a7b8000020\.ts/);
  assert.match(filtered.content, /#EXT-X-KEY:METHOD=AES-128,URI="key2\.key",IV=0x0000000000000000000000000000009f\n#EXTINF:6\.000000,\na1b2c3d4e5f6a7b8000050\.ts/);

  // Explicit-IV key3 & METHOD=NONE each appear only once (zero per-segment bloat)
  assert.equal(lines.filter(l => l === '#EXT-X-KEY:METHOD=NONE').length, 1);
  assert.equal(lines.filter(l => l.includes('key3.key')).length, 1);

  // 1b) Pre-roll ONLY removal updates EXT-X-MEDIA-SEQUENCE so all kept segments stay unshifted (zero IV bloat!)
  const prerollNoSeqTag = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
    ...makeSegs(3, i => `/ad/preroll${i}.ts`, 5),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(40, i => segName(i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const prerollOrig = parseRfc8216EffectiveKeys(prerollNoSeqTag);
  const prerollRes = filter.filterPlaylist(prerollNoSeqTag, BASE);
  assert.equal(prerollRes.removedSegments, 3);
  assert.match(prerollRes.content, /^#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:3\n/);
  assert.equal(prerollRes.content.match(/#EXT-X-KEY:/g).length, 1, 'pre-roll only removal needs no per-segment IV lines');
  const prerollOut = parseRfc8216EffectiveKeys(prerollRes.content);
  const prerollOrigKept = prerollOrig.segments.filter(s => !s.uri.startsWith('/ad/'));
  assert.deepEqual(
    prerollOut.segments.map(s => [s.uri, s.keyUri, s.ivHex]),
    prerollOrigKept.map(s => [s.uri, s.keyUri, s.ivHex])
  );

  // 1c) Pre-roll + Mid-roll combined with non-zero EXT-X-MEDIA-SEQUENCE:42
  const comboPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:42',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ads.example.net/pre-ad.key"',
    ...makeSegs(3, i => `https://ads.example.net/pre${i}.ts`, 4),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(30, i => segName(i)),               // origSeq 45..74 -> newSeq 45..74 (unshifted!)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, adA, 3),                         // origSeq 75..78 (removed)
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, i => segName(30 + i)),          // origSeq 79..108 -> newSeq 75..104 (shifted!)
    '#EXT-X-ENDLIST'
  ].join('\n');
  const comboOrig = parseRfc8216EffectiveKeys(comboPlaylist);
  const comboRes = filter.filterPlaylist(comboPlaylist, BASE);
  assert.equal(comboRes.removedSegments, 7);
  assert.doesNotMatch(comboRes.content, /pre-ad\.key/);
  assert.match(comboRes.content, /#EXT-X-MEDIA-SEQUENCE:45\n/);
  const comboOut = parseRfc8216EffectiveKeys(comboRes.content);
  const comboOrigKept = comboOrig.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.deepEqual(
    comboOut.segments.map(s => [s.uri, s.keyUri, s.ivHex]),
    comboOrigKept.map(s => [s.uri, s.keyUri, s.ivHex])
  );
  // First 30 kept segments have single key tag, next 30 have per-segment IV
  assert.equal(comboRes.content.match(/#EXT-X-KEY:/g).length, 31);

  // 1d) Verify compatibility with server-api/stream.mjs loadPlaylist (absolutize keeps ,IV=0x...)
  const streamLoaded = await loadPlaylist(BASE, 1080, async () => ({ body: midrollPlaylist, url: BASE }));
  assert.match(streamLoaded.content, /#EXT-X-KEY:METHOD=AES-128,URI="https:\/\/v\.cdn\.example\/20261231\/ep01\/2000k\/hls\/key1\.key",IV=0x0000000000000000000000000000007d/);
});

test('v1.10.2 P1 #1: hls-ad-filter drops ad-private #EXT-X-KEY (METHOD=NONE / ad.key) and restores main key', async () => {
  const filter = await loadStandaloneAdFilter();
  const ad = i => `https://ads.example.net/spot/ad${i}.ts`;

  // 1) Main encrypted (implicit IV) -> ad sets METHOD=NONE -> main resumes WITHOUT re-asserting key
  const adNoneNoReassert = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(25, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(4, ad, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(25, i => segName(25 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const res1 = filter.filterPlaylist(adNoneNoReassert, BASE);
  assert.equal(res1.removedSegments, 4);
  assert.doesNotMatch(res1.content, /METHOD=NONE/, 'ad METHOD=NONE must be dropped');
  const parsed1 = parseRfc8216EffectiveKeys(res1.content);
  assert.equal(parsed1.segments.length, 50);
  assert.equal(parsed1.segments[25].method, 'AES-128');
  assert.equal(parsed1.segments[25].keyUri, 'main.key');
  assert.equal(parsed1.segments[25].ivHex, '0x' + (29n).toString(16).padStart(32, '0'));
  assert.equal(parsed1.segments[49].ivHex, '0x' + (53n).toString(16).padStart(32, '0'));

  // 2) Main encrypted (explicit fixed IV) -> ad sets ad.key -> main resumes WITHOUT re-asserting key
  const fixedIv = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const adKeyExplicitIv = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    `#EXT-X-KEY:METHOD=AES-128,URI="main.key",IV=${fixedIv}`,
    ...makeSegs(25, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ads.example.net/ad.key"',
    ...makeSegs(4, ad, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(25, i => segName(25 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const res2 = filter.filterPlaylist(adKeyExplicitIv, BASE);
  assert.equal(res2.removedSegments, 4);
  assert.doesNotMatch(res2.content, /ad\.key/, 'ad private key must be dropped');
  const parsed2 = parseRfc8216EffectiveKeys(res2.content);
  assert.ok(parsed2.segments.every(s => s.method === 'AES-128' && s.keyUri === 'main.key' && s.ivHex === fixedIv));
  // Main explicit-IV key restored once right after discontinuity (total 2 key lines, not 26)
  assert.equal(res2.content.match(/#EXT-X-KEY:/g).length, 2);

  // 3) Unencrypted main -> encrypted ad (ad.key) -> unencrypted main (without METHOD=NONE): ad.key must NOT leak
  const unencMainEncAd = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    ...makeSegs(25, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ads.example.net/ad.key"',
    ...makeSegs(4, ad, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(25, i => segName(25 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const res3 = filter.filterPlaylist(unencMainEncAd, BASE);
  assert.equal(res3.removedSegments, 4);
  assert.doesNotMatch(res3.content, /#EXT-X-KEY:/, 'ad key must never leak onto unencrypted main content');

  // 4) Pre-roll header keys across split key/m3u8/ts CDNs, FairPlay skd://, ad-origin pre-roll drop, and non-identity KEYFORMAT
  const tsSeg = i => `https://ts.cdn.example/ep01/${segName(i)}`;
  const preAd = i => `https://ads.example.net/spot/pre${i}.ts`;

  // 4a) Dedicated key subdomain (key.cdn.example vs ts.cdn.example) preserved across pre-roll removal
  const crossSubdomainKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://key.cdn.example/ep01/enc.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, tsSeg),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const crossSubRes = filter.filterPlaylist(crossSubdomainKey, 'https://ts.cdn.example/ep01/index.m3u8');
  assert.equal(crossSubRes.removedSegments, 3);
  assert.match(crossSubRes.content, /#EXT-X-MEDIA-SEQUENCE:3\n/);
  assert.match(crossSubRes.content, /#EXT-X-KEY:METHOD=AES-128,URI="https:\/\/key\.cdn\.example\/ep01\/enc\.key"/);
  const crossSubParsed = parseRfc8216EffectiveKeys(crossSubRes.content);
  assert.equal(crossSubParsed.segments[0].keyUri, 'https://key.cdn.example/ep01/enc.key');
  assert.equal(crossSubParsed.segments[0].ivHex, '0x00000000000000000000000000000003');

  // 4b) Split m3u8 CDN & ts CDN: relative URI="enc.key" resolved against m3u8.cdn.example preserved
  const splitCdnKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, tsSeg),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const splitCdnRes = filter.filterPlaylist(splitCdnKey, 'https://m3u8.cdn.example/ep01/index.m3u8');
  assert.equal(splitCdnRes.removedSegments, 3);
  assert.match(splitCdnRes.content, /#EXT-X-KEY:METHOD=AES-128,URI="enc\.key"/);

  // 4c) FairPlay skd:// header key preserved across pre-roll, and non-identity KEYFORMAT (FairPlay/Widevine) never gets IV= injected on mid-roll shifts
  const fairplayKeyLine = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://asset-123",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"';
  const widevineKeyLine = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"';
  const drmPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:6',
    fairplayKeyLine,
    widevineKeyLine,
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, tsSeg),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(3, ad, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => tsSeg(20 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const drmRes = filter.filterPlaylist(drmPlaylist, 'https://ts.cdn.example/ep01/index.m3u8');
  assert.equal(drmRes.removedSegments, 6);
  assert.ok(drmRes.content.includes(fairplayKeyLine), 'FairPlay skd:// key must be preserved');
  assert.ok(drmRes.content.includes(widevineKeyLine), 'Widevine non-identity key must be preserved');
  assert.doesNotMatch(drmRes.content, /,IV=0x/, 'non-identity DRM KEYFORMAT must never get IV= injected');

  // 4d) Pre-roll ad-origin key (same origin as foreign ad, different dir) is still dropped
  const adOriginPreKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ads.example.net/keys/pre-ad.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, tsSeg),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const adOriginPreRes = filter.filterPlaylist(adOriginPreKey, 'https://ts.cdn.example/ep01/index.m3u8');
  assert.equal(adOriginPreRes.removedSegments, 3);
  assert.doesNotMatch(adOriginPreRes.content, /pre-ad\.key/, 'pre-roll key from ad origin must still be dropped');

  // 5) Zero-dependency check: js/hls-ad-filter.js has no import/require
  const src = await readProjectFile('js/hls-ad-filter.js');
  assert.doesNotMatch(src, /\b(?:import|require)\s*\(/);
  assert.doesNotMatch(src, /^\s*import\s+/m);
});

// ---------------------------------------------------------------------------
// 2. Perf C#1: Node Keep-Alive pool reuse in node-fetch.mjs & server.mjs
// ---------------------------------------------------------------------------
test('v1.10.2 Perf C#1: node-fetch and server.mjs /proxy/ reuse Keep-Alive sockets on normal completion and destroy on error/tunnel', async t => {
  let upstreamConnections = 0;
  let upstreamRequests = 0;
  const mockProxy = http.createServer((req, res) => {
    upstreamRequests++;
    const parsed = new URL(req.url);
    if (parsed.pathname === '/plain') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
      res.end(`ok-${upstreamRequests}`);
      return;
    }
    if (parsed.pathname === '/gzip') {
      const gz = zlib.gzipSync(Buffer.from(`gzip-ok-${upstreamRequests}`, 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gz.length),
        Connection: 'keep-alive'
      });
      res.end(gz);
      return;
    }
    if (parsed.pathname === '/img.png') {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(png.length),
        Connection: 'keep-alive'
      });
      res.end(png);
      return;
    }
    if (parsed.pathname === '/list.m3u8') {
      const body = '#EXTM3U\n#EXTINF:5,\nseg0.ts\n';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(Buffer.byteLength(body)),
        Connection: 'keep-alive'
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (parsed.pathname === '/huge') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
      res.end('x'.repeat(8192));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  mockProxy.on('connection', () => { upstreamConnections++; });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const proxyUrl = `http://127.0.0.1:${mockProxy.address().port}`;
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  process.env.HTTP_PROXY = proxyUrl;
  process.env.NO_PROXY = '';
  t.after(() => {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
  });

  // 2a) node-fetch.mjs: 6 sequential fetchText (plain + gzip) & fetchBinary reuse 1 single TCP connection!
  for (let i = 0; i < 2; i++) {
    const plain = await nodeFetchText('http://93.184.216.34/plain', { timeout: 3000 });
    assert.match(plain.body, /^ok-/);
    const gz = await nodeFetchText('http://93.184.216.34/gzip', { timeout: 3000 });
    assert.match(gz.body, /^gzip-ok-/);
    const bin = await nodeFetchBinary('http://93.184.216.34/img.png', { timeout: 3000 });
    assert.equal(bin.status, 200);
    assert.equal(bin.bytes[0], 0x89);
  }
  assert.equal(upstreamRequests, 6);
  assert.equal(upstreamConnections, 1, 'node-fetch must reuse Keep-Alive socket across plain, gzip, and binary requests');

  // Abnormal over-limit error still destroys transport (subsequent request opens a fresh connection)
  await assert.rejects(
    () => nodeFetchText('http://93.184.216.34/huge', { timeout: 3000, maxBytes: 512 }),
    /内容过大/
  );
  const afterError = await nodeFetchText('http://93.184.216.34/plain', { timeout: 3000 });
  assert.match(afterError.body, /^ok-/);
  assert.ok(upstreamConnections >= 2, 'over-limit failure must destroy socket rather than return dirty connection to pool');

  // 2b) server.mjs /proxy/ reuses Keep-Alive socket across passthrough, gzip, M3U8 rewrite, and HEAD
  let srvUpstreamConns = 0;
  let srvUpstreamReqs = 0;
  const srvUpstream = http.createServer((req, res) => {
    srvUpstreamReqs++;
    const pathname = new URL(req.url).pathname;
    if (pathname === '/seg.ts') {
      const payload = Buffer.from([0x47, 0x40, 0x00, 0x10, 0xaa, 0xbb]);
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(payload.length), Connection: 'keep-alive' });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }
    if (pathname === '/play.m3u8') {
      const body = '#EXTM3U\n#EXTINF:5,\nseg.ts\n';
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(body.length), Connection: 'keep-alive' });
      res.end(body);
      return;
    }
    if (pathname === '/gz.txt') {
      const gz = zlib.gzipSync(Buffer.from('compressed-proxy-ok', 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gz.length),
        ETag: '"gz-etag"',
        'Content-MD5': 'rL0Y20zC+Fzt72VPzMSk2A==',
        'Accept-Ranges': 'bytes',
        Connection: 'keep-alive'
      });
      res.end(req.method === 'HEAD' ? undefined : gz);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srvUpstream.on('connection', () => { srvUpstreamConns++; });
  await new Promise(resolve => srvUpstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { srvUpstream.closeAllConnections?.(); srvUpstream.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${srvUpstream.address().port}`
  });
  const cookie = await loginCookie(port, 'v1102-test-password');

  const r1 = await rawHttpRequest({ port, path: `/proxy/${encodeURIComponent('http://cdn.ka.test/seg.ts')}`, headers: { Cookie: cookie } });
  assert.equal(r1.status, 200);
  const r2 = await rawHttpRequest({ port, path: `/proxy/${encodeURIComponent('http://cdn.ka.test/play.m3u8')}`, headers: { Cookie: cookie } });
  assert.equal(r2.status, 200);
  assert.match(r2.body, /\/proxy\/http%3A%2F%2Fcdn\.ka\.test%2Fseg\.ts/);
  const r3 = await rawHttpRequest({ port, path: `/proxy/${encodeURIComponent('http://cdn.ka.test/gz.txt')}`, headers: { Cookie: cookie } });
  assert.equal(r3.status, 200);
  assert.equal(r3.body, 'compressed-proxy-ok');
  const r4 = await rawHttpRequest({ port, method: 'HEAD', path: `/proxy/${encodeURIComponent('http://cdn.ka.test/seg.ts')}`, headers: { Cookie: cookie } });
  assert.equal(r4.status, 200);
  // HEAD + Content-Encoding: gzip must NOT pipe 0-byte body into zlib (no Z_BUF_ERROR), strips compressed validators, and reuses Keep-Alive socket!
  const r5 = await rawHttpRequest({ port, method: 'HEAD', path: `/proxy/${encodeURIComponent('http://cdn.ka.test/gz.txt')}`, headers: { Cookie: cookie } });
  assert.equal(r5.status, 200);
  assert.equal(r5.body, '');
  assert.equal(r5.headers['content-encoding'], undefined);
  assert.equal(r5.headers.etag, undefined);
  assert.equal(r5.headers['content-md5'], undefined);
  assert.equal(r5.headers['accept-ranges'], undefined);
  const r6 = await rawHttpRequest({ port, path: `/proxy/${encodeURIComponent('http://cdn.ka.test/seg.ts')}`, headers: { Cookie: cookie } });
  assert.equal(r6.status, 200);

  assert.equal(srvUpstreamReqs, 6);
  assert.equal(srvUpstreamConns, 1, 'server.mjs /proxy/ must reuse 1 upstream Keep-Alive TCP connection across GET, M3U8, gzip, HEAD, and HEAD+gzip');

  // Verify neither server.mjs nor node-fetch.mjs relies on response.complete to skip draining/releasing sockets
  const [serverSrc, nodeFetchSrc] = await Promise.all([
    readProjectFile('server.mjs'),
    readProjectFile('server-api/node-fetch.mjs')
  ]);
  assert.doesNotMatch(serverSrc, /upstreamRes\.readableEnded\s*\|\|\s*upstreamRes\.complete/);
  assert.doesNotMatch(nodeFetchSrc, /response\.readableEnded\s*\|\|\s*response\.complete/);
});

test('v1.10.2 Perf C#1: one-shot CONNECT TunnelHttpsAgent still cleans up socket after normal completion', async t => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-v1102-cert-'));
  t.after(() => rm(certDir, { recursive: true, force: true }));

  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=93.184.216.34',
    '-addext', 'subjectAltName=IP:93.184.216.34'
  ], { stdio: 'ignore' });

  const [key, cert] = await Promise.all([
    readProjectFile(path.relative(rootDir, keyPath)).catch(async () => (await import('node:fs/promises')).readFile(keyPath)),
    readProjectFile(path.relative(rootDir, certPath)).catch(async () => (await import('node:fs/promises')).readFile(certPath))
  ]);

  const tlsTarget = https.createServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
    res.end('tunnel-ok');
  });
  await new Promise(resolve => tlsTarget.listen(0, '127.0.0.1', resolve));
  t.after(() => { tlsTarget.closeAllConnections?.(); tlsTarget.close(); });

  let tunnelClosed = false;
  const connectProxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  connectProxy.on('connect', (_req, clientSocket) => {
    const upstream = net.connect(tlsTarget.address().port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    clientSocket.on('close', () => { tunnelClosed = true; upstream.destroy(); });
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.on('error', () => {});
    upstream.on('error', () => {});
  });
  await new Promise(resolve => connectProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { connectProxy.closeAllConnections?.(); connectProxy.close(); });

  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  const prevReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${connectProxy.address().port}`;
  process.env.NO_PROXY = '';
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  t.after(() => {
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    if (prevReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevReject;
  });

  const result = await nodeFetchText('https://93.184.216.34/secret', { timeout: 5000 });
  assert.equal(result.body, 'tunnel-ok');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(tunnelClosed, true, 'one-shot TunnelHttpsAgent must close tunnel socket upon completion');
});

// ---------------------------------------------------------------------------
// 3. P1 #18 & P2 #31: CF Proxy read timeouts/abort, decompressed validator stripping & KV cleanup
// ---------------------------------------------------------------------------
test('v1.10.2 P1 #18 & P2 #31: CF proxy enforces abort/timeout during M3U8 read & prefix sniff, keeps passthrough alive, and strips decompressed validators', async t => {
  const cfCookie = await makeCfCookie();
  const cfEnv = { PASSWORD: 'v1102-cf-pw', SESSION_SECRET: 'v1102-cf-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  // 3a) Explicit M3U8 Content-Type stalled body aborts promptly on request.signal
  {
    let readerCancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('#EXTM3U\n'));
      },
      cancel() { readerCancelled = true; }
    }), { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('client gone')), 30);
    const started = Date.now();
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/stall-explicit.m3u8')}`, {
        headers: { Cookie: cfCookie },
        signal: ac.signal
      }),
      env: cfEnv
    });
    assert.equal(res.status, 502);
    assert.ok(Date.now() - started < 1500, 'explicit M3U8 abort must settle immediately');
    assert.equal(readerCancelled, true, 'stalled M3U8 reader must be cancelled on abort');
  }

  // 3b) Prefix sniffing loop stalled before 144B aborts promptly on request.signal
  {
    let sniffCancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('#EXT'));
      },
      cancel() { sniffCancelled = true; }
    }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('sniff cancelled')), 30);
    const started = Date.now();
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/stall-sniff')}`, {
        headers: { Cookie: cfCookie },
        signal: ac.signal
      }),
      env: cfEnv
    });
    assert.equal(res.status, 502);
    assert.ok(Date.now() - started < 1500);
    assert.equal(sniffCancelled, true, 'stalled prefix sniff reader must be cancelled on abort');
  }

  // 3c) Explicit M3U8 & sniffed M3U8 body buffering stalled after headers time out via FETCH_TIMEOUT_MS (mock timers)
  for (const [label, contentType, firstChunk] of [
    ['explicit-m3u8', 'application/vnd.apple.mpegurl', '#EXTM3U\n'],
    ['sniff-prefix', 'application/octet-stream', '#EXT'],
    ['sniffed-m3u8-body', 'application/octet-stream', '#EXTM3U\n#EXTINF:6,\n']
  ]) {
    let timeoutCancelled = false;
    let resolveStalled;
    const stalledPromise = new Promise(resolve => { resolveStalled = resolve; });
    let pulls = 0;
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls === 1) {
          controller.enqueue(new TextEncoder().encode(firstChunk));
          return;
        }
        resolveStalled();
        return new Promise(() => {});
      },
      cancel() { timeoutCancelled = true; }
    }), { status: 200, headers: { 'Content-Type': contentType } });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = cfProxy({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/timeout-${label}`)}`, {
          headers: { Cookie: cfCookie }
        }),
        env: cfEnv
      });
      await stalledPromise;
      t.mock.timers.tick(15000);
      const res = await pending;
      assert.equal(res.status, 502, `${label} timeout must return 502`);
      assert.equal(timeoutCancelled, true, `${label} timeout must cancel stalled upstream reader`);
    } finally {
      t.mock.timers.reset();
    }
  }

  // 3d) Non-M3U8 binary passthrough clears sniff timeout when entering passthrough (never killed at 15s!)
  {
    let streamController = null;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(new Uint8Array([0x47, 0x40, 0x00, 0x10]));
      }
    }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const res = await cfProxy({
        request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/long-video.ts')}`, {
          headers: { Cookie: cfCookie }
        }),
        env: cfEnv
      });
      assert.equal(res.status, 200);
      // Advance well past FETCH_TIMEOUT_MS: passthrough must remain alive!
      t.mock.timers.tick(60000);
      streamController.enqueue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
      streamController.close();
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.deepEqual([...bytes], [0x47, 0x40, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef]);
    } finally {
      t.mock.timers.reset();
    }
  }

  // 3e) P2 #31: Decompressed responses strip ETag / Content-MD5 / Accept-Ranges; plain & identity preserve them
  for (const enc of ['gzip', 'deflate', 'br']) {
    globalThis.fetch = async () => new Response('decompressed-body', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': enc,
        'Content-Length': '999',
        ETag: '"strong-etag"',
        'Content-MD5': 'rL0Y20zC+Fzt72VPzMSk2A==',
        'Accept-Ranges': 'bytes'
      }
    });
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/file-${enc}.txt`)}`, {
        headers: { Cookie: cfCookie }
      }),
      env: cfEnv
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'decompressed-body');
    assert.equal(res.headers.get('content-encoding'), null);
    assert.equal(res.headers.get('content-length'), null);
    assert.equal(res.headers.get('etag'), null, `${enc} decompressed response must strip ETag`);
    assert.equal(res.headers.get('content-md5'), null, `${enc} decompressed response must strip Content-MD5`);
    assert.equal(res.headers.get('accept-ranges'), null, `${enc} decompressed response must strip Accept-Ranges`);
  }

  for (const encHeader of [null, 'identity']) {
    globalThis.fetch = async () => new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
      status: 200,
      headers: {
        'Content-Type': 'video/mp2t',
        ...(encHeader ? { 'Content-Encoding': encHeader } : {}),
        ETag: '"keep-etag"',
        'Content-MD5': 'rL0Y20zC+Fzt72VPzMSk2A==',
        'Accept-Ranges': 'bytes'
      }
    });
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/plain.ts')}`, {
        headers: { Cookie: cfCookie }
      }),
      env: cfEnv
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), '"keep-etag"');
    assert.equal(res.headers.get('content-md5'), 'rL0Y20zC+Fzt72VPzMSk2A==');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
  }

  // 3f) Non-M3U8 KV branch removed: stale non-M3U8 KV entry is ignored and fetched from upstream
  const kvStore = new Map();
  const nonM3u8Url = 'https://cdn.example/stale.txt';
  kvStore.set(`proxy_raw:${await sha256Hex(nonM3u8Url)}`, JSON.stringify({
    body: 'stale-kv',
    finalUrl: nonM3u8Url,
    cacheControl: 'public, max-age=600',
    headers: JSON.stringify({ 'content-type': 'text/plain' })
  }));
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount++;
    return new Response('fresh-upstream', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  };
  const kvRes = await cfProxy({
    request: new Request(`https://tv.example/proxy/${encodeURIComponent(nonM3u8Url)}`, { headers: { Cookie: cfCookie } }),
    env: { ...cfEnv, LIBRETV_PROXY_KV: { get: async k => kvStore.get(k) ?? null, put: async () => {} } }
  });
  assert.equal(fetchCount, 1);
  assert.equal(await kvRes.text(), 'fresh-upstream');
});

// ---------------------------------------------------------------------------
// 4. P2 #30 & #31 + node-net-utils.mjs: TRUST_PROXY CIDR, UA passthrough,
//    STEALTH_MODE /player.html, node-api-adapter mergeCorsHeaders Vary
// ---------------------------------------------------------------------------
test('v1.10.2 P2 #31: node-net-utils.mjs unifies IP normalization & TRUST_PROXY CIDR across server.mjs and standalone.mjs', async t => {
  // 4a) Unit tests for node-net-utils.mjs
  assert.equal(normalizeIpAddress('::ffff:192.168.1.5'), '192.168.1.5');
  assert.equal(normalizeIpAddress('[FE80::1%en0]'), 'fe80::1');
  assert.equal(normalizeIpAddress('[::1]'), '::1');

  const priv = parseTrustProxySetting('private');
  assert.equal(priv.mode, 'list');
  assert.equal(isTrustedProxyAddress('127.0.0.1', priv), true);
  assert.equal(isTrustedProxyAddress('::ffff:10.0.10.4', priv), true);
  assert.equal(isTrustedProxyAddress('172.18.0.2', priv), true);
  assert.equal(isTrustedProxyAddress('192.168.110.9', priv), true);
  assert.equal(isTrustedProxyAddress('fd12:3456::1', priv), true);
  assert.equal(isTrustedProxyAddress('93.184.216.34', priv), false);

  const cidr = parseTrustProxySetting('10.20.0.0/16, 2001:db8::/32');
  assert.equal(isTrustedProxyAddress('10.20.5.7', cidr), true);
  assert.equal(isTrustedProxyAddress('10.21.0.1', cidr), false);
  assert.equal(isTrustedProxyAddress('2001:db8::abcd', cidr), true);
  assert.equal(isTrustedProxyAddress('127.0.0.1', cidr), false);

  let invalidNotified = false;
  const invalid = parseTrustProxySetting('not-an-ip', { onInvalid: () => { invalidNotified = true; } });
  assert.equal(invalidNotified, true);
  assert.equal(invalid.mode, 'never');
  assert.equal(isTrustedProxyAddress('127.0.0.1', invalid), false);

  assert.equal(isSecureProxyRequest({ socket: { remoteAddress: '10.20.5.7' }, headers: { 'x-forwarded-proto': 'http, https' } }, cidr), true);
  assert.equal(isSecureProxyRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'https' } }, cidr), false);

  // 4b) standalone.mjs E2E: private / matching CIDR honor X-Forwarded-Proto: https; non-matching CIDR & invalid fail closed
  const apiKey = 'v1102-standalone-key-0123456789ab';
  for (const [label, trustProxy, expectHsts] of [
    ['private', 'private', true],
    ['cidr-includes-loopback', '127.0.0.0/8', true],
    ['cidr-excludes-loopback', '172.16.0.0/12', false],
    ['invalid-fails-closed', 'invalid-cidr-value', false]
  ]) {
    const srv = createStandaloneServer({ apiKey, trustProxy });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });
    const res = await rawHttpRequest({
      port: srv.address().port,
      path: '/api/v1',
      headers: { Authorization: `Bearer ${apiKey}`, 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(res.status, 200);
    if (expectHsts) {
      assert.match(String(res.headers['strict-transport-security'] || ''), /max-age=31536000/, `standalone trustProxy=${label} must emit HSTS`);
    } else {
      assert.equal(res.headers['strict-transport-security'], undefined, `standalone trustProxy=${label} must not emit HSTS`);
    }
  }
});

test('v1.10.2 P2 #30 & #31: server.mjs forwards USER_AGENT to fetchBinary, hides /player.html in STEALTH_MODE, and node-api-adapter preserves Vary', async t => {
  // 4c) node-api-adapter.mjs merges CORS headers via mergeCorsHeaders without clobbering existing Vary
  const adapter = createNodeApiV1Handler({
    apiKey: 'v1102-adapter-key-0123456789abcd',
    corsOrigin: 'https://client.example',
    apiHandler: async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Vary: 'Accept-Encoding'
      }
    })
  });
  const captured = { headers: {}, statusCode: 0, body: '' };
  const mockReq = { method: 'GET', url: '/api/v1', headers: {}, once() {}, removeListener() {} };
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
  assert.equal(captured.statusCode, 200);
  assert.equal(captured.headers['access-control-allow-origin'], 'https://client.example');
  assert.equal(captured.headers.vary, 'Accept-Encoding, Origin', 'mergeCorsHeaders must preserve existing Vary values');

  // 4d) server.mjs fetchBinary forwards custom USER_AGENT on /api/v1/poster (real E2E over TLS CONNECT proxy)
  const customUa = 'LibreTV-Custom-Binary-UA/1.10.2';
  const seenImageUas = [];
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  const certDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-v1102-ua-'));
  t.after(() => rm(certDir, { recursive: true, force: true }));
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=m.douban.com'
  ], { stdio: 'ignore' });
  const { readFile } = await import('node:fs/promises');
  const [tlsKey, tlsCert] = await Promise.all([readFile(keyPath), readFile(certPath)]);

  const doubanTls = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    if (req.url.endsWith('.png')) {
      seenImageUas.push(req.headers['user-agent'] || '');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(tinyPng.length) });
      res.end(tinyPng);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: '1292052',
      title: 'UA测试',
      pic: { large: 'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p1292052.png' }
    }));
  });
  await new Promise(resolve => doubanTls.listen(0, '127.0.0.1', resolve));
  t.after(() => { doubanTls.closeAllConnections?.(); doubanTls.close(); });

  const uaProxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  uaProxy.on('connect', (_req, clientSocket) => {
    const upstream = net.connect(doubanTls.address().port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    clientSocket.on('close', () => upstream.destroy());
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.on('error', () => {});
    upstream.on('error', () => {});
  });
  await new Promise(resolve => uaProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { uaProxy.closeAllConnections?.(); uaProxy.close(); });

  const apiKey = 'v1102-server-key-0123456789abcdef';
  {
    const { port } = await startNodeServer(t, {
      API_KEY: apiKey,
      USER_AGENT: customUa,
      HTTPS_PROXY: `http://127.0.0.1:${uaProxy.address().port}`,
      NO_PROXY: '',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      STEALTH_MODE: '1'
    });

    // 4e) STEALTH_MODE=1 hides /player.html when unauthenticated (404 Not Found), exposes when authenticated (200 private, no-store)
    const unauthPlayer = await rawHttpRequest({ port, path: '/player.html' });
    assert.equal(unauthPlayer.status, 404, 'STEALTH_MODE=1 unauth /player.html must return 404');
    assert.equal(unauthPlayer.body, 'Not Found');
    assert.equal(unauthPlayer.headers['cache-control'], 'no-store');
    assert.doesNotMatch(unauthPlayer.body, /LibreTV/);

    // Homepage / stays 200 so user can log in
    const unauthHome = await rawHttpRequest({ port, path: '/' });
    assert.equal(unauthHome.status, 200);

    const cookie = await loginCookie(port, 'v1102-test-password');
    const authPlayer = await rawHttpRequest({ port, path: '/player.html', headers: { Cookie: cookie } });
    assert.equal(authPlayer.status, 200, 'STEALTH_MODE=1 authenticated /player.html must return 200');
    assert.equal(authPlayer.headers['cache-control'], 'private, no-store');
    assert.match(authPlayer.body, /LibreTV 播放器/);

    // Real E2E /api/v1/poster?douban_id=1292052 verifies fetchBinary passes config.userAgent
    const posterRes = await rawHttpRequest({
      port,
      path: '/api/v1/poster?douban_id=1292052',
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    assert.equal(posterRes.status, 200, `poster E2E failed: ${posterRes.body}`);
    assert.equal(posterRes.headers['content-type'], 'image/png');
    assert.deepEqual(seenImageUas, [customUa], 'server.mjs fetchBinary must forward config.userAgent');
  }

  // Non-stealth server keeps /player.html 200 for unauthenticated bookmark direct visits
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '0' });
    const res = await rawHttpRequest({ port, path: '/player.html' });
    assert.equal(res.status, 200, 'non-stealth /player.html must remain 200 for direct bookmarks');
  }
});

test('v1.10.2 redline: node-net-utils.mjs is imported only by server.mjs and standalone.mjs, never by Workers-shared modules', async () => {
  const serverApiFiles = await collectFiles(path.join(rootDir, 'server-api'), '.mjs');
  const functionFiles = await collectFiles(path.join(rootDir, 'functions'), '.js');
  const nodeOnly = new Set(['node-fetch.mjs', 'node-api-adapter.mjs', 'node-net-utils.mjs', 'standalone.mjs']);

  for (const full of [...serverApiFiles, ...functionFiles]) {
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    const src = await readProjectFile(rel);
    if (rel !== 'server-api/standalone.mjs') {
      assert.doesNotMatch(src, /node-net-utils\.mjs/, `${rel} must not import node-net-utils.mjs`);
    }
    if (rel.startsWith('server-api/') && nodeOnly.has(path.basename(rel))) continue;
    assert.doesNotMatch(src, /from\s+['"]node:|import\s*\(\s*['"]node:/, `${rel} must never import node:*`);
  }

  const serverSrc = await readProjectFile('server.mjs');
  const standaloneSrc = await readProjectFile('server-api/standalone.mjs');
  assert.match(serverSrc, /from\s+['"]\.\/server-api\/node-net-utils\.mjs['"]/);
  assert.match(standaloneSrc, /from\s+['"]\.\/node-net-utils\.mjs['"]/);
  assert.doesNotMatch(serverSrc, /function\s+parseTrustProxySetting\b/);
  assert.doesNotMatch(standaloneSrc, /function\s+parseTrustProxyMode\b/);
});
