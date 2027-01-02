import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { handleApi, ROUTES } from '../server-api/api.mjs';
import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash } from '../server-api/auth.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  KIND_REGIONS,
  clearDoubanCache
} from '../server-api/douban.mjs';
import { M3U8_CONTENT_TYPE } from '../server-api/hls-rewrite.mjs';
import { clearPosterCache } from '../server-api/poster.mjs';
import { DoubanFilter, SITES } from '../server-api/shared.mjs';
import {
  PLAYLIST_HOP_TIMEOUT_MS,
  PLAYLIST_TOTAL_TIMEOUT_MS,
  loadPlaylist
} from '../server-api/stream.mjs';
import { onRequest as cfProxy } from '../functions/proxy/[[path]].js';
import {
  loginCookie,
  rawHttpRequest,
  readProjectFile,
  rootDir,
  startNodeServer as startSharedNodeServer,
  stopNodeServer
} from './helpers/server.mjs';

const API_KEY = 'v11012-test-api-key-0123456789abcdef';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48]);
const PLAYLIST_CN = ['#EXTM3U', '#EXTINF:6,第一集正片', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');
const q = params => `?${new URLSearchParams(params)}`;

function makeVodItem(id, name, extra = {}) {
  return {
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '科幻片',
    vod_pic: 'https://img.source.example/poster/1.jpg',
    vod_play_from: 'm3u8',
    vod_play_url: `HD$https://cdn.example/v${id}/index.m3u8`,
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
  if (contentType.startsWith('image/')) {
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer())
    };
  }
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: /json/.test(contentType) ? JSON.parse(text) : text
  };
}

async function makeCfCookie(password = 'v11012-cf-pw', sessionSecret = 'v11012-cf-secret') {
  const hash = await resolvePasswordHash({ password });
  const token = await createSessionToken(hash, Date.now(), 60_000, sessionSecret);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

async function startNodeServer(t, extraEnv = {}, options = {}) {
  const srv = await startSharedNodeServer({
    PASSWORD: 'v11012-node-password',
    SESSION_SECRET: 'v11012-session-secret-0123456789abcdef',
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
});

// ---------------------------------------------------------------------------
// 1. P2-06: /playlist M3U8_CONTENT_TYPE, Douban metadata/regions/playable pagination, docs.mjs OpenAPI
// ---------------------------------------------------------------------------
test('v1.10.12 P2-06: /playlist uses M3U8_CONTENT_TYPE with charset=utf-8 and docs.mjs declares 400 + Error extra fields', async () => {
  const fetchText = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      return { body: JSON.stringify({ list: [makeVodItem(11, '中文标题片')] }), url };
    }
    return { body: PLAYLIST_CN, url };
  };
  const playlistRes = await callApi('/playlist?id=ffzy:11', { fetchText });
  assert.equal(playlistRes.status, 200);
  assert.equal(playlistRes.headers.get('content-type'), M3U8_CONTENT_TYPE);
  assert.match(playlistRes.headers.get('content-type'), /charset=utf-8/i);
  assert.match(playlistRes.body, /第一集正片/);

  // OpenAPI 3.1 contract: param-free routes include 400 and Error schema includes detail/id/episode_count/latest
  const { status, body: spec } = await callApi('/openapi.json');
  assert.equal(status, 200);
  assert.equal(Object.keys(spec.paths).length, Object.keys(ROUTES).length);

  for (const routePath of ['/api/v1', '/api/v1/guide', '/api/v1/openapi.json', '/api/v1/filters']) {
    assert.ok(spec.paths[routePath].get.responses['400'], `${routePath} must declare 400 in OpenAPI`);
  }
  // Confirm runtime actually returns 400 unknown_parameter on param-free routes
  for (const pathWithJunk of ['/?unexpected=1', '/guide?unexpected=1', '/openapi.json?unexpected=1']) {
    const bad = await callApi(pathWithJunk);
    assert.equal(bad.status, 400, pathWithJunk);
    assert.equal(bad.body.error.code, 'unknown_parameter', pathWithJunk);
  }

  const errProps = spec.components.schemas.Error.properties.error.properties;
  assert.deepEqual(errProps.detail, { type: 'string' });
  assert.deepEqual(errProps.id, { type: 'string' });
  assert.deepEqual(errProps.episode_count, { type: 'integer' });
  assert.deepEqual(errProps.latest, { type: ['string', 'null'] });
});

