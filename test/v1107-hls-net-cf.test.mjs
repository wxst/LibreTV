import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';

import { onRequest as cfMiddleware } from '../functions/_middleware.js';
import {
  buildDecoderChain,
  fetchBinary as nodeFetchBinary,
  fetchText as nodeFetchText,
  isSsrfError
} from '../server-api/node-fetch.mjs';
import { loadPlaylist } from '../server-api/stream.mjs';
import {
  loginCookie,
  rawHttpRequest,
  readProjectFile,
  startNodeServer as startSharedNodeServer,
  stopNodeServer
} from './helpers/server.mjs';

const BASE = 'https://v.cdn.example/20261231/ep01/2000k/hls/index.m3u8';
const segName = (i, ext = 'm4s') => `a1b2c3d4e5f6a7b8${String(i).padStart(6, '0')}.${ext}`;
const makeSegs = (count, nameFn, duration = 6) =>
  Array.from({ length: count }, (_, i) => [`#EXTINF:${duration.toFixed(6)},`, nameFn(i)]).flat();

async function loadStandaloneAdFilter(extraGlobals = {}) {
  const src = await readProjectFile('js/hls-ad-filter.js');
  const sandbox = { window: {}, console: { warn() {} }, URL, ...extraGlobals };
  vm.runInNewContext(src, sandbox);
  return sandbox.window.HlsAdFilter;
}

// Strict RFC 8216 parser tracking BOTH #EXT-X-KEY and #EXT-X-MAP (including key active at every EXT-X-MAP declaration)
function parseRfc8216State(m3u8Text) {
  let mediaSequence = 0n;
  let mediaSequenceTagCount = 0;
  let activeKey = { method: 'NONE', uri: '', iv: '' };
  let activeMap = null;
  const mapDeclarations = [];
  const segments = [];

  for (const raw of String(m3u8Text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequenceTagCount++;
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
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = {};
      for (const m of line.slice('#EXT-X-MAP:'.length).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
        attrs[m[1]] = m[2].replace(/^"|"$/g, '');
      }
      activeMap = {
        line,
        uri: attrs.URI || '',
        byterange: attrs.BYTERANGE || '',
        keyMethod: activeKey.method,
        keyUri: activeKey.uri,
        keyIv: activeKey.iv
      };
      mapDeclarations.push(activeMap);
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
      ivHex: effectiveIv,
      mapUri: activeMap ? activeMap.uri : '',
      mapKeyMethod: activeMap ? activeMap.keyMethod : 'NONE',
      mapKeyIv: activeMap ? activeMap.keyIv : ''
    });
  }
  return { mediaSequence, mediaSequenceTagCount, mapDeclarations, segments };
}

async function startNodeServer(t, extraEnv = {}, options = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v1107-test-password',
    SESSION_SECRET: 'v1107-session-secret-0123456789abcdef',
    MAX_RETRIES: '0',
    ...extraEnv
  }, {
    readyPath: '/VERSION.txt',
    ...options
  });
  t.after(() => stopNodeServer(srv.proc));
  return srv;
}

