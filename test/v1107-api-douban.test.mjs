import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { handleApi, ROUTES } from '../server-api/api.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  clearDoubanCache,
  resolveDoubanSubjectByTitleYear
} from '../server-api/douban.mjs';
import {
  readBodyTextWithLimit,
  readResponseBytesWithLimit,
  readResponseTextWithLimit
} from '../server-api/http-utils.mjs';
import { clearPosterCache, loadPoster } from '../server-api/poster.mjs';
import { fetchWebBinary } from '../server-api/web-fetch.mjs';
import { SITES } from '../server-api/shared.mjs';

const KEY = 'v1107-test-key-0123456789';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const PLAYLIST = ['#EXTM3U', '#EXTINF:6,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');
const q = params => `?${new URLSearchParams(params)}`;

function makeHttpError(status, message = `HTTP ${status}`, extra = null) {
  return Object.assign(new Error(message), { status, ...(extra || {}) });
}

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

async function call(path, {
  fetchText = async () => { throw new Error('unexpected fetchText'); },
  fetchBinary = async () => { throw new Error('unexpected fetchBinary'); },
  headers = { authorization: `Bearer ${KEY}` },
  signal
} = {}) {
  const req = new Request(`https://site.example/api/v1${path}`, {
    headers,
    ...(signal ? { signal } : {})
  });
  const response = await handleApi(req, {
    apiKey: KEY,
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

test.beforeEach(() => {
  catalog.clearCache();
  catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES);
  clearDoubanCache();
  clearPosterCache();
});

// ---------------------------------------------------------------------------
// 1. P1-13: /similar?title= & /info?title= 区分上游故障 (502) 与未找到 (404)
// ---------------------------------------------------------------------------
test('P1-13: /similar?title= and /info?title= map Douban 5xx, timeout, and 200 rate-limit errors to 502 while keeping 404 for not-found', async () => {
  const failureCases = [
    ['HTTP 500', async () => { throw makeHttpError(500); }],
    ['network timeout', async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }],
    ['HTTP 200 rate-limit body', async url => ({
      body: JSON.stringify({ code: 112, msg: 'rate_limit_exceeded2', localized_message: '请求频率过快' }),
      url
    })]
  ];

  for (const [label, fetchText] of failureCases) {
    clearDoubanCache();
    const sim = await call(`/similar${q({ title: '肖申克的救赎', year: '1994' })}`, { fetchText });
    assert.equal(sim.status, 502, `/similar should return 502 on ${label}`);
    assert.equal(sim.body.error.code, 'upstream_unavailable', `/similar error code on ${label}`);

    clearDoubanCache();
    const inf = await call(`/info${q({ title: '肖申克的救赎', year: '1994' })}`, { fetchText });
    assert.equal(inf.status, 502, `/info should return 502 on ${label}`);
    assert.equal(inf.body.error.code, 'upstream_unavailable', `/info error code on ${label}`);

    // Direct helper rejects by default (failOpen=false) and returns null only when failOpen=true
    clearDoubanCache();
    await assert.rejects(
      resolveDoubanSubjectByTitleYear('肖申克的救赎', 1994, '电影', fetchText),
      err => err?.isDoubanError === true,
      `resolveDoubanSubjectByTitleYear default must reject on ${label}`
    );
    clearDoubanCache();
    const failOpenResult = await resolveDoubanSubjectByTitleYear('肖申克的救赎', 1994, '电影', fetchText, undefined, { failOpen: true });
    assert.equal(failOpenResult, null, `resolveDoubanSubjectByTitleYear({ failOpen: true }) must return null on ${label}`);
  }

  // Upstream 404 on /search/movie still maps cleanly to null -> 404 not_found
  clearDoubanCache();
  const fetch404 = async () => { throw makeHttpError(404); };
  assert.equal(await resolveDoubanSubjectByTitleYear('不存在电影', 2024, '电影', fetch404), null);
  assert.equal((await call(`/similar${q({ title: '不存在电影' })}`, { fetchText: fetch404 })).status, 404);
  assert.equal((await call(`/info${q({ title: '不存在电影' })}`, { fetchText: fetch404 })).status, 404);

  // /poster?id= Douban fallback still fails open to 404 poster_unavailable when Douban returns 500
  catalog.rememberItemPosters('ffzy:901', {
    urls: ['https://dead.example/901.jpg'],
    title: '兜底测试片',
    year: '2024',
    kind: '电影'
  });
  const posterRes = await call('/poster?id=ffzy:901', {
    fetchText: async () => { throw makeHttpError(500); },
    fetchBinary: async () => { throw new Error('dead source'); }
  });
  assert.equal(posterRes.status, 404);
  assert.equal(posterRes.body.error.code, 'poster_unavailable');
});

// ---------------------------------------------------------------------------
// 2. P2-18: /browse 同整数档小数评分区间固定窗口扫描消除跨页漂移重复
// ---------------------------------------------------------------------------
test('P2-18: /browse singleFractionalScoreBand (!playable) scans a fixed 4-page window so page=2 has zero duplicates, zero missed top items, and zero extra upstream calls', async () => {
  // 4 pages x 24 items = 96 items (total=200). Put higher-rated 8.8/8.7 films in pages 2-4
  // and lower-rated 8.5/8.6 films in page 1 — previously page=1 broke early after page 1 and page=2 duplicated items.
  const makePageItems = pageIdx => {
    const startId = 500000 + pageIdx * 24;
    const baseRating = [8.5, 8.6, 8.7, 8.8][pageIdx] ?? 8.5;
    return Array.from({ length: 24 }, (_, idx) => {
      // Half in-band, half out-of-band (8.9 or 8.2) to exercise filtering across all 4 pages
      const rating = idx % 2 === 0 ? baseRating : (idx % 4 === 1 ? 8.9 : 8.2);
      return {
        id: String(startId + idx),
        type: 'movie',
        title: `窗口片_p${pageIdx}_${idx}`,
        year: '2024',
        card_subtitle: '2024 / 美国 / 剧情 / 导 / 演',
        rating: { value: rating, count: 10000 + pageIdx * 1000 + idx * 10 }
      };
    });
  };

  let upstreamCalls = 0;
  const requestedStarts = [];
  const fetchText = async url => {
    upstreamCalls++;
    const u = new URL(url);
    const start = Number(u.searchParams.get('start') || 0);
    requestedStarts.push(start);
    assert.equal(u.searchParams.get('score_range'), '8,9');
    assert.equal(u.searchParams.get('sort'), 'U');
    const pageIdx = Math.floor(start / 24);
    return {
      body: JSON.stringify({ total: 200, items: makePageItems(pageIdx) }),
      url
    };
  };

  const p1 = await call('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&limit=10&page=1', { fetchText });
  assert.equal(p1.status, 200);
  assert.equal(upstreamCalls, 4, 'page=1 must scan the full fixed 4-page window (96 items)');
  assert.deepEqual(requestedStarts, [0, 24, 48, 72]);
  assert.equal(p1.body.results.length, 10);
  assert.equal(p1.body.has_more, true);
  // Top 10 must come from pageIdx=3 (rating 8.8), not pageIdx=0 (rating 8.5)
  assert.ok(p1.body.results.every(item => item.rating === 8.8), 'page=1 must include 8.8 top items from page 4');

  // page=2 must reuse doubanJsonCache with 0 extra upstream requests and 0 duplicates
  const callsBeforeP2 = upstreamCalls;
  const p2 = await call('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&limit=10&page=2', { fetchText });
  assert.equal(p2.status, 200);
  assert.equal(upstreamCalls, callsBeforeP2, 'page=2 must make 0 extra upstream requests via doubanJsonCache');
  assert.equal(p2.body.results.length, 10);
  assert.equal(p2.body.has_more, true);

  const p1Ids = new Set(p1.body.results.map(item => item.douban_id));
  for (const item of p2.body.results) {
    assert.ok(!p1Ids.has(item.douban_id), `page=2 must not duplicate item ${item.douban_id} from page=1`);
  }
  assert.ok(
    p1.body.results.at(-1).rating >= p2.body.results[0].rating,
    'combined page=1 + page=2 must be strictly non-increasing by rating'
  );

  // Past fixed 96-item scan window (page=5&limit=24 -> offset=96): short-circuits with 0 upstream calls
  clearDoubanCache();
  let pastCalls = 0;
  const past = await call('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&limit=24&page=5', {
    fetchText: async () => {
      pastCalls++;
      throw new Error('should short-circuit past 96-item window');
    }
  });
  assert.equal(past.status, 200);
  assert.deepEqual(past.body.results, []);
  assert.equal(past.body.has_more, false);
  assert.equal(pastCalls, 0);

  // Contrast: singleFractionalScoreBand WITH playable=1 still breaks early once targetCount playable items are met
  clearDoubanCache();
  let playableDoubanPages = 0;
  const playableFetch = async url => {
    if (url.includes('m.douban.com')) {
      playableDoubanPages++;
      return {
        body: JSON.stringify({
          total: 200,
          items: [
            { id: '61001', type: 'movie', title: '可播小数片一', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.6, count: 5000 } },
            { id: '61002', type: 'movie', title: '可播小数片二', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 8.7, count: 5000 } }
          ]
        }),
        url
      };
    }
    const wd = new URL(url).searchParams.get('wd') || '';
    return { body: JSON.stringify({ list: [makeVodItem(1, wd, { vod_year: '2024' })] }), url };
  };
  const playableRes = await call('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&playable=1&limit=1', {
    fetchText: playableFetch
  });
  assert.equal(playableRes.status, 200);
  assert.equal(playableDoubanPages, 1, 'playable=1 must keep early stop once targetCount is fulfilled');
  assert.equal(playableRes.body.results.length, 1);
});