test('v1.10.12 P2-06: Douban getSimilar preserves kind, KIND_REGIONS.纪录片 uses movie regions, getSubjectInfo falls back to base.actors', async () => {
  // 1a) KIND_REGIONS.纪录片 aligns with movie endpoint regions (no TV-only 国外)
  assert.deepEqual(KIND_REGIONS.纪录片, DoubanFilter.REGIONS.movie);
  assert.equal(KIND_REGIONS.纪录片.includes('国外'), false);

  const filtersDoc = await callApi(`/filters${q({ kind: '纪录片' })}`);
  assert.equal(filtersDoc.status, 200);
  assert.deepEqual(filtersDoc.body.kinds[0].regions, DoubanFilter.REGIONS.movie);

  const badDocRegion = await callApi(`/browse${q({ kind: '纪录片', region: '国外' })}`);
  assert.equal(badDocRegion.status, 400);
  assert.equal(badDocRegion.body.error.code, 'invalid_parameter');

  let docBrowseUrl = '';
  const okDocRegion = await callApi(`/browse${q({ kind: '纪录片', region: '英国' })}`, {
    fetchText: async url => {
      docBrowseUrl = url;
      return { body: JSON.stringify({ total: 0, items: [] }), url };
    }
  });
  assert.equal(okDocRegion.status, 200);
  assert.match(docBrowseUrl, /\/movie\/recommend\?/);

  // 1b) getSimilar by title infers 纪录片 / 动漫 / 综艺 via inferDoubanKind
  const subjectCatalog = {
    地球脉动: {
      target_type: 'movie',
      target: {
        id: '1871906',
        type: 'movie',
        title: '地球脉动',
        year: '2006',
        card_subtitle: '2006 / 英国 / 纪录片 / 阿拉斯泰尔·福瑟吉尔 / 大卫·爱登堡',
        cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg'
      }
    },
    鬼灭之刃: {
      target_type: 'tv',
      target: {
        id: '30210221',
        type: 'tv',
        title: '鬼灭之刃',
        year: '2019',
        card_subtitle: '2019 / 日本 / 动画 奇幻 / 外崎春雄 / 花江夏树',
        cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg'
      }
    },
    向往的生活: {
      target_type: 'tv',
      target: {
        id: '26925317',
        type: 'tv',
        title: '向往的生活',
        year: '2017',
        card_subtitle: '2017 / 中国大陆 / 真人秀 / 王征宇 / 黄磊 何炅',
        cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p3.jpg'
      }
    }
  };

  const similarFetch = async url => {
    if (url.includes('/search/movie')) {
      const title = new URL(url).searchParams.get('q');
      const entry = subjectCatalog[title];
      return { body: JSON.stringify({ items: entry ? [entry] : [] }), url };
    }
    if (url.includes('/recommendations')) {
      return { body: JSON.stringify([]), url };
    }
    throw new Error(`unexpected ${url}`);
  };

  for (const [title, expectedKind] of [['地球脉动', '纪录片'], ['鬼灭之刃', '动漫'], ['向往的生活', '综艺']]) {
    const res = await callApi(`/similar${q({ title })}`, { fetchText: similarFetch });
    assert.equal(res.status, 200, title);
    assert.equal(res.body.source.kind, expectedKind, `getSimilar(${title}) must preserve kind=${expectedKind}`);
  }

  // 1c) getSubjectInfo falls back to base.actors (parsed from card_subtitle) when data.actors is missing/empty
  const infoFallback = await callApi('/info?douban_id=1292052', {
    fetchText: async url => ({
      body: JSON.stringify({
        id: '1292052',
        type: 'movie',
        title: '卡片演员回退片',
        year: '1994',
        card_subtitle: '1994 / 美国 / 剧情 / 弗兰克·德拉邦特 / 蒂姆·罗宾斯 摩根·弗里曼',
        actors: [],
        rating: { value: 9.7, count: 100000 }
      }),
      url
    })
  });
  assert.equal(infoFallback.status, 200);
  assert.deepEqual(infoFallback.body.actors, ['蒂姆·罗宾斯', '摩根·弗里曼']);

  // When data.actors is populated, it still returns up to 12 detail actors
  clearDoubanCache();
  const infoDetail = await callApi('/info?douban_id=1292053', {
    fetchText: async url => ({
      body: JSON.stringify({
        id: '1292053',
        type: 'movie',
        title: '完整演员表片',
        year: '2024',
        card_subtitle: '2024 / 中国大陆 / 剧情 / 导演 / 甲 乙',
        actors: Array.from({ length: 14 }, (_, i) => ({ name: `演员${i + 1}` })),
        rating: { value: 8.5, count: 5000 }
      }),
      url
    })
  });
  assert.equal(infoDetail.status, 200);
  assert.equal(infoDetail.body.actors.length, 12);
  assert.equal(infoDetail.body.actors[0], '演员1');
  assert.equal(infoDetail.body.actors[11], '演员12');
});