// ---------------------------------------------------------------------------
// 1. P1-12: js/hls-ad-filter.js fMP4 #EXT-X-MAP / #EXT-X-KEY / #EXT-X-MEDIA-SEQUENCE & pre-roll key isolation
// ---------------------------------------------------------------------------
test('v1.10.7 P1-12: mid-roll ad continuation never moves explicit-IV #EXT-X-KEY ahead of plaintext #EXT-X-MAP', async () => {
  const filter = await loadStandaloneAdFilter();
  const adA = i => `https://ads.example.net/spot-a/ad${i}.m4s`;
  const adB = i => `https://ads.example.net/spot-b/ad${i}.m4s`;

  // 1a) Mid-roll ad sets METHOD=NONE; main resumes with #EXT-X-MAP then #EXT-X-KEY:METHOD=AES-128 (same init.mp4)
  const sameInitPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-MAP:URI="main_init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(20, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="https://ads.example.net/spot-a/ad_init.mp4"',
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(4, adA, 3),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="main_init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(20, i => segName(20 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const orig1a = parseRfc8216State(sameInitPlaylist);
  const res1a = filter.filterPlaylist(sameInitPlaylist, BASE);
  assert.equal(res1a.removedSegments, 4);
  assert.doesNotMatch(res1a.content, /ad_init\.mp4/);
  const out1a = parseRfc8216State(res1a.content);
  assert.ok(out1a.mapDeclarations.length >= 1, 'main_init.mp4 must remain declared');
  for (const decl of out1a.mapDeclarations) {
    assert.equal(decl.uri, 'main_init.mp4');
    assert.equal(decl.keyMethod, 'NONE', 'plaintext init.mp4 must never be under an active AES-128 key');
    assert.equal(decl.keyIv, '', 'plaintext init.mp4 must never receive an explicit IV');
  }
  const origKept1a = orig1a.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.deepEqual(
    out1a.segments.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex]),
    origKept1a.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex])
  );

  // 1b) Two mid-roll breaks + NEW plaintext init_part2.mp4 & init_part3.mp4 after shifted explicit-IV segments
  const rotatingInitPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-MAP:URI="init_part1.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(15, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="https://ads.example.net/spot-a/ad_init.mp4"',
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(3, adA, 3),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init_part2.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(15, i => segName(15 + i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="https://ads.example.net/spot-b/ad_init.mp4"',
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(3, adB, 3),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init_part3.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(15, i => segName(30 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const orig1b = parseRfc8216State(rotatingInitPlaylist);
  const res1b = filter.filterPlaylist(rotatingInitPlaylist, BASE);
  assert.equal(res1b.removedSegments, 6);
  const out1b = parseRfc8216State(res1b.content);
  assert.deepEqual(out1b.mapDeclarations.map(d => d.uri), ['init_part1.mp4', 'init_part2.mp4', 'init_part3.mp4']);
  for (const decl of out1b.mapDeclarations) {
    assert.equal(decl.keyMethod, 'NONE', `${decl.uri} must be declared under METHOD=NONE (plaintext)`);
    assert.equal(decl.keyIv, '', `${decl.uri} must not inherit explicit IV from previous shifted segment`);
  }
  const origKept1b = orig1b.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.deepEqual(
    out1b.segments.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex]),
    origKept1b.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex])
  );

  // 1c) Genuinely encrypted init section (explicit IV #EXT-X-KEY BEFORE #EXT-X-MAP after a METHOD=NONE ad)
  const fixedIv1 = '0x11111111111111111111111111111111';
  const fixedIv2 = '0x22222222222222222222222222222222';
  const encryptedInitPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    `#EXT-X-KEY:METHOD=AES-128,URI="k1.key",IV=${fixedIv1}`,
    '#EXT-X-MAP:URI="enc_init1.mp4"',
    ...makeSegs(15, i => segName(i)),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="https://ads.example.net/spot-a/ad_init.mp4"',
    '#EXT-X-KEY:METHOD=NONE',
    ...makeSegs(3, adA, 3),
    '#EXT-X-DISCONTINUITY',
    `#EXT-X-KEY:METHOD=AES-128,URI="k2.key",IV=${fixedIv2}`,
    '#EXT-X-MAP:URI="enc_init2.mp4"',
    ...makeSegs(15, i => segName(15 + i)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const res1c = filter.filterPlaylist(encryptedInitPlaylist, BASE);
  assert.equal(res1c.removedSegments, 3);
  const out1c = parseRfc8216State(res1c.content);
  assert.deepEqual(
    out1c.mapDeclarations.map(d => [d.uri, d.keyMethod, d.keyUri, d.keyIv]),
    [
      ['enc_init1.mp4', 'AES-128', 'k1.key', fixedIv1],
      ['enc_init2.mp4', 'AES-128', 'k2.key', fixedIv2]
    ]
  );
});