// ---------------------------------------------------------------------------
// 3. P2-19: catalog.mjs matchesEarlyHit 排除 excluded 与 graceMs:0 无年份判定对齐
// ---------------------------------------------------------------------------
test('P2-19: matchesEarlyHit ignores excluded sources and aligns graceMs=0 yearless handling with matchesSearchCriteria', async () => {
  // Part A: Excluded cached source (0ms) must NOT start GRACE timer and kill healthy backup source (>graceMs)
  const warmFetch = async url => ({
    body: JSON.stringify({ list: [makeVodItem(1, '换线保护片', { vod_year: '2024' })] }),
    url
  });
  await catalog.querySource('ysgc', { wd: '换线保护片' }, warmFetch);

  let backupAborted = false;
  const switchFetch = async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      throw new Error('ysgc should come from 0ms local cache');
    }
    if (source === 'ffzy') {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 140);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          backupAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
      return { body: JSON.stringify({ list: [makeVodItem(2, '换线保护片', { vod_year: '2024' })] }), url };
    }
    return { body: JSON.stringify({ list: [] }), url };
  };

  // graceMs=50ms < ffzy latency 140ms: if excluded ysgc:1 falsely triggered matchesEarlyHit, ffzy would be aborted at 50ms!
  const groupsSet = await catalog.searchTitles('换线保护片', switchFetch, undefined, {
    excluded: new Set(['ysgc:1']),
    graceMs: 50
  });
  assert.equal(backupAborted, false, '0ms cached excluded source must not trigger early GRACE abort on healthy backup');
  assert.ok(
    groupsSet.some(g => g.some(item => catalog.idOf(item) === 'ffzy:2')),
    'healthy backup ffzy:2 must complete and be returned'
  );

  // Also verify array form of options.excluded
  catalog.clearCache();
  await catalog.querySource('ysgc', { wd: '换线数组片' }, async url => ({
    body: JSON.stringify({ list: [makeVodItem(11, '换线数组片', { vod_year: '2024' })] }),
    url
  }));
  const groupsArr = await catalog.searchTitles('换线数组片', async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ffzy') {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 120);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      return { body: JSON.stringify({ list: [makeVodItem(12, '换线数组片', { vod_year: '2024' })] }), url };
    }
    return { body: JSON.stringify({ list: [] }), url };
  }, undefined, { excluded: ['ysgc:11'], graceMs: 40 });
  assert.ok(groupsArr.some(g => g.some(item => catalog.idOf(item) === 'ffzy:12')));

  // Part B: graceMs=0 with options.year must NOT let a yearless entry (entryYear===0) kill same-tier primary sources
  // and trigger all 10 FALLBACK_SOURCES
  catalog.clearCache();
  const fallbackSet = new Set(catalog.FALLBACK_SOURCES);
  const queriedFallbackSources = [];
  const abortedSlowPrimary = [];

  const yearlessFetch = async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (fallbackSet.has(source)) {
      queriedFallbackSources.push(source);
      return { body: JSON.stringify({ list: [] }), url };
    }
    if (source === 'ysgc') {
      // Fast primary source returns yearless same-title entry
      return { body: JSON.stringify({ list: [makeVodItem(21, '无年份误杀片', { vod_year: '' })] }), url };
    }
    if (source === 'ffzy') {
      // Second primary source has the real matching-year entry 35ms later
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 35);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('ffzy aborted prematurely'));
        }, { once: true });
      });
      return { body: JSON.stringify({ list: [makeVodItem(22, '无年份误杀片', { vod_year: '2024' })] }), url };
    }
    // Remaining primary sources stall until aborted by real year-matched hit
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ body: JSON.stringify({ list: [] }), url }), 4000);
      timer.unref?.();
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        abortedSlowPrimary.push(source);
        reject(new Error('aborted'));
      }, { once: true });
    });
  };

  const yearGroups = await catalog.searchTitles('无年份误杀片', yearlessFetch, undefined, {
    year: 2024,
    yearSlack: 1,
    graceMs: 0
  });
  assert.deepEqual(queriedFallbackSources, [], 'must NOT trigger FALLBACK_SOURCES when primary tier has a year-matched hit');
  assert.ok(yearGroups.some(g => g.some(item => catalog.idOf(item) === 'ffzy:22' && item.vod_year === '2024')));
  assert.ok(abortedSlowPrimary.length >= 3, `expected slow primary sources aborted once ffzy matched, got ${abortedSlowPrimary.length}`);
});