test('v1.10.12 P2-06: /browse playable=1 fractional rating band deduplicates across pages without breaking early stop', async () => {
  // Page 0 has lower ratings (8.5/8.6), page 1 has higher ratings (8.8/8.7).
  // Previously re-sorting matched across dynamically expanded pages caused page=2 to repeat page=1 items!
  const doubanPages = {
    0: [
      { id: '71001', type: 'movie', title: '可播低档甲', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.5, count: 1000 } },
      { id: '71002', type: 'movie', title: '可播低档乙', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.6, count: 2000 } },
      { id: '71003', type: 'movie', title: '可播低档丙', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.5, count: 3000 } }
    ],
    3: [
      { id: '71004', type: 'movie', title: '可播高档甲', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.8, count: 5000 } },
      { id: '71005', type: 'movie', title: '可播高档乙', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.7, count: 4000 } },
      { id: '71006', type: 'movie', title: '可播高档丙', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.8, count: 6000 } }
    ]
  };

  let doubanCalls = 0;
  const fetchText = async url => {
    if (url.includes('m.douban.com')) {
      doubanCalls++;
      const start = Number(new URL(url).searchParams.get('start') || 0);
      return { body: JSON.stringify({ total: 6, items: doubanPages[start] || [] }), url };
    }
    const wd = new URL(url).searchParams.get('wd') || '';
    return { body: JSON.stringify({ list: [makeVodItem(1, wd, { vod_year: '2024' })] }), url };
  };

  const p1 = await callApi('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&playable=1&limit=2&page=1', { fetchText });
  assert.equal(p1.status, 200);
  assert.equal(doubanCalls, 1, 'page=1 must stop after first Douban page once targetCount=3 playable items are met');
  // Within page 0 batch, highest rated (8.6) comes first
  assert.deepEqual(p1.body.results.map(r => r.douban_id), ['71002', '71003']);

  const p2 = await callApi('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&playable=1&limit=2&page=2', { fetchText });
  assert.equal(p2.status, 200);
  assert.equal(p2.body.results.length, 2);

  const p3 = await callApi('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&playable=1&limit=2&page=3', { fetchText });
  assert.equal(p3.status, 200);
  assert.equal(p3.body.results.length, 2);

  const allIds = [...p1.body.results, ...p2.body.results, ...p3.body.results].map(r => r.douban_id);
  assert.equal(new Set(allIds).size, 6, `pages 1-3 must contain 6 distinct items with zero cross-page duplicates, got ${allIds.join(',')}`);
  assert.deepEqual(allIds, ['71002', '71003', '71001', '71006', '71004', '71005']);
});

// ---------------------------------------------------------------------------
// 2. UX-1: loadPlaylist 5s total budget, firstPlayable 6s cap / early degrade, explicit id direct MP4 fast path
// ---------------------------------------------------------------------------
test('v1.10.12 UX-1: loadPlaylist enforces 5s total budget across hops and normalizes budget abort to TimeoutError', async () => {
  assert.equal(PLAYLIST_HOP_TIMEOUT_MS, 4000);
  assert.equal(PLAYLIST_TOTAL_TIMEOUT_MS, 5000);

  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nsub/index.m3u8\n';
  const seenTimeouts = [];
  let secondHopAborted = false;

  const startedAt = Date.now();
  await assert.rejects(
    loadPlaylist(
      'https://cdn.example/master.m3u8',
      720,
      async (url, { timeout, signal }) => {
        seenTimeouts.push(timeout);
        if (url.endsWith('master.m3u8')) {
          await new Promise(resolve => setTimeout(resolve, 60));
          return { body: master, url };
        }
        return new Promise((_resolve, reject) => {
          const guard = setTimeout(() => reject(new Error('budget did not abort')), 2000);
          signal?.addEventListener('abort', () => {
            clearTimeout(guard);
            secondHopAborted = true;
            reject(new Error('generic transport abort'));
          }, { once: true });
        });
      },
      undefined,
      { totalTimeoutMs: 140 }
    ),
    err => err?.name === 'TimeoutError'
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(secondHopAborted, true, 'total budget must abort stalled nested playlist hop');
  assert.equal(seenTimeouts.length, 2);
  assert.ok(seenTimeouts[1] < seenTimeouts[0], `second hop timeout (${seenTimeouts[1]}ms) must be clamped to remaining budget (< ${seenTimeouts[0]}ms)`);
  assert.ok(elapsed < 1000, `budgeted playlist probe must finish promptly, took ${elapsed}ms`);
});

test('v1.10.12 UX-1: firstPlayable degrades early when batch 1 all time out and honors 6s cap before batch 2', async () => {
  const codes = ['ysgc', 'ffzy', 'bfzy', 'jszy', 'wujin', 'lzi'];
  catalog.useSources(codes, []);

  // Part A: All 4 lines in batch 1 fail with TimeoutError -> batch 2 (wujin, lzi) must NOT be probed
  const probedUrlsA = [];
  const fetchTimeoutBatch = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      const idx = codes.indexOf(source) + 1;
      return { body: JSON.stringify({ list: [makeVodItem(idx, '全超时测试片', { vod_play_url: `HD$https://cdn.example/line${idx}/index.m3u8` })] }), url };
    }
    probedUrlsA.push(url);
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  const degraded = await callApi(`/play${q({ title: '全超时测试片' })}`, { fetchText: fetchTimeoutBatch });
  assert.equal(degraded.status, 200);
  assert.equal(degraded.body.stream.verified, false);
  assert.equal(degraded.body.id, 'ysgc:1');
  assert.equal(probedUrlsA.length, 4, 'must degrade after batch 1 all-timeout without probing batch 2');
  assert.ok(!probedUrlsA.some(u => u.includes('/line5/') || u.includes('/line6/')));

  // Part B: Batch 1 fails with non-timeout HTTP 403 while elapsed time crosses 6s budget -> batch 2 skipped cleanly
  catalog.clearCache();
  const origNow = Date.now;
  let fakeNow = origNow();
  const probedUrlsB = [];
  Date.now = () => fakeNow;
  try {
    const fetchBudgetCap = async url => {
      const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
      if (source) {
        const idx = codes.indexOf(source) + 1;
        return { body: JSON.stringify({ list: [makeVodItem(idx, '预算耗尽片', { vod_play_url: `HD$https://cdn.example/cap${idx}/index.m3u8` })] }), url };
      }
      probedUrlsB.push(url);
      fakeNow += 6100;
      throw new Error('HTTP 502');
    };
    const capped = await callApi(`/play${q({ title: '预算耗尽片' })}`, { fetchText: fetchBudgetCap });
    assert.equal(capped.status, 200);
    assert.equal(capped.body.stream.verified, false);
    assert.equal(probedUrlsB.length, 4, 'once 6s total budget is exhausted after batch 1, batch 2 must not start');
  } finally {
    Date.now = origNow;
  }
});