test('v1.10.7 P1-12: pre-roll #EXT-X-MAP is preserved with ordered #EXT-X-KEY and non-duplicated #EXT-X-MEDIA-SEQUENCE, and third-party ad key never leaks', async () => {
  const filter = await loadStandaloneAdFilter();
  const preAd = i => `https://ads.example.net/spot/pre${i}.m4s`;

  // 2a) Pre-roll ad with main #EXT-X-MAP before #EXT-X-KEY (must preserve BOTH in order, never drop MAP or swallow KEY)
  const preMapThenKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MAP:URI="main_init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, i => segName(i)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const orig2a = parseRfc8216State(preMapThenKey);
  const res2a = filter.filterPlaylist(preMapThenKey, BASE);
  assert.equal(res2a.removedSegments, 3);
  const out2a = parseRfc8216State(res2a.content);
  assert.equal(out2a.mediaSequenceTagCount, 1);
  assert.equal(out2a.mediaSequence, 3n);
  assert.equal(out2a.mapDeclarations.length, 1);
  assert.equal(out2a.mapDeclarations[0].uri, 'main_init.mp4');
  assert.equal(out2a.mapDeclarations[0].keyMethod, 'NONE', 'main_init.mp4 appeared before main.key and must stay plaintext');
  assert.ok(
    res2a.content.indexOf('#EXT-X-MAP:URI="main_init.mp4"') < res2a.content.indexOf('#EXT-X-KEY:METHOD=AES-128,URI="main.key"'),
    'pre-roll header MAP must stay before KEY'
  );
  const origKept2a = orig2a.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.deepEqual(
    out2a.segments.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex]),
    origKept2a.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex])
  );

  // 2b) Pre-roll ad with ad-origin #EXT-X-MAP must drop ad_init.mp4
  const preAdMap = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MAP:URI="https://ads.example.net/init/ad_init.mp4"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="main_init.mp4"',
    ...makeSegs(30, i => segName(i)),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const res2b = filter.filterPlaylist(preAdMap, BASE);
  assert.equal(res2b.removedSegments, 3);
  assert.doesNotMatch(res2b.content, /ad_init\.mp4/);
  assert.match(res2b.content, /#EXT-X-MAP:URI="main_init\.mp4"/);

  // 3) Pre-roll #EXT-X-MAP BEFORE #EXT-X-MEDIA-SEQUENCE:N must not swallow MEDIA-SEQUENCE or emit duplicate conflicting tags
  const preMapBeforeSeq = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MAP:URI="main_init.mp4"',
    '#EXT-X-MEDIA-SEQUENCE:42',
    '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(30, i => segName(i)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const orig3 = parseRfc8216State(preMapBeforeSeq);
  const res3 = filter.filterPlaylist(preMapBeforeSeq, BASE);
  assert.equal(res3.removedSegments, 3);
  const out3 = parseRfc8216State(res3.content);
  assert.equal(out3.mediaSequenceTagCount, 1, 'must emit exactly one #EXT-X-MEDIA-SEQUENCE tag');
  assert.equal(out3.mediaSequence, 45n, 'must advance #EXT-X-MEDIA-SEQUENCE from 42 to 45');
  assert.equal(out3.mapDeclarations.length, 1);
  assert.equal(out3.mapDeclarations[0].uri, 'main_init.mp4');
  assert.equal(out3.mapDeclarations[0].keyMethod, 'NONE');
  const origKept3 = orig3.segments.filter(s => !s.uri.includes('ads.example.net'));
  assert.deepEqual(
    out3.segments.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex]),
    origKept3.map(s => [s.uri, s.mapUri, s.method, s.keyUri, s.ivHex])
  );

  // 4) Pre-roll third-party ad key + first kept segment has #EXT-X-PROGRAM-DATE-TIME then inline #EXT-X-KEY:METHOD=NONE
  const thirdPartyPreKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-MAP:URI="main_init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://ad-keys.thirdparty.example/pre-ad.key"',
    ...makeSegs(3, preAd, 4),
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:6.000000,',
    segName(0),
    ...makeSegs(29, i => segName(i + 1)),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const res4 = filter.filterPlaylist(thirdPartyPreKey, BASE);
  assert.equal(res4.removedSegments, 3);
  assert.doesNotMatch(res4.content, /thirdparty\.example|pre-ad\.key/, 'third-party pre-roll ad key must never leak into output');
  assert.match(res4.content, /#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00\.000Z/);
  assert.match(res4.content, /#EXT-X-MAP:URI="main_init\.mp4"/, 'main header MAP must still be kept even when first kept segment overrides KEY');
  const out4 = parseRfc8216State(res4.content);
  assert.equal(out4.segments.length, 30);
  assert.ok(out4.segments.every(s => s.method === 'NONE' && s.mapUri === 'main_init.mp4'));

  // Zero-dependency invariant on js/hls-ad-filter.js
  const src = await readProjectFile('js/hls-ad-filter.js');
  assert.doesNotMatch(src, /\b(?:import|require)\s*\(/);
  assert.doesNotMatch(src, /^\s*import\s+/m);
});

// ---------------------------------------------------------------------------
// 2. P2-17: js/hls-ad-filter.js unwrapProxy preserves external CDN /proxy/ paths
// ---------------------------------------------------------------------------
test('v1.10.7 P2-17: unwrapProxy does not strip external CDN /proxy/ paths or non-http decoded targets', async () => {
  const nodeFilter = await loadStandaloneAdFilter(); // typeof location === 'undefined' (Node/Worker)
  const cdnBase = 'https://video.cdn.example/proxy/ep1/index.m3u8';
  const cdnAd = i => `https://ads.example.net/spot/ad${i}.ts`;

  // 2a) External CDN base & segment URLs carrying /proxy/ in their own path must filter ads cleanly (no Invalid URL)
  const cdnProxyPathPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    ...makeSegs(15, i => `https://video.cdn.example/proxy/ep1/${segName(i, 'ts')}`),
    ...makeSegs(15, i => `/proxy/ep1/${segName(15 + i, 'ts')}`),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, cdnAd, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => segName(30 + i, 'ts')),
    '#EXT-X-ENDLIST'
  ].join('\n');

  const resNode = nodeFilter.filterPlaylist(cdnProxyPathPlaylist, cdnBase);
  assert.equal(resNode.removedSegments, 4, 'external CDN /proxy/ path must not break ad filtering in Node/Worker');
  assert.doesNotMatch(resNode.content, /ads\.example\.net/);

  // 2b) End-to-end through server-api/stream.mjs loadPlaylist (Node environment without global location)
  const loaded = await loadPlaylist(cdnBase, 1080, async () => ({ body: cdnProxyPathPlaylist, url: cdnBase }));
  assert.equal(loaded.adSeconds, 12);
  assert.doesNotMatch(loaded.content, /ads\.example\.net/);
  assert.match(loaded.content, /https:\/\/video\.cdn\.example\/proxy\/ep1\/a1b2c3d4e5f6a7b8000015\.ts/);

  // 2c) Absolute external domain with /proxy/https%3A%2F%2F... is NOT stripped in Node/Worker (typeof location === 'undefined')
  const externalEncodedProxyPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    ...makeSegs(20, i => `https://external-relay.example/proxy/${encodeURIComponent(`https://shard${i % 2}.cdn.example/v/${segName(i, 'ts')}`)}`),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, cdnAd, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => `https://external-relay.example/proxy/${encodeURIComponent(`https://shard${i % 2}.cdn.example/v/${segName(20 + i, 'ts')}`)}`),
    '#EXT-X-ENDLIST'
  ].join('\n');
  // Because external-relay.example/proxy/... is NOT unwrapped, all 40 main segments share dir https://external-relay.example/proxy/
  // and the 4 foreign ads are cleanly removed (if it were unwrapped, shard0/shard1 would split 50/50 < MIN_DIR_SHARE and skip filtering!).
  const resExtRelay = nodeFilter.filterPlaylist(externalEncodedProxyPlaylist, 'https://external-relay.example/proxy/index.m3u8');
  assert.equal(resExtRelay.removedSegments, 4, 'Node/Worker must not strip /proxy/ from absolute external domain URLs');

  // 2d) Relative LibreTV /proxy/<http(s)://...> still unwraps cleanly in Node/Worker
  const relProxyPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    ...makeSegs(20, i => `/proxy/${encodeURIComponent(`https://v.cdn.example/ep1/${segName(i, 'ts')}`)}`),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, i => `/proxy/${encodeURIComponent(cdnAd(i))}`, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => `/proxy/${encodeURIComponent(`https://v.cdn.example/ep1/${segName(20 + i, 'ts')}`)}`),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const resRelProxy = nodeFilter.filterPlaylist(relProxyPlaylist, `/proxy/${encodeURIComponent('https://v.cdn.example/ep1/index.m3u8')}`);
  assert.equal(resRelProxy.removedSegments, 4, 'relative /proxy/https%3A%2F%2F... must still unwrap');
  assert.doesNotMatch(resRelProxy.content, /ads\.example\.net/);

  // 2e) Browser VM (with location.origin, without SourceUtils): unwraps same-origin /proxy/https://... but NOT non-http or cross-origin
  const browserFilter = await loadStandaloneAdFilter({ location: { origin: 'https://tv.example' } });
  const sameOriginProxyPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    ...makeSegs(20, i => `https://tv.example/proxy/${encodeURIComponent(`https://v.cdn.example/ep1/${segName(i, 'ts')}`)}`),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(4, i => `https://tv.example/proxy/${encodeURIComponent(cdnAd(i))}`, 3),
    '#EXT-X-DISCONTINUITY',
    ...makeSegs(20, i => `https://tv.example/proxy/${encodeURIComponent(`https://v.cdn.example/ep1/${segName(20 + i, 'ts')}`)}`),
    '#EXT-X-ENDLIST'
  ].join('\n');
  const resBrowserSame = browserFilter.filterPlaylist(sameOriginProxyPlaylist, `https://tv.example/proxy/${encodeURIComponent('https://v.cdn.example/ep1/index.m3u8')}`);
  assert.equal(resBrowserSame.removedSegments, 4, 'same-origin /proxy/https%3A%2F%2F... must unwrap in browser');

  const resBrowserCdn = browserFilter.filterPlaylist(cdnProxyPathPlaylist, cdnBase);
  assert.equal(resBrowserCdn.removedSegments, 4, 'cross-origin CDN /proxy/ path must remain intact in browser');
});

// ---------------------------------------------------------------------------
// 3. P2-20: functions/_middleware.js forces Cache-Control: no-store on non-HTML 4xx/5xx
// ---------------------------------------------------------------------------
test('v1.10.7 P2-20: CF _middleware.js adds Cache-Control: no-store on non-HTML 4xx/5xx and has zero node:* imports', async () => {
  const middlewareSrc = await readProjectFile('functions/_middleware.js');
  assert.doesNotMatch(middlewareSrc, /from\s+['"]node:/, 'functions/_middleware.js must never import node:*');

  // 3a) Non-HTML paths returning 4xx/5xx from next() must get Cache-Control: no-store (overwriting stale upstream Cache-Control)
  for (const [reqPath, status, contentType, method] of [
    ['/download/missing.apk', 404, 'text/plain; charset=utf-8', 'GET'],
    ['/download/android-update.json', 500, 'application/json; charset=utf-8', 'GET'],
    ['/js/missing.js', 404, 'application/javascript; charset=utf-8', 'GET'],
    ['/css/missing.css', 503, 'text/plain; charset=utf-8', 'GET'],
    ['/VERSION.txt', 502, 'text/plain; charset=utf-8', 'HEAD']
  ]) {
    const res = await cfMiddleware({
      request: new Request(`https://tv.example${reqPath}`, { method }),
      env: {},
      next: async () => new Response(method === 'HEAD' ? null : 'error', {
        status,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=3600'
        }
      })
    });
    assert.equal(res.status, status, `${method} ${reqPath} status`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${method} ${reqPath} (${status}) must force no-store`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    if (method === 'HEAD') assert.equal(res.body, null);
  }

  // 3b) Non-HTML 200 responses keep upstream Cache-Control (must not accidentally force no-store on 200)
  const okJs = await cfMiddleware({
    request: new Request('https://tv.example/js/hls-ad-filter.js'),
    env: {},
    next: async () => new Response('/* ok */', {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=600'
      }
    })
  });
  assert.equal(okJs.status, 200);
  assert.equal(okJs.headers.get('cache-control'), 'public, max-age=600');

  // 3c) Pure static HTML 200/304/404 behavior remains intact
  const staticErr = await cfMiddleware({
    request: new Request('https://tv.example/about.html'),
    env: {},
    next: async () => new Response('<!doctype html><h1>500</h1>', {
      status: 500,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' }
    })
  });
  assert.equal(staticErr.status, 500);
  assert.equal(staticErr.headers.get('cache-control'), 'no-store');
});

// ---------------------------------------------------------------------------
// 4. D-2: server.mjs validates unsupported Content-Encoding (502) & declaredLength > maxBytes (413) BEFORE building zlib decoders
// ---------------------------------------------------------------------------
test('v1.10.7 D-2: server.mjs checks 502/413 before constructing zlib decoder streams and preserves status priority & Keep-Alive', async t => {
  // 4a) Structural ordering guarantee in streamUpstreamResponse
  const serverSrc = await readProjectFile('server.mjs');
  const fnStart = serverSrc.indexOf('function streamUpstreamResponse(');
  const fnEnd = serverSrc.indexOf('\nfunction ', fnStart + 10);
  const fnBody = serverSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 5000);
  const preCheckIdx = fnBody.indexOf('buildDecoderChain(null,');
  const unsupportedIdx = fnBody.indexOf('encodingCheck.unsupported');
  const declared413Idx = fnBody.indexOf('declaredLength > maxBytes');
  const m3u8413Idx = fnBody.indexOf('declaredLength > m3u8MaxBytes');
  const realPipeIdx = fnBody.indexOf('buildDecoderChain(upstreamRes,');
  assert.ok(preCheckIdx !== -1, 'streamUpstreamResponse must pre-check encoding via buildDecoderChain(null, ...)');
  assert.ok(realPipeIdx !== -1, 'streamUpstreamResponse must build real decoder chain for non-HEAD accepted responses');
  assert.ok(preCheckIdx < unsupportedIdx, 'encoding check must precede unsupported 502');
  assert.ok(unsupportedIdx < declared413Idx, '502 unsupported encoding must keep priority over 413 declaredLength');
  assert.ok(declared413Idx < m3u8413Idx, 'general 413 check must precede M3U8 413 check');
  assert.ok(m3u8413Idx < realPipeIdx, 'all 502/413 early rejections must happen before buildDecoderChain(upstreamRes, ...)');

  // Also verify buildDecoderChain(null, ...) allocates zero decoder instances
  const dry = buildDecoderChain(null, 'gzip, br');
  assert.equal(dry.stream, null);
  assert.deepEqual(dry.decoders, []);
  assert.deepEqual(dry.codings, ['gzip', 'br']);
  assert.equal(dry.unsupported, null);

  // 4b) Live E2E test on server.mjs /proxy/
  let upstreamConns = 0;
  let upstreamReqs = 0;
  const upstream = http.createServer((req, res) => {
    upstreamReqs++;
    const pathname = new URL(req.url).pathname;
    if (pathname === '/zstd-huge') {
      // Both unsupported encoding AND Content-Length > maxBytes -> 502 must win over 413
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'zstd',
        'Content-Length': String(999999),
        Connection: 'keep-alive'
      });
      res.end('not-even-read');
      return;
    }
    if (pathname === '/gzip-huge') {
      // Valid Content-Encoding: gzip with declaredLength > maxBytes & non-gzip payload:
      // Must be rejected synchronously as 413 before any zlib stream touches it (never 502 Z_DATA_ERROR!)
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Content-Length': String(999999),
        Connection: 'keep-alive'
      });
      res.end('not-valid-gzip-bytes');
      return;
    }
    if (pathname === '/m3u8-huge') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(2048),
        Connection: 'keep-alive'
      });
      res.end('#EXTM3U\n');
      return;
    }
    if (pathname === '/gzip-probe') {
      const raw = Buffer.alloc(4096);
      for (let i = 0; i < raw.length; i++) raw[i] = (i * 73 + (i >> 3) * 197 + 31) & 0xff;
      const payload = zlib.gzipSync(raw);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Content-Length': String(payload.length),
        Connection: 'keep-alive'
      });
      res.end(payload);
      return;
    }
    if (pathname === '/gzip-ok') {
      const payload = zlib.gzipSync(Buffer.from('hello-gzip-v1107', 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Length': String(payload.length),
        Connection: 'keep-alive'
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.on('connection', () => { upstreamConns++; });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });

  const { port } = await startNodeServer(t, {
    HTTP_PROXY: `http://127.0.0.1:${upstream.address().port}`,
    PROXY_MAX_BYTES: '1024'
  });
  const cookie = await loginCookie(port, 'v1107-test-password');

  // 502 beats 413 when both unsupported Content-Encoding and oversized Content-Length are present
  const r502 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/zstd-huge')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(r502.status, 502);
  assert.equal(r502.headers['cache-control'], 'no-store');
  const connsAfter502 = upstreamConns;

  // Valid gzip + oversized Content-Length returns 413 without triggering zlib error (and destroys dirty socket)
  const r413 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/gzip-huge')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(r413.status, 413);
  assert.equal(r413.headers['cache-control'], 'no-store');
  const connsAfter413 = upstreamConns;
  assert.ok(connsAfter413 > connsAfter502, '502 rejection must destroy incomplete socket rather than reuse it');

  // Uncompressed M3U8 exceeding m3u8MaxBytes returns 413 cleanly (and destroys dirty socket)
  const rM3u8413 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/m3u8-huge')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(rM3u8413.status, 413);
  assert.equal(rM3u8413.headers['cache-control'], 'no-store');
  const connsAfterM3u8413 = upstreamConns;
  assert.ok(connsAfterM3u8413 > connsAfter413, '413 rejection must destroy incomplete socket rather than reuse it');

  // ?probe=1 still truncates at maxBytes (200) instead of returning 413 even when compressed Content-Length > maxBytes
  const rProbe = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/gzip-probe')}?probe=1`,
    headers: { Cookie: cookie, Range: 'bytes=0-1023' }
  });
  assert.equal(rProbe.status, 200);
  assert.equal(rProbe.buffer.length, 1024);

  // Subsequent normal GET + HEAD + GET gzip reuse the same Keep-Alive connection cleanly
  const rGet1 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/gzip-ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(rGet1.status, 200);
  assert.equal(rGet1.body, 'hello-gzip-v1107');
  const connsAfterGet1 = upstreamConns;

  const rHead = await rawHttpRequest({
    port,
    method: 'HEAD',
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/gzip-ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(rHead.status, 200);
  assert.equal(rHead.body, '');
  assert.equal(rHead.headers['content-encoding'], undefined);

  const rGet2 = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://93.184.216.34/gzip-ok')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(rGet2.status, 200);
  assert.equal(rGet2.body, 'hello-gzip-v1107');

  assert.equal(upstreamConns, connsAfterGet1, 'HEAD + GET gzip after GET must reuse existing Keep-Alive socket');
  assert.ok(upstreamReqs >= 7);
});

// ---------------------------------------------------------------------------
// 5. D-1: server-api/node-fetch.mjs shared fetchBinary / fetchText wrapper regression
// ---------------------------------------------------------------------------
test('v1.10.7 D-1: node-fetch.mjs deduplicates fetchBinary/fetchText wrapper while preserving headers, errors, SSRF, and Keep-Alive', async t => {
  const nodeFetchSrc = await readProjectFile('server-api/node-fetch.mjs');
  assert.match(nodeFetchSrc, /async function fetchBufferedUpstream\(/);
  assert.equal(
    (nodeFetchSrc.match(/combineSignal\(timeout,\s*outerSignal\)/g) || []).length,
    1,
    'combineSignal outer wrapper must be defined once in shared helper'
  );

  let connections = 0;
  const seenHeaders = [];
  const mockProxy = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    seenHeaders.push({ pathname: parsed.pathname, headers: { ...req.headers } });
    if (parsed.pathname === '/text-br') {
      const br = zlib.brotliCompressSync(Buffer.from('hello-brotli-中文', 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'br',
        'Content-Length': String(br.length),
        Connection: 'keep-alive'
      });
      res.end(br);
      return;
    }
    if (parsed.pathname === '/bin') {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(bytes.length),
        Connection: 'keep-alive'
      });
      res.end(bytes);
      return;
    }
    if (parsed.pathname === '/status-503') {
      res.writeHead(503, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
      res.end('unavailable');
      return;
    }
    if (parsed.pathname === '/redirect-ssrf') {
      res.writeHead(302, { Location: 'http://127.0.0.1/secret', Connection: 'keep-alive' });
      res.end();
      return;
    }
    if (parsed.pathname === '/oversize') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4096', Connection: 'keep-alive' });
      res.end('x'.repeat(4096));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockProxy.on('connection', () => { connections++; });
  await new Promise(resolve => mockProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { mockProxy.closeAllConnections?.(); mockProxy.close(); });

  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  process.env.HTTP_PROXY = `http://127.0.0.1:${mockProxy.address().port}`;
  process.env.NO_PROXY = '';
  t.after(() => {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
  });

  // 5a) Normal interleaved fetchText + fetchBinary reuse 1 Keep-Alive connection and send exact headers & return shapes
  const textRes = await nodeFetchText('http://93.184.216.34/text-br', {
    timeout: 3000,
    referer: 'https://ref.example/',
    userAgent: 'TestUA/1.0'
  });
  assert.deepEqual(Object.keys(textRes).sort(), ['body', 'url']);
  assert.equal(textRes.body, 'hello-brotli-中文');
  assert.equal(textRes.url, 'http://93.184.216.34/text-br');

  const binRes = await nodeFetchBinary('http://93.184.216.34/bin', {
    timeout: 3000,
    referer: 'https://img-ref.example/',
    userAgent: 'ImgUA/2.0'
  });
  assert.deepEqual(Object.keys(binRes).sort(), ['bytes', 'contentType', 'status', 'url']);
  assert.ok(binRes.bytes instanceof Uint8Array);
  assert.deepEqual([...binRes.bytes], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  assert.equal(binRes.contentType, 'image/png');
  assert.equal(binRes.status, 200);
  assert.equal(binRes.url, 'http://93.184.216.34/bin');

  assert.equal(connections, 1, 'interleaved fetchText and fetchBinary must reuse 1 Keep-Alive socket');

  const textHdrs = seenHeaders.find(item => item.pathname === '/text-br').headers;
  assert.equal(textHdrs['accept-encoding'], 'gzip, deflate, br');
  assert.equal(textHdrs.accept, '*/*');
  assert.equal(textHdrs.referer, 'https://ref.example/');
  assert.equal(textHdrs['user-agent'], 'TestUA/1.0');

  const binHdrs = seenHeaders.find(item => item.pathname === '/bin').headers;
  assert.equal(binHdrs['accept-encoding'], undefined, 'fetchBinary must preserve no Accept-Encoding header');
  assert.equal(binHdrs.accept, 'image/webp,image/jpeg,image/png,*/*');
  assert.equal(binHdrs.referer, 'https://img-ref.example/');
  assert.equal(binHdrs['user-agent'], 'ImgUA/2.0');

  // 5b) Error field parity: status, ssrfBlocked, too_large, AbortError
  for (const [label, fn] of [['fetchText', nodeFetchText], ['fetchBinary', nodeFetchBinary]]) {
    await assert.rejects(
      () => fn('http://93.184.216.34/status-503', { timeout: 3000 }),
      err => err.status === 503 && /HTTP 503/.test(err.message),
      `${label} must preserve err.status`
    );
    await assert.rejects(
      () => fn('http://127.0.0.1/private', { timeout: 3000 }),
      err => err.ssrfBlocked === true && isSsrfError(err),
      `${label} direct SSRF must preserve err.ssrfBlocked`
    );
    await assert.rejects(
      () => fn('http://93.184.216.34/redirect-ssrf', { timeout: 3000 }),
      err => err.ssrfBlocked === true && isSsrfError(err),
      `${label} redirect SSRF must preserve err.ssrfBlocked`
    );
    await assert.rejects(
      () => fn('http://93.184.216.34/oversize', { timeout: 3000, maxBytes: 512 }),
      err => err.code === 'too_large' && /内容过大/.test(err.message),
      `${label} oversize must preserve err.code === 'too_large'`
    );
    const ac = new AbortController();
    ac.abort(new Error('manual-cancel'));
    await assert.rejects(
      () => fn('http://93.184.216.34/bin', { timeout: 3000, signal: ac.signal }),
      err => err.message === 'manual-cancel',
      `${label} pre-aborted signal must propagate abort reason`
    );
  }
});