// ---------------------------------------------------------------------------
// 4. C-3 & D-2: poster.mjs SSRF 403 跳过无 Referer 重试 + 跨 width 豆瓣兜底映射缓存
// ---------------------------------------------------------------------------
test('D-2: poster.mjs skips Referer-less retry on SSRF 403 while still retrying genuine origin hotlink 403', async t => {
  // Part A: SSRF 403 (ssrfBlocked: true) must NOT retry without Referer
  catalog.rememberItemPosters('ysgc:701', {
    urls: ['https://redir.source.example/to-private.jpg'],
    title: '',
    year: null,
    kind: null
  });
  const ssrfCalls = [];
  const ssrfRes = await loadPoster({ id: 'ysgc:701' }, {
    fetchBinary: async (url, opts) => {
      ssrfCalls.push({ url, referer: opts.referer });
      throw makeHttpError(403, '禁止访问私有或本地网络地址', { ssrfBlocked: true });
    }
  });
  assert.equal(ssrfRes, null);
  assert.equal(ssrfCalls.length, 1, 'SSRF 403 must never trigger a second Referer-less retry');

  // End-to-end with real fetchWebBinary redirecting to private IP
  clearPosterCache();
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  let webFetchHits = 0;
  globalThis.fetch = async () => {
    webFetchHits++;
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal.jpg' } });
  };
  const e2eSsrf = await loadPoster({ id: 'ysgc:701' }, { fetchBinary: fetchWebBinary });
  assert.equal(e2eSsrf, null);
  assert.equal(webFetchHits, 1, 'real fetchWebBinary SSRF redirect must hit upstream only once');

  // Part B: Genuine origin HTTP 403 (no ssrfBlocked) still retries once without Referer and succeeds
  clearPosterCache();
  catalog.rememberItemPosters('ysgc:702', {
    urls: ['https://hotlink.source.example/ok.jpg'],
    title: '',
    year: null,
    kind: null
  });
  const hotlinkReferers = [];
  const hotlinkRes = await loadPoster({ id: 'ysgc:702' }, {
    fetchBinary: async (url, opts) => {
      hotlinkReferers.push(opts.referer);
      if (opts.referer) throw makeHttpError(403, 'HTTP 403');
      return { bytes: JPEG, contentType: 'image/jpeg', status: 200, url };
    }
  });
  assert.equal(hotlinkRes.status, 200);
  assert.deepEqual(hotlinkReferers, ['https://hotlink.source.example/', undefined]);
});