test('v1.10.12 UX-1: explicit id with direct .mp4 uses fast path without cross-site search while switch_line_path still switches', async () => {
  catalog.useSources(['ysgc', 'ffzy'], []);
  const mp4Item = makeVodItem(301, '直链电影', {
    vod_play_from: 'mp4',
    vod_play_url: '第1集$https://cdn.example/direct/ep1.mp4#第2集$https://cdn.example/direct/ep2.mp4'
  });
  const hlsAltItem = makeVodItem(302, '直链电影', {
    vod_play_from: 'm3u8',
    vod_play_url: '第1集$https://cdn.example/hls/ep1.m3u8#第2集$https://cdn.example/hls/ep2.m3u8'
  });

  const calls = [];
  const fetchText = async url => {
    calls.push(url);
    if (url.startsWith(`${SITES.ysgc.api}?`)) {
      return { body: JSON.stringify({ list: [mp4Item] }), url };
    }
    if (url.startsWith(`${SITES.ffzy.api}?`)) {
      return { body: JSON.stringify({ list: [hlsAltItem] }), url };
    }
    if (url.endsWith('.m3u8')) {
      return { body: PLAYLIST_CN, url };
    }
    throw new Error(`unexpected direct media fetch: ${url}`);
  };

  // Explicit id request must return immediately without querying wd= across other sites or fetching .mp4
  const fast = await callApi('/play?id=ysgc:301&index=2', { fetchText });
  assert.equal(fast.status, 200);
  assert.equal(fast.body.id, 'ysgc:301');
  assert.equal(fast.body.episode.index, 2);
  assert.equal(fast.body.stream.type, 'file');
  assert.equal(fast.body.stream.verified, false);
  assert.equal(fast.body.stream.playlist_path, null);
  assert.equal(fast.body.stream.direct_url, 'https://cdn.example/direct/ep2.mp4');
  assert.equal(calls.filter(u => u.includes('wd=')).length, 0, 'explicit id direct .mp4 must NOT trigger cross-site wd= search');
  assert.equal(calls.length, 1, 'should only fetch ids=301 from ysgc');

  // Following switch_line_path (exclude contains ysgc:301) still searches alternative lines and switches to ffzy:302
  const switched = await callApi(fast.body.switch_line_path.replace('/api/v1', ''), { fetchText });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.id, 'ffzy:302');
  assert.equal(switched.body.episode.index, 2);
  assert.equal(switched.body.stream.type, 'hls');
  assert.equal(switched.body.stream.verified, true);
});

// ---------------------------------------------------------------------------
// 3. UX-4: CF proxy 4xx pass-through + transient 502/503/504 single retry & Node static binary Range
// ---------------------------------------------------------------------------
test('v1.10.12 UX-4: CF proxy passes through non-401/407 4xx with no-store/security headers and retries GET/HEAD 502/503/504 once', async t => {
  const cfCookie = await makeCfCookie();
  const env = { PASSWORD: 'v11012-cf-pw', SESSION_SECRET: 'v11012-cf-secret' };
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  // 3a) Non-401/407 4xx pass-through (404 HTML neutralized, 416 preserves Content-Range, 403/410/429) + zero retries + no KV write
  const kvWrites = [];
  const mockKv = {
    get: async () => null,
    put: async (k, v) => { kvWrites.push({ k, v }); }
  };

  for (const [status, extraHeaders, bodyText] of [
    [404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'Set-Cookie': 'bad=1', 'Access-Control-Allow-Origin': '*' }, '<h1>Gone</h1>'],
    [416, { 'Content-Type': 'text/plain', 'Content-Range': 'bytes */1024' }, 'Range Not Satisfiable'],
    [403, { 'Content-Type': 'text/plain' }, 'Hotlink Denied'],
    [410, { 'Content-Type': 'application/vnd.apple.mpegurl' }, 'Removed']
  ]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(bodyText, { status, headers: extraHeaders });
    };
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/err-${status}`)}`, {
        headers: { Cookie: cfCookie }
      }),
      env: { ...env, LIBRETV_PROXY_KV: mockKv }
    });
    assert.equal(res.status, status, `CF proxy must pass through upstream ${status}`);
    assert.equal(calls, 1, `upstream ${status} must never be retried`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    if (status === 404) {
      assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8', 'HTML 404 must be neutralized to text/plain');
    }
    if (status === 416) {
      assert.equal(res.headers.get('content-range'), 'bytes */1024');
    }
    assert.equal(await res.text(), bodyText);

    // HEAD 4xx pass-through returns empty body
    const headRes = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/err-${status}`)}`, {
        method: 'HEAD',
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(headRes.status, status);
    assert.equal(headRes.headers.get('cache-control'), 'no-store');
    assert.equal(await headRes.text(), '');
  }
  assert.equal(kvWrites.length, 0, '4xx responses must never be cached in KV');

  // 3b) 401 and 407 still map to 502 with zero retries
  for (const authStatus of [401, 407]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response('auth required', { status: authStatus, headers: { 'WWW-Authenticate': 'Basic' } });
    };
    const res = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/auth-${authStatus}`)}`, {
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(res.status, 502);
    assert.equal(calls, 1);
    assert.equal(res.headers.get('www-authenticate'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // 3c) Transient 502/503/504 retries once on GET & HEAD with short backoff, cancelling attempt 1 body
  for (const transientStatus of [502, 503, 504]) {
    let calls = 0;
    let firstCancelled = false;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) {
        const stream = new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('retry me')); },
          cancel() { firstCancelled = true; }
        });
        return new Response(stream, { status: transientStatus });
      }
      return new Response('recovered-ok', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    };
    const started = Date.now();
    const ok = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent(`https://cdn.example/transient-${transientStatus}`)}`, {
        headers: { Cookie: cfCookie }
      }),
      env
    });
    const elapsed = Date.now() - started;
    assert.equal(ok.status, 200, `GET must recover from single ${transientStatus}`);
    assert.equal(await ok.text(), 'recovered-ok');
    assert.equal(calls, 2);
    assert.equal(firstCancelled, true, `first ${transientStatus} body must be cancelled before retry`);
    assert.ok(elapsed >= 120, `expected short backoff before retry, got ${elapsed}ms`);
  }

  // HEAD also retries once on 503
  {
    let calls = 0;
    globalThis.fetch = async (_url, opts) => {
      calls++;
      assert.equal(opts.method, 'HEAD');
      if (calls === 1) return new Response(null, { status: 503 });
      return new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4096' } });
    };
    const headOk = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/head-503.mp4')}`, {
        method: 'HEAD',
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(headOk.status, 200);
    assert.equal(calls, 2);
    assert.equal(headOk.headers.get('content-length'), '4096');
  }

  // Persistent 503 stops after 1 retry (2 total attempts) and returns 502; 500 does not retry (1 attempt)
  {
    let calls503 = 0;
    globalThis.fetch = async () => { calls503++; return new Response('down', { status: 503 }); };
    const fail502 = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/always-503')}`, {
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(fail502.status, 502);
    assert.equal(calls503, 2, 'must attempt at most 1 retry (2 total calls)');

    let calls500 = 0;
    globalThis.fetch = async () => { calls500++; return new Response('boom', { status: 500 }); };
    const fail500 = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/always-500')}`, {
        headers: { Cookie: cfCookie }
      }),
      env
    });
    assert.equal(fail500.status, 502);
    assert.equal(calls500, 1, 'HTTP 500 must not retry');
  }

  // Client abort during backoff cancels retry cleanly without issuing attempt 2
  {
    const ac = new AbortController();
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      setTimeout(() => ac.abort(new Error('client gone')), 20);
      return new Response('temp', { status: 503 });
    };
    const abortedRes = await cfProxy({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/abort-backoff')}`, {
        headers: { Cookie: cfCookie },
        signal: ac.signal
      }),
      env
    });
    assert.equal(abortedRes.status, 502);
    assert.equal(calls, 1, 'must not issue retry attempt after client signal aborts during backoff');
  }
});