test('C-3: poster.mjs caches id -> doubanId fallback with short TTL so non-concurrent cross-width requests skip dead sources', async () => {
  catalog.rememberItemPosters('ffzy:801', {
    urls: ['https://dead1.source.example/801.jpg', 'https://dead2.source.example/801.jpg'],
    title: '跨尺寸兜底片',
    year: '2024',
    kind: '电影'
  });

  let deadSourceCalls = 0;
  let doubanSearchCalls = 0;
  const doubanImgUrls = [];

  const fetchText = async url => {
    if (url.includes('/search/movie')) {
      doubanSearchCalls++;
      return {
        body: JSON.stringify({
          items: [{
            target_type: 'movie',
            target: {
              id: '35267208',
              type: 'movie',
              title: '跨尺寸兜底片',
              year: '2024',
              cover_url: 'https://img3.doubanio.com/view/photo/l_ratio_poster/public/p2885955777.jpg'
            }
          }]
        }),
        url
      };
    }
    throw new Error(`unexpected fetchText ${url}`);
  };

  const fetchBinary = async url => {
    if (url.includes('dead1.source.example') || url.includes('dead2.source.example')) {
      deadSourceCalls++;
      throw new Error('source timeout');
    }
    doubanImgUrls.push(url);
    if (url.includes('m_ratio_poster')) return { bytes: WEBP, contentType: 'image/webp', status: 200, url };
    return { bytes: PNG, contentType: 'image/png', status: 200, url };
  };

  // 1. First request (width=240 -> ws): probes dead sources, falls back to Douban s_ratio_poster
  const rSmall = await call('/poster?id=ffzy:801&width=240', { fetchText, fetchBinary });
  assert.equal(rSmall.status, 200);
  assert.equal(rSmall.headers.get('x-poster-source'), 'douban_fallback');
  assert.deepEqual(rSmall.bytes, PNG);
  assert.equal(deadSourceCalls, 2);
  assert.equal(doubanSearchCalls, 1);

  // 2. Subsequent NON-concurrent request with width=480 (wm): must skip dead sources & Douban search completely!
  const rMed = await call('/poster?id=ffzy:801&width=480', { fetchText, fetchBinary });
  assert.equal(rMed.status, 200);
  assert.equal(rMed.headers.get('x-poster-source'), 'douban_fallback');
  assert.deepEqual(rMed.bytes, WEBP);
  assert.equal(deadSourceCalls, 2, 'non-concurrent cross-width request must NOT re-probe dead sources');
  assert.equal(doubanSearchCalls, 1, 'non-concurrent cross-width request must NOT re-search Douban');
  assert.ok(doubanImgUrls.some(u => u.includes('s_ratio_poster')));
  assert.ok(doubanImgUrls.some(u => u.includes('m_ratio_poster')));

  // 3. Repeat width=480 hits posterCache with 0 extra image fetches
  const imgCountBeforeHit = doubanImgUrls.length;
  const rMedCached = await call('/poster?id=ffzy:801&width=480', { fetchText, fetchBinary });
  assert.equal(rMedCached.status, 200);
  assert.equal(doubanImgUrls.length, imgCountBeforeHit);

  // 4. Short TTL expiration (>10 min): fallback mapping expires so recovered source can be tried again
  const origNow = Date.now;
  try {
    const baseNow = origNow();
    Date.now = () => baseNow + 31 * 60 * 1000; // past both 10m fallback TTL and 30m poster cache TTL
    catalog.rememberItemPosters('ffzy:801', {
      urls: ['https://dead1.source.example/801.jpg'],
      title: '跨尺寸兜底片',
      year: '2024',
      kind: '电影'
    });
    const recovered = await call('/poster?id=ffzy:801&width=480', {
      fetchText,
      fetchBinary: async url => {
        if (url.includes('dead1.source.example')) {
          return { bytes: JPEG, contentType: 'image/jpeg', status: 200, url };
        }
        throw new Error('should probe recovered source after fallback TTL expires');
      }
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get('x-poster-source'), 'source');
    assert.deepEqual(recovered.bytes, JPEG);
  } finally {
    Date.now = origNow;
  }
});

// ---------------------------------------------------------------------------
// 5. D-3: docs.mjs OpenAPI 状态码契约与路由真实行为精确对齐
// ---------------------------------------------------------------------------
test('D-3: OpenAPI status codes accurately match each route contract', async () => {
  const { status, body: spec } = await call('/openapi.json');
  assert.equal(status, 200);
  assert.equal(Object.keys(spec.paths).length, Object.keys(ROUTES).length);

  // /poster converges all failures to 404 poster_unavailable and never emits 502
  const posterResp = spec.paths['/api/v1/poster'].get.responses;
  assert.ok(posterResp['200']);
  assert.ok(posterResp['400']);
  assert.ok(posterResp['404']);
  assert.equal(posterResp['502'], undefined, '/api/v1/poster must not declare 502');
  assert.equal(posterResp['409'], undefined);

  // /search, /browse, /charts return 200 [] on empty results and never emit 404
  for (const routePath of ['/api/v1/search', '/api/v1/browse', '/api/v1/charts']) {
    const resp = spec.paths[routePath].get.responses;
    assert.ok(resp['200'], routePath);
    assert.ok(resp['400'], routePath);
    assert.ok(resp['502'], routePath);
    assert.equal(resp['404'], undefined, `${routePath} must not declare 404`);
    assert.equal(resp['409'], undefined, `${routePath} must not declare 409`);
  }

  // Routes that genuinely return both 404 and 502 keep both
  for (const routePath of ['/api/v1/detail', '/api/v1/play', '/api/v1/playlist', '/api/v1/similar', '/api/v1/people', '/api/v1/info']) {
    const resp = spec.paths[routePath].get.responses;
    assert.ok(resp['404'], `${routePath} must keep 404`);
    assert.ok(resp['502'], `${routePath} must keep 502`);
  }

  // /play and /people keep 409
  assert.ok(spec.paths['/api/v1/play'].get.responses['409']);
  assert.ok(spec.paths['/api/v1/people'].get.responses['409']);

  // Memory-only & param-free routes omit 404 and 502
  for (const routePath of ['/api/v1', '/api/v1/guide', '/api/v1/openapi.json', '/api/v1/filters']) {
    const resp = spec.paths[routePath].get.responses;
    assert.equal(resp['404'], undefined, routePath);
    assert.equal(resp['502'], undefined, routePath);
  }
});

// ---------------------------------------------------------------------------
// 6. D-1: http-utils.mjs 限字节流读取去重与全边界行为一致
// ---------------------------------------------------------------------------
test('D-1: readBodyTextWithLimit and readResponseBytesWithLimit preserve exact limits, error metadata, cancellation, and fallback behavior', async () => {
  assert.equal(readResponseTextWithLimit, readBodyTextWithLimit);

  // Split multi-byte UTF-8 character across chunks ("中" = E4 B8 AD)
  const utf8Bytes = new TextEncoder().encode('你好世界'); // 12 bytes
  const splitStream = () => new ReadableStream({
    start(controller) {
      controller.enqueue(utf8Bytes.slice(0, 4)); // 1 full char + 1 byte of 2nd char
      controller.enqueue(utf8Bytes.slice(4, 12));
      controller.close();
    }
  });
  const textOk = await readBodyTextWithLimit(new Response(splitStream()), 12);
  assert.equal(textOk, '你好世界');

  // Text stream exceeding limit by 1 byte cancels reader and omits err.code while preserving status/message
  let textCancelled = false;
  const textTooBigStream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(6)); },
    cancel() { textCancelled = true; }
  });
  await assert.rejects(
    readBodyTextWithLimit(new Response(textTooBigStream), 10, { message: '文本超限', status: 413 }),
    err => err.message === '文本超限' && err.status === 413 && err.code === undefined
  );
  assert.equal(textCancelled, true);

  // Binary stream concatenates exact limit (including ArrayBufferView/ArrayBuffer chunks)
  const binStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.enqueue(new Uint8Array([4, 5]).buffer);
      controller.close();
    }
  });
  const binOk = await readResponseBytesWithLimit({ body: binStream, headers: new Headers() }, 5);
  assert.deepEqual(binOk, new Uint8Array([1, 2, 3, 4, 5]));

  // Binary stream exceeding limit cancels reader and sets err.code === 'too_large'
  let binCancelled = false;
  const binTooBigStream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { binCancelled = true; }
  });
  await assert.rejects(
    readResponseBytesWithLimit(new Response(binTooBigStream), 6, { message: '图片过大', status: 413 }),
    err => err.message === '图片过大' && err.status === 413 && err.code === 'too_large'
  );
  assert.equal(binCancelled, true);

  // Content-Length pre-check cancels body immediately for both helpers
  for (const [fn, expectCode] of [[readBodyTextWithLimit, undefined], [readResponseBytesWithLimit, 'too_large']]) {
    let clCancelled = false;
    const msg = {
      headers: new Headers({ 'content-length': '100' }),
      body: {
        cancel: async () => { clCancelled = true; },
        getReader() { throw new Error('must not read when Content-Length exceeds maxBytes'); }
      }
    };
    await assert.rejects(
      fn(msg, 50, { status: 413 }),
      err => err.status === 413 && err.code === expectCode
    );
    assert.equal(clCancelled, true);
  }

  // Mid-stream AbortSignal cancels reader and rejects with signal.reason (or TimeoutError)
  for (const fn of [readBodyTextWithLimit, readResponseBytesWithLimit]) {
    let abortCancelled = false;
    const ac = new AbortController();
    const stalled = new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() { abortCancelled = true; }
    });
    const p = fn(new Response(stalled), 1024, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error('manual cancel')), 15);
    await assert.rejects(p, /manual cancel/);
    assert.equal(abortCancelled, true);

    // Pre-aborted signal with non-Error reason falls back to TimeoutError
    let preCancelled = false;
    const preAc = new AbortController();
    preAc.abort('non-error-reason');
    await assert.rejects(
      fn({ headers: new Headers(), body: { cancel: async () => { preCancelled = true; }, getReader() { throw new Error('no'); } } }, 1024, { signal: preAc.signal }),
      err => err?.name === 'TimeoutError'
    );
    assert.equal(preCancelled, true);
  }

  // Fallback path (no body.getReader) enforces maxBytes on both text and bytes
  assert.equal(await readBodyTextWithLimit({ text: async () => 'abc' }, 3), 'abc');
  await assert.rejects(
    readBodyTextWithLimit({ text: async () => 'abcd' }, 3, { status: 413 }),
    err => err.status === 413 && err.code === undefined
  );
  assert.deepEqual(await readResponseBytesWithLimit({ arrayBuffer: async () => new Uint8Array([9, 8]).buffer }, 2), new Uint8Array([9, 8]));
  await assert.rejects(
    readResponseBytesWithLimit({ arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer }, 2, { status: 413 }),
    err => err.status === 413 && err.code === 'too_large'
  );
});

// ---------------------------------------------------------------------------
// 7. 零 node:* 守卫（CF Workers 共享模块边界）
// ---------------------------------------------------------------------------
test('Workers boundary guard: all modified shared server-api modules have zero node:* imports', async () => {
  const sharedFiles = [
    'server-api/http-utils.mjs',
    'server-api/douban.mjs',
    'server-api/catalog.mjs',
    'server-api/poster.mjs',
    'server-api/docs.mjs',
    'server-api/api.mjs',
    'server-api/web-fetch.mjs'
  ];
  for (const file of sharedFiles) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `${file} must not statically import node:*`);
    assert.doesNotMatch(src, /import\(\s*['"]node:/, `${file} must not dynamically import node:*`);
  }
});