test('v1.10.12 UX-4: server.mjs serveStaticFile supports single-range 206/416 and Accept-Ranges: bytes on static APK', async t => {
  const apkBytes = await readFile(path.join(rootDir, 'download', 'LibreTV.apk'));
  const totalSize = apkBytes.length;
  assert.ok(totalSize > 10_000, 'download/LibreTV.apk must exist and be non-trivial');

  // 3d) Normal server mode
  {
    const { port } = await startNodeServer(t);

    // Full GET & HEAD advertise Accept-Ranges: bytes
    const headFull = await rawHttpRequest({ port, method: 'HEAD', path: '/download/LibreTV.apk' });
    assert.equal(headFull.status, 200);
    assert.equal(headFull.headers['accept-ranges'], 'bytes');
    assert.equal(headFull.headers['content-length'], String(totalSize));
    assert.equal(headFull.buffer.length, 0);

    // Closed range bytes=0-1023
    const firstChunk = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-1023', 'Accept-Encoding': 'gzip, br' }
    });
    assert.equal(firstChunk.status, 206);
    assert.equal(firstChunk.headers['accept-ranges'], 'bytes');
    assert.equal(firstChunk.headers['content-encoding'], undefined);
    assert.equal(firstChunk.headers['content-range'], `bytes 0-1023/${totalSize}`);
    assert.equal(firstChunk.headers['content-length'], '1024');
    assert.deepEqual(firstChunk.buffer, apkBytes.subarray(0, 1024));

    // HEAD with Range returns 206 + Content-Range + Content-Length without body
    const headRange = await rawHttpRequest({
      port,
      method: 'HEAD',
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-1023' }
    });
    assert.equal(headRange.status, 206);
    assert.equal(headRange.headers['content-range'], `bytes 0-1023/${totalSize}`);
    assert.equal(headRange.headers['content-length'], '1024');
    assert.equal(headRange.buffer.length, 0);

    // Open-ended resume range bytes=100000-
    const resumeOffset = totalSize - 4096;
    const resumed = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: `bytes=${resumeOffset}-` }
    });
    assert.equal(resumed.status, 206);
    assert.equal(resumed.headers['content-range'], `bytes ${resumeOffset}-${totalSize - 1}/${totalSize}`);
    assert.equal(resumed.headers['content-length'], '4096');
    assert.deepEqual(resumed.buffer, apkBytes.subarray(resumeOffset));

    // Clamped upper bound bytes=(totalSize-100)-9999999
    const clamped = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: `bytes=${totalSize - 100}-9999999` }
    });
    assert.equal(clamped.status, 206);
    assert.equal(clamped.headers['content-range'], `bytes ${totalSize - 100}-${totalSize - 1}/${totalSize}`);
    assert.deepEqual(clamped.buffer, apkBytes.subarray(totalSize - 100));

    // Suffix range bytes=-256
    const suffix = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=-256' }
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers['content-range'], `bytes ${totalSize - 256}-${totalSize - 1}/${totalSize}`);
    assert.deepEqual(suffix.buffer, apkBytes.subarray(totalSize - 256));

    // If-Range matching ETag / Last-Modified -> 206; mismatched If-Range -> 200 full file
    const ifRangeMatch = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-15', 'If-Range': headFull.headers.etag }
    });
    assert.equal(ifRangeMatch.status, 206);
    assert.equal(ifRangeMatch.buffer.length, 16);

    const ifRangeMismatch = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-15', 'If-Range': 'W/"stale-etag"' }
    });
    assert.equal(ifRangeMismatch.status, 200);
    assert.equal(ifRangeMismatch.buffer.length, totalSize);

    // Multi-range falls back to full 200 per RFC 9110
    const multiRange = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-9, 20-29' }
    });
    assert.equal(multiRange.status, 200);
    assert.equal(multiRange.buffer.length, totalSize);

    // Unsatisfiable ranges -> 416 + Content-Range: bytes */<total> + no-store
    for (const badRange of [`bytes=${totalSize}-`, `bytes=${totalSize + 100}-${totalSize + 200}`, 'bytes=500-100', 'bytes=-0']) {
      const r416 = await rawHttpRequest({
        port,
        path: '/download/LibreTV.apk',
        headers: { Range: badRange }
      });
      assert.equal(r416.status, 416, `Range=${badRange} must return 416`);
      assert.equal(r416.headers['accept-ranges'], 'bytes');
      assert.equal(r416.headers['content-range'], `bytes */${totalSize}`);
      assert.equal(r416.headers['cache-control'], 'no-store');
      assert.equal(r416.buffer.length, 0);
    }

    // Compressed text asset still serves 200 compressed without advertising Accept-Ranges
    const compressedJs = await rawHttpRequest({
      port,
      path: '/libs/hls.min.js',
      headers: { 'Accept-Encoding': 'br', Range: 'bytes=0-99' }
    });
    assert.equal(compressedJs.status, 200);
    assert.equal(compressedJs.headers['content-encoding'], 'br');
    assert.equal(compressedJs.headers['accept-ranges'], undefined);
  }

  // 3e) STEALTH_MODE=1: unauthenticated Range -> 404 no-store; authenticated Range -> 206 private, no-store
  {
    const { port } = await startNodeServer(t, { STEALTH_MODE: '1' });
    const unauthRange = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Range: 'bytes=0-63' }
    });
    assert.equal(unauthRange.status, 404);
    assert.equal(unauthRange.headers['cache-control'], 'no-store');

    const cookie = await loginCookie(port, 'v11012-node-password');
    const authRange = await rawHttpRequest({
      port,
      path: '/download/LibreTV.apk',
      headers: { Cookie: cookie, Range: 'bytes=0-63' }
    });
    assert.equal(authRange.status, 206);
    assert.equal(authRange.headers['cache-control'], 'private, no-store');
    assert.equal(authRange.headers['content-range'], `bytes 0-63/${totalSize}`);
    assert.deepEqual(authRange.buffer, apkBytes.subarray(0, 64));
  }
});

// ---------------------------------------------------------------------------
// 4. UX-5 & Simplification: poster.mjs Promise.any race + douban.mjs fetchSubjectSuggestFailOpen via fetchDoubanJson
// ---------------------------------------------------------------------------
test('v1.10.12 UX-5: poster.mjs races 2 source candidates via Promise.any, aborts loser, and preserves Douban fallback budget', async () => {
  // 4a) Slow candidate 1 + fast candidate 2 -> candidate 2 wins immediately and aborts candidate 1
  catalog.rememberItemPosters('ysgc:501', {
    urls: ['https://slow.source.example/501.jpg', 'https://fast.source.example/501.jpg'],
    title: '竞速海报片',
    year: '2024',
    kind: '电影'
  });

  let slowAborted = false;
  const startedUrls = [];
  const started = Date.now();
  const raceRes = await callApi('/poster?id=ysgc:501', {
    fetchBinary: async (url, { signal }) => {
      startedUrls.push(url);
      if (url.includes('slow.source.example')) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            slowAborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      return { bytes: JPEG, contentType: 'image/jpeg', status: 200, url };
    }
  });
  const raceMs = Date.now() - started;
  assert.equal(raceRes.status, 200);
  assert.equal(raceRes.headers.get('x-poster-source'), 'source');
  assert.deepEqual(raceRes.bytes, JPEG);
  assert.equal(startedUrls.length, 2, 'both source candidates must be started concurrently');
  assert.equal(slowAborted, true, 'losing source candidate must be aborted as soon as winner resolves');
  assert.ok(raceMs < 500, `fast candidate should resolve immediately, took ${raceMs}ms`);

  // 4b) Both candidates launched concurrently with <=2200ms timeout so Douban fallback retains full ~3.8s budget
  clearPosterCache();
  catalog.rememberItemPosters('ysgc:502', {
    urls: ['https://dead-a.source.example/502.jpg', 'https://dead-b.source.example/502.jpg'],
    title: '双挂兜底片',
    year: '2024',
    kind: '电影'
  });

  let concurrentActive = 0;
  let maxConcurrent = 0;
  const sourceTimeouts = [];
  const fallbackRes = await callApi('/poster?id=ysgc:502', {
    fetchText: async url => {
      if (url.includes('/search/movie')) {
        return {
          body: JSON.stringify({
            items: [{
              target_type: 'movie',
              target: {
                id: '35999999',
                type: 'movie',
                title: '双挂兜底片',
                year: '2024',
                cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p999.jpg'
              }
            }]
          }),
          url
        };
      }
      throw new Error(`unexpected ${url}`);
    },
    fetchBinary: async (url, { timeout }) => {
      if (url.includes('.source.example')) {
        sourceTimeouts.push(timeout);
        concurrentActive++;
        maxConcurrent = Math.max(maxConcurrent, concurrentActive);
        await new Promise(resolve => setTimeout(resolve, 40));
        concurrentActive--;
        throw new Error('source dead');
      }
      return { bytes: PNG, contentType: 'image/png', status: 200, url };
    }
  });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get('x-poster-source'), 'douban_fallback');
  assert.deepEqual(fallbackRes.bytes, PNG);
  assert.equal(maxConcurrent, 2, '2 source candidates must run in parallel rather than serially');
  assert.ok(sourceTimeouts.every(ms => ms <= 2200), `each candidate timeout must stay <=2200ms, got ${sourceTimeouts}`);
});

test('v1.10.12 UX-5: fetchSubjectSuggestFailOpen reuses fetchDoubanJson for 10min cache, in-flight coalescing, and uncached empty []', async () => {
  const doubanSrc = await readProjectFile('server-api/douban.mjs');
  const fnStart = doubanSrc.indexOf('async function fetchSubjectSuggestFailOpen(');
  const fnEnd = doubanSrc.indexOf('\nfunction ', fnStart + 10);
  const fnBody = doubanSrc.slice(fnStart, fnEnd);
  assert.match(fnBody, /\bfetchDoubanJson\(/, 'fetchSubjectSuggestFailOpen must delegate to fetchDoubanJson');
  assert.doesNotMatch(fnBody, /\bJSON\.parse\(/, 'fetchSubjectSuggestFailOpen must not duplicate JSON.parse');

  // 4c) Concurrent calls coalesce into 1 subject_suggest request and cache non-empty results across repeats
  let suggestCalls = 0;
  let releaseSuggest;
  const suggestReady = new Promise(resolve => { releaseSuggest = resolve; });

  const makePeopleFetch = (suggestMode = 'nonempty') => async url => {
    if (url.includes('subject_suggest')) {
      suggestCalls++;
      if (suggestMode === 'coalesce') {
        await suggestReady;
      }
      if (suggestMode === 'empty') {
        return { body: '[]', url };
      }
      return {
        body: JSON.stringify([{ type: 'celebrity', id: '1054439', title: '宫崎骏', sub_title: 'Hayao Miyazaki' }]),
        url
      };
    }
    if (url.includes('/search/movie')) {
      return { body: JSON.stringify({ items: [] }), url };
    }
    if (url.includes('/celebrity/1054439/works')) {
      return {
        body: JSON.stringify({
          start: 0,
          count: 50,
          total: 1,
          works: [{
            roles: ['导演'],
            work: { id: '1291561', type: 'movie', title: '千与千寻', year: '2001', genres: ['动画'], rating: { value: 9.4, count: 2500000 } }
          }]
        }),
        url
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  const coalesceFetch = makePeopleFetch('coalesce');
  const p1 = callApi(`/people${q({ name: '宫崎骏' })}`, { fetchText: coalesceFetch });
  const p2 = callApi(`/people${q({ name: '宫崎骏' })}`, { fetchText: coalesceFetch });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(suggestCalls, 1, 'concurrent /people requests must coalesce subject_suggest via fetchDoubanJson');
  releaseSuggest();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.person.id, '1054439');

  // Repeat call hits 10min doubanJsonCache with 0 extra subject_suggest requests
  const r3 = await callApi(`/people${q({ name: '宫崎骏' })}`, { fetchText: coalesceFetch });
  assert.equal(r3.status, 200);
  assert.equal(suggestCalls, 1, 'cached non-empty subject_suggest must not hit upstream again');

  // Empty array [] from subject_suggest must NOT be cached
  clearDoubanCache();
  suggestCalls = 0;
  const emptyFetch = makePeopleFetch('empty');
  const e1 = await callApi(`/people${q({ name: '空联想影人' })}`, { fetchText: emptyFetch });
  const e2 = await callApi(`/people${q({ name: '空联想影人' })}`, { fetchText: emptyFetch });
  assert.equal(e1.status, 404);
  assert.equal(e2.status, 404);
  assert.equal(suggestCalls, 2, 'empty [] subject_suggest must never be cached');
});

// ---------------------------------------------------------------------------
// 5. Workers boundary guard: zero node:* imports across all modified Workers-shared files
// ---------------------------------------------------------------------------
test('v1.10.12 boundary guard: zero node:* imports across all modified shared server-api/* and functions/proxy/*', async () => {
  for (const rel of [
    'server-api/api.mjs',
    'server-api/douban.mjs',
    'server-api/poster.mjs',
    'server-api/stream.mjs',
    'server-api/docs.mjs',
    'functions/proxy/[[path]].js'
  ]) {
    const src = await readProjectFile(rel);
    assert.doesNotMatch(src, /from\s+['"]node:|import\s*\(\s*['"]node:/, `${rel} must never import node:*`);
  }
});
