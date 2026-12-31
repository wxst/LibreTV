import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { handleApi } from '../server-api/api.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  clearDoubanCache,
  fetchDoubanJson,
  inferDoubanKind,
  TAG_ONLY_GENRES
} from '../server-api/douban.mjs';
import { clearPosterCache, loadPoster } from '../server-api/poster.mjs';
import { buildQueryPath, cleanText, createInFlightCoalescer } from '../server-api/http-utils.mjs';
import { SITES } from '../server-api/shared.mjs';

const KEY = 'v1102-test-key-0123456789';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const PLAYLIST = ['#EXTM3U', '#EXTINF:6,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');
const q = params => `?${new URLSearchParams(params)}`;

function makeHttpError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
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
  clearDoubanCache();
  clearPosterCache();
});

// 1. 共享引用计数 in-flight 合并器 + /poster 生产并发去重 + 已中止 signal 立即短路
test('createInFlightCoalescer ref-counts waiters, isolates scopes, and short-circuits pre-aborted signals', async () => {
  const coalescer = createInFlightCoalescer();
  const scopeA = () => {};
  const scopeB = () => {};

  // Pre-aborted signal must reject immediately without invoking factory
  const preAborted = new AbortController();
  preAborted.abort(new Error('already cancelled'));
  let invoked = 0;
  await assert.rejects(
    coalescer.run(scopeA, 'k1', () => { invoked++; return Promise.resolve('ok'); }, preAborted.signal),
    /already cancelled/
  );
  assert.equal(invoked, 0);

  // Two waiters share 1 execution; aborting 1 keeps the other alive
  let sharedAborted = false;
  let releaseFetch;
  let starts = 0;
  const factory = sig => {
    starts++;
    sig.addEventListener('abort', () => { sharedAborted = true; }, { once: true });
    return new Promise((resolve, reject) => {
      releaseFetch = resolve;
      sig.addEventListener('abort', () => reject(new Error('upstream aborted')), { once: true });
    });
  };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = coalescer.run(scopeA, 'same', factory, c1.signal);
  const p2 = coalescer.run(scopeA, 'same', factory, c2.signal);
  assert.equal(starts, 1);

  c1.abort(new Error('caller 1 gone'));
  await assert.rejects(p1, /caller 1 gone/);
  assert.equal(sharedAborted, false, 'second waiter still active');

  releaseFetch('shared-result');
  assert.equal(await p2, 'shared-result');

  // Aborting ALL waiters aborts the shared AbortController and clears the entry
  sharedAborted = false;
  const c3 = new AbortController();
  const c4 = new AbortController();
  const p3 = coalescer.run(scopeA, 'cancel-all', factory, c3.signal);
  const p4 = coalescer.run(scopeA, 'cancel-all', factory, c4.signal);
  c3.abort();
  c4.abort();
  await assert.rejects(p3);
  await assert.rejects(p4);
  assert.equal(sharedAborted, true, 'shared controller must abort once all waiters leave');

  // Array scope isolation: [scopeA, scopeB] vs [scopeA, scopeA] do not collide
  let scopeCalls = 0;
  const delayed = label => () => {
    scopeCalls++;
    return new Promise(resolve => setTimeout(() => resolve(label), 20));
  };
  const [r1, r2] = await Promise.all([
    coalescer.run([scopeA, scopeB], 'k', delayed('AB')),
    coalescer.run([scopeA, scopeA], 'k', delayed('AA'))
  ]);
  assert.equal(scopeCalls, 2);
  assert.equal(r1, 'AB');
  assert.equal(r2, 'AA');
});

test('fetchDoubanJson and catalog.querySource immediately reject pre-aborted signals without calling fetchText', async () => {
  const aborted = new AbortController();
  aborted.abort(new Error('pre-aborted'));
  let fetchCalls = 0;
  const fetchText = async () => {
    fetchCalls++;
    return { body: '{}', url: '' };
  };

  await assert.rejects(
    fetchDoubanJson('https://m.douban.com/rexxar/api/v2/movie/1292052', fetchText, aborted.signal),
    /pre-aborted/
  );
  await assert.rejects(
    catalog.querySource('ysgc', { wd: '测试' }, fetchText, aborted.signal),
    /pre-aborted/
  );
  assert.equal(fetchCalls, 0);
});

test('P1 #15: /poster coalesces concurrent requests even when handleApi passes request.signal', async () => {
  let detailCalls = 0;
  let binaryCalls = 0;
  let releaseBinary;
  let binaryAborted = false;

  const fetchText = async url => {
    detailCalls++;
    return {
      body: JSON.stringify({
        id: '1292052',
        type: 'movie',
        title: '肖申克的救赎',
        pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' }
      }),
      url
    };
  };
  const fetchBinary = async (url, { signal } = {}) => {
    binaryCalls++;
    return new Promise((resolve, reject) => {
      releaseBinary = () => resolve({ bytes: PNG, contentType: 'image/png', status: 200, url });
      signal?.addEventListener('abort', () => {
        binaryAborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    });
  };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();

  // All 3 go through handleApi (which always passes signal ?? request.signal)
  const p1 = call('/poster?douban_id=1292052&width=240', { fetchText, fetchBinary, signal: c1.signal });
  const p2 = call('/poster?douban_id=1292052&width=240', { fetchText, fetchBinary, signal: c2.signal });
  const p3 = call('/poster?douban_id=1292052&width=240', { fetchText, fetchBinary, signal: c3.signal });

  // Wait a tick for detail + binary fetch to enter flight
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(detailCalls, 1, 'concurrent poster requests must share 1 detail fetch');
  assert.equal(binaryCalls, 1, 'concurrent poster requests must share 1 image fetch');

  // Cancelling caller 1 must not abort callers 2 and 3
  c1.abort();
  await p1;
  assert.equal(binaryAborted, false);

  releaseBinary();
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.deepEqual(r2.bytes, PNG);
  assert.deepEqual(r3.bytes, PNG);

  // If ALL concurrent callers abort, underlying fetchBinary signal must abort
  clearPosterCache();
  clearDoubanCache();
  binaryAborted = false;
  const a1 = new AbortController();
  const a2 = new AbortController();
  const q1 = loadPoster({ douban_id: '1292052', width: 240 }, { fetchText, fetchBinary, signal: a1.signal });
  const q2 = loadPoster({ douban_id: '1292052', width: 240 }, { fetchText, fetchBinary, signal: a2.signal });
  await new Promise(resolve => setTimeout(resolve, 15));
  a1.abort();
  a2.abort();
  await assert.rejects(q1);
  await assert.rejects(q2);
  assert.equal(binaryAborted, true);

  // Different fetcher instances must remain isolated
  clearPosterCache();
  clearDoubanCache();
  let callsA = 0;
  let callsB = 0;
  const binA = async url => { callsA++; await new Promise(r => setTimeout(r, 15)); return { bytes: PNG, status: 200, url }; };
  const binB = async url => { callsB++; await new Promise(r => setTimeout(r, 15)); return { bytes: JPEG, status: 200, url }; };
  const [resA, resB] = await Promise.all([
    loadPoster({ douban_id: '1292052', width: 240 }, { fetchText, fetchBinary: binA }),
    loadPoster({ douban_id: '1292052', width: 240 }, { fetchText, fetchBinary: binB })
  ]);
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);
  assert.equal(resA.headers.get('content-type'), 'image/png');
  assert.equal(resB.headers.get('content-type'), 'image/jpeg');
});

// 2. P1 #13: /browse 同整数档小数评分区间
test('P1 #13: /browse same-integer fractional rating band scans highFloor..highCeil with sort=hot and sorts by score', async () => {
  const seenParams = [];
  const page1 = [
    { id: '101', type: 'movie', title: '八点五', year: '2024', card_subtitle: '2024 / 美国 / 剧情 / A / B', rating: { value: 8.5, count: 50000 } },
    { id: '102', type: 'movie', title: '八点九超界', year: '2024', card_subtitle: '2024 / 美国 / 剧情 / A / B', rating: { value: 8.9, count: 90000 } },
    { id: '103', type: 'movie', title: '八点二低于', year: '2024', card_subtitle: '2024 / 美国 / 剧情 / A / B', rating: { value: 8.2, count: 40000 } }
  ];
  const page2 = [
    { id: '104', type: 'movie', title: '八点八高赞', year: '2024', card_subtitle: '2024 / 日本 / 剧情 / C / D', rating: { value: 8.8, count: 200000 } },
    { id: '105', type: 'movie', title: '八点七', year: '2023', card_subtitle: '2023 / 法国 / 剧情 / E / F', rating: { value: 8.7, count: 100000 } },
    { id: '106', type: 'movie', title: '八点八少赞', year: '2023', card_subtitle: '2023 / 英国 / 剧情 / G / H', rating: { value: 8.8, count: 30000 } }
  ];

  const fetchText = async url => {
    const u = new URL(url);
    seenParams.push({
      range: u.searchParams.get('score_range'),
      sort: u.searchParams.get('sort'),
      start: Number(u.searchParams.get('start') || 0)
    });
    assert.notEqual(u.searchParams.get('score_range'), '8,8', 'must never degenerate to score_range=8,8');
    const start = Number(u.searchParams.get('start') || 0);
    return {
      body: JSON.stringify({ total: 6, items: start === 0 ? page1 : (start === 3 ? page2 : []) }),
      url
    };
  };

  const res = await call('/browse?kind=电影&min_rating=8.5&max_rating=8.8&sort=score&limit=3', { fetchText });
  assert.equal(res.status, 200);
  assert.ok(seenParams.length >= 2);
  assert.ok(seenParams.every(p => p.range === '8,9' && p.sort === 'U'));
  assert.deepEqual(res.body.results.map(r => r.title), ['八点八高赞', '八点八少赞', '八点七']);
  assert.equal(res.body.has_more, true);

  // Also test [0, 0.8] fractional band -> score_range=0,1 with sort=U (not 0,0)
  clearDoubanCache();
  const lowSeen = [];
  const lowRes = await call('/browse?kind=电影&max_rating=0.8&sort=score&limit=2', {
    fetchText: async url => {
      const u = new URL(url);
      lowSeen.push([u.searchParams.get('score_range'), u.searchParams.get('sort')]);
      return {
        body: JSON.stringify({
          total: 1,
          items: [{ id: '201', type: 'movie', title: '极低分片', year: '2020', card_subtitle: '2020 / 美国 / 剧情', rating: { value: 0.7, count: 100 } }]
        }),
        url
      };
    }
  });
  assert.equal(lowRes.status, 200);
  assert.deepEqual(lowSeen, [['0,1', 'U']]);
  assert.deepEqual(lowRes.body.results.map(r => r.title), ['极低分片']);
});

// 3. P1 #14: /browse 动漫/纪录片标签型 genre 不被 matchesBrowseFilters 误杀
test('P1 #14: /browse tag-only anime/documentary genres survive server-side filtering while official genres stay strict', async () => {
  for (const tag of ['校园', '治愈', '热血', '自然', '科学', '社会', '美食', '旅行', '动物', '艺术']) {
    assert.ok(TAG_ONLY_GENRES.has(tag), tag);
  }

  const animeItems = [
    { id: '301', type: 'tv', title: '夏目友人帐', year: '2024', card_subtitle: '2024 / 日本 / 剧情 动画 奇幻 / 大森贵弘 / 神谷浩史', rating: { value: 9.3, count: 200000 } },
    { id: '302', type: 'tv', title: '恐怖动画', year: '2024', card_subtitle: '2024 / 日本 / 动画 恐怖 / 某导 / 某演', rating: { value: 8.9, count: 50000 } },
    { id: '303', type: 'tv', title: '轻音少女', year: '2009', card_subtitle: '2009 / 日本 / 喜剧 动画 音乐 / 山田尚子 / 丰崎爱生', rating: { value: 9.1, count: 150000 } }
  ];
  const docItems = [
    { id: '401', type: 'movie', title: '地球脉动', year: '2023', card_subtitle: '2023 / 英国 / 纪录片 / 戴维·阿滕伯勒 / 戴维·阿滕伯勒', rating: { value: 9.6, count: 180000 } },
    { id: '402', type: 'movie', title: '历史自然片', year: '2023', card_subtitle: '2023 / 英国 / 纪录片 历史 / 某导 / 某演', rating: { value: 8.8, count: 40000 } },
    { id: '403', type: 'movie', title: '战争纪录片', year: '2023', card_subtitle: '2023 / 美国 / 纪录片 战争 / 某导 / 某演', rating: { value: 9.0, count: 60000 } }
  ];

  const seenUrls = [];
  const fetchText = async url => {
    seenUrls.push(url);
    if (url.includes('/tv/recommend')) {
      return { body: JSON.stringify({ total: animeItems.length, items: animeItems }), url };
    }
    return { body: JSON.stringify({ total: docItems.length, items: docItems }), url };
  };

  // Anime tag-only genre + family=1 + min_rating
  const r1 = await call(`/browse${q({ kind: '动漫', genre: '治愈', family: '1', min_rating: '8.5' })}`, { fetchText });
  assert.equal(r1.status, 200);
  assert.match(decodeURIComponent(seenUrls[0]), /tags=.*治愈/);
  assert.deepEqual(r1.body.results.map(r => r.title), ['夏目友人帐', '轻音少女']);

  // Anime multi-genre: tag-only (校园) + official (喜剧) -> 喜剧 still enforced strictly!
  clearDoubanCache();
  const r2 = await call(`/browse${q({ kind: '动漫', genre: '校园,喜剧', family: '1' })}`, { fetchText });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body.results.map(r => r.title), ['轻音少女']);

  // Documentary tag-only genre + exclude_genre + min_rating
  clearDoubanCache();
  const r3 = await call(`/browse${q({ kind: '纪录片', genre: '自然', exclude_genre: '战争', min_rating: '8.5' })}`, { fetchText });
  assert.equal(r3.status, 200);
  assert.deepEqual(r3.body.results.map(r => r.title), ['地球脉动', '历史自然片']);

  // Documentary tag-only (自然) + official (历史) -> 历史 still enforced strictly!
  clearDoubanCache();
  const r4 = await call(`/browse${q({ kind: '纪录片', genre: '自然,历史', min_rating: '8.5' })}`, { fetchText });
  assert.equal(r4.status, 200);
  assert.deepEqual(r4.body.results.map(r => r.title), ['历史自然片']);
});

// 4. P1 #16: 豆瓣不存在 ID 返回 404（而非 502），文案清晰不含 null
test('P1 #16: nonexistent Douban IDs return 404 with clean Chinese messages instead of 502 or null interpolation', async () => {
  const fetch404 = async () => { throw makeHttpError(404); };

  const info404 = await call('/info?douban_id=99999999', { fetchText: fetch404 });
  assert.equal(info404.status, 404);
  assert.equal(info404.body.error.code, 'not_found');
  assert.match(info404.body.error.message, /99999999/);
  assert.doesNotMatch(info404.body.error.message, /null/);

  const sim404 = await call('/similar?douban_id=99999999', { fetchText: fetch404 });
  assert.equal(sim404.status, 404);
  assert.equal(sim404.body.error.code, 'not_found');
  assert.match(sim404.body.error.message, /99999999/);
  assert.doesNotMatch(sim404.body.error.message, /null/);

  // Also when /recommendations returns 200 [] while /movie/{id} returns 404
  clearDoubanCache();
  const simDetail404 = await call('/similar?douban_id=88888888', {
    fetchText: async url => {
      if (url.includes('/recommendations')) return { body: '[]', url };
      throw makeHttpError(404);
    }
  });
  assert.equal(simDetail404.status, 404);
  assert.equal(simDetail404.body.error.code, 'not_found');
  assert.match(simDetail404.body.error.message, /88888888/);

  const people404 = await call('/people?id=99999999', { fetchText: fetch404 });
  assert.equal(people404.status, 404);
  assert.equal(people404.body.error.code, 'not_found');
  assert.match(people404.body.error.message, /99999999/);
  assert.doesNotMatch(people404.body.error.message, /null/);

  // Title/name 404 messages still reference the provided title/name
  const emptyFetch = async url => ({ body: JSON.stringify({ items: [] }), url });
  const simByTitle = await call(`/similar${q({ title: '不存在测试片' })}`, { fetchText: emptyFetch });
  assert.equal(simByTitle.status, 404);
  assert.match(simByTitle.body.error.message, /《不存在测试片》/);

  const infoByTitle = await call(`/info${q({ title: '不存在测试片' })}`, { fetchText: emptyFetch });
  assert.equal(infoByTitle.status, 404);
  assert.match(infoByTitle.body.error.message, /《不存在测试片》/);

  const peopleByName = await call(`/people${q({ name: '不存在影人' })}`, { fetchText: emptyFetch });
  assert.equal(peopleByName.status, 404);
  assert.match(peopleByName.body.error.message, /「不存在影人」/);

  // Upstream 500 still maps to 502 upstream_unavailable
  const fetch500 = async () => { throw makeHttpError(500); };
  assert.equal((await call('/info?douban_id=1292052', { fetchText: fetch500 })).status, 502);
  assert.equal((await call('/similar?douban_id=1292052', { fetchText: fetch500 })).status, 502);
  assert.equal((await call('/people?id=1054439', { fetchText: fetch500 })).status, 502);
});

// 5. P1 #17: 豆瓣 200 业务错误体抛错不缓存，列表空结果不写入长 TTL 缓存
test('P1 #17: fetchDoubanJson rejects HTTP 200 business error payloads and never caches error or empty list responses', async () => {
  // HTTP 200 rate-limit error body -> 502, NOT cached, next call succeeds
  let attempt = 0;
  const rateLimitThenOk = async url => {
    attempt++;
    if (attempt === 1) {
      return { body: JSON.stringify({ code: 112, msg: 'rate_limit_exceeded2', localized_message: '请求频率过快' }), url };
    }
    return {
      body: JSON.stringify({
        id: '1292052',
        type: 'movie',
        title: '肖申克的救赎',
        year: '1994',
        genres: ['剧情']
      }),
      url
    };
  };

  const errRes = await call('/info?douban_id=1292052', { fetchText: rateLimitThenOk });
  assert.equal(errRes.status, 502);
  assert.equal(errRes.body.error.code, 'upstream_unavailable');

  const okRes = await call('/info?douban_id=1292052', { fetchText: rateLimitThenOk });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.title, '肖申克的救赎');
  assert.equal(attempt, 2);

  // Empty list responses ({ items: [] }, { subject_collection_items: [] }, { works: [] }, []) must NOT be cached
  let browseCalls = 0;
  const emptyThenFullBrowse = async url => {
    browseCalls++;
    if (browseCalls === 1) {
      return { body: JSON.stringify({ total: 0, items: [] }), url };
    }
    return {
      body: JSON.stringify({
        total: 1,
        items: [{ id: '1292052', type: 'movie', title: '恢复后电影', year: '2024', card_subtitle: '2024 / 美国 / 剧情', rating: { value: 9.0, count: 1000 } }]
      }),
      url
    };
  };

  const b1 = await call('/browse?kind=电影&genre=喜剧', { fetchText: emptyThenFullBrowse });
  assert.equal(b1.status, 200);
  assert.equal(b1.body.results.length, 0);

  const b2 = await call('/browse?kind=电影&genre=喜剧', { fetchText: emptyThenFullBrowse });
  assert.equal(b2.status, 200);
  assert.deepEqual(b2.body.results.map(r => r.title), ['恢复后电影']);
  assert.equal(browseCalls, 2);

  // Empty recommendations array [] must NOT be cached
  let simCalls = 0;
  const emptyThenFullSim = async url => {
    if (url.includes('/recommendations')) {
      simCalls++;
      if (simCalls === 1) return { body: '[]', url };
      return { body: JSON.stringify([{ id: '1292720', type: 'movie', title: '阿甘正传', card_subtitle: '1994 / 美国 / 剧情' }]), url };
    }
    return { body: JSON.stringify({ id: '1292052', type: 'movie', title: '肖申克的救赎', year: '1994' }), url };
  };
  const s1 = await call('/similar?douban_id=1292052', { fetchText: emptyThenFullSim });
  assert.equal(s1.body.results.length, 0);
  const s2 = await call('/similar?douban_id=1292052', { fetchText: emptyThenFullSim });
  assert.deepEqual(s2.body.results.map(r => r.title), ['阿甘正传']);
  // Valid { code: 0, items: [...] } is NOT treated as an error and IS cached
  let codeZeroCalls = 0;
  const codeZeroFetch = async url => {
    codeZeroCalls++;
    return {
      body: JSON.stringify({
        code: 0,
        total: 1,
        items: [{ id: '1292053', type: 'movie', title: '正常零码片', year: '2024', card_subtitle: '2024 / 美国 / 喜剧' }]
      }),
      url
    };
  };
  clearDoubanCache();
  const z1 = await call('/browse?kind=电影&genre=爱情', { fetchText: codeZeroFetch });
  const z2 = await call('/browse?kind=电影&genre=爱情', { fetchText: codeZeroFetch });
  assert.equal(z1.status, 200);
  assert.equal(z2.status, 200);
  assert.deepEqual(z1.body.results.map(r => r.title), ['正常零码片']);
  assert.equal(codeZeroCalls, 1, 'valid non-empty response with code=0 must be cached');
});

// 6. Perf C#2: /browse?playable=1 传 graceMs: 0 命中即停并中止慢源
test('Perf C#2: /browse?playable=1 uses graceMs=0 to return immediately on first playable source and abort slow sources', async () => {
  const abortedSources = [];
  const fetchText = async (url, { signal } = {}) => {
    if (url.includes('m.douban.com')) {
      return {
        body: JSON.stringify({
          total: 1,
          items: [{
            id: '50101',
            type: 'movie',
            title: '极速命中片',
            year: '2024',
            card_subtitle: '2024 / 中国大陆 / 喜剧 / 导 / 演',
            rating: { value: 8.6, count: 10000 }
          }]
        }),
        url
      };
    }
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      await new Promise(resolve => setTimeout(resolve, 15));
      return { body: JSON.stringify({ list: [makeVodItem(1, '极速命中片', { vod_year: '2024' })] }), url };
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ body: JSON.stringify({ list: [] }), url }), 5000);
      timer.unref?.();
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        abortedSources.push(source);
        reject(new Error('aborted'));
      }, { once: true });
    });
  };

  const started = Date.now();
  const res = await call('/browse?playable=1&limit=1', { fetchText });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 200);
  assert.equal(res.body.partial, false);
  assert.deepEqual(res.body.results.map(r => r.title), ['极速命中片']);
  assert.ok(elapsed < 600, `expected immediate stop without 1500ms GRACE wait, took ${elapsed}ms`);
  assert.ok(abortedSources.length >= 4, `expected slow sources aborted, got ${abortedSources.length}`);

  // Also verify wrong-year hit on fast source does NOT prematurely abort the matching-year source
  catalog.clearCache();
  clearDoubanCache();
  const yearRes = await catalog.searchTitles('同名翻拍', async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      return { body: JSON.stringify({ list: [makeVodItem(1, '同名翻拍', { vod_year: '1990' })] }), url };
    }
    if (source === 'ffzy') {
      await new Promise(resolve => setTimeout(resolve, 35));
      if (signal?.aborted) throw new Error('aborted');
      return { body: JSON.stringify({ list: [makeVodItem(2, '同名翻拍', { vod_year: '2024' })] }), url };
    }
    return { body: JSON.stringify({ list: [] }), url };
  }, undefined, { year: 2024, yearSlack: 1, graceMs: 0 });
  assert.ok(yearRes.some(group => group.some(item => item.vod_year === '2024')));
});

// 7. Perf C#4: /poster?id 预算收紧至 2.2s 且源站直取图共用 i:${id} 缓存键
test('Perf C#4: /poster?id tightens per-source timeout when fallback exists and shares i:${id} cache across widths', async () => {
  // Part A: Source image cached under i:${id}, shared across width=240 and width=480
  let binCalls = 0;
  const fetchTextShared = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source === 'ysgc') {
      return { body: JSON.stringify({ list: [makeVodItem(301, '共用缓存片', { vod_pic: 'https://img.source.example/shared.jpg' })] }), url };
    }
    return { body: JSON.stringify({ list: [] }), url };
  };
  const fetchBinaryShared = async url => {
    binCalls++;
    return { bytes: JPEG, contentType: 'image/jpeg', status: 200, url };
  };

  const w240 = await call('/poster?id=ysgc:301&width=240', { fetchText: fetchTextShared, fetchBinary: fetchBinaryShared });
  const w480 = await call('/poster?id=ysgc:301&width=480', { fetchText: fetchTextShared, fetchBinary: fetchBinaryShared });
  assert.equal(w240.status, 200);
  assert.equal(w480.status, 200);
  assert.equal(w240.headers.get('x-poster-source'), 'source');
  assert.equal(w480.headers.get('x-poster-source'), 'source');
  assert.equal(binCalls, 1, 'source-fetched poster must reuse i:${id} across ws/wm width buckets');

  // Part B: Timeout cap is tightened to <=2200ms when backup source or Douban fallback exists
  catalog.clearCache();
  clearDoubanCache();
  clearPosterCache();
  const observedTimeouts = [];
  catalog.rememberItemPosters('ysgc:302', {
    urls: ['https://slow.source.example/dead.jpg', 'https://fast.source.example/live.jpg'],
    title: '双源备选片',
    year: '2024',
    kind: '电影'
  });
  const fallbackBin = async (url, opts) => {
    observedTimeouts.push({ url, timeout: opts.timeout });
    if (url.includes('slow.source.example')) throw new Error('timeout');
    return { bytes: PNG, contentType: 'image/png', status: 200, url };
  };
  const twoSourceRes = await call('/poster?id=ysgc:302', {
    fetchText: async () => ({ body: JSON.stringify({ items: [] }), url: '' }),
    fetchBinary: fallbackBin
  });
  assert.equal(twoSourceRes.status, 200);
  assert.equal(twoSourceRes.headers.get('x-poster-source'), 'source');
  assert.ok(observedTimeouts[0].timeout <= 2200, `expected tightened timeout <=2200ms, got ${observedTimeouts[0].timeout}`);
  assert.ok(observedTimeouts[1].timeout <= 2200, `second URL with Douban fallback should also cap <=2200ms, got ${observedTimeouts[1].timeout}`);

  // Part C: Solo URL without Douban fallback keeps 4500ms budget
  clearPosterCache();
  const soloTimeouts = [];
  catalog.rememberItemPosters('ysgc:303', {
    urls: ['https://solo.source.example/only.jpg'],
    title: '',
    year: null,
    kind: null
  });
  const soloRes = await loadPoster({ id: 'ysgc:303' }, {
    fetchBinary: async (url, opts) => {
      soloTimeouts.push(opts.timeout);
      return { bytes: JPEG, contentType: 'image/jpeg', status: 200, url };
    }
  });
  assert.equal(soloRes.status, 200);
  assert.ok(soloTimeouts[0] > 2200 && soloTimeouts[0] <= 4500);

  // Part D: Douban fallback keeps separate ws/wm buckets even when requested concurrently with different widths
  clearPosterCache();
  clearDoubanCache();
  catalog.rememberItemPosters('ffzy:304', {
    urls: ['https://dead.source.example/304.jpg'],
    title: '豆瓣尺寸测试片',
    year: '2024',
    kind: '电影'
  });
  let deadTries = 0;
  const requestedDoubanSizes = [];
  const fetchTextDouban = async url => ({
    body: JSON.stringify({
      items: [{
        target_type: 'movie',
        target: {
          id: '35267208',
          type: 'movie',
          title: '豆瓣尺寸测试片',
          year: '2024',
          cover_url: 'https://img3.doubanio.com/view/photo/l_ratio_poster/public/p2885955777.jpg'
        }
      }]
    }),
    url
  });
  const fetchBinDouban = async url => {
    if (url.includes('dead.source.example')) {
      deadTries++;
      await new Promise(resolve => setTimeout(resolve, 20));
      throw new Error('dead');
    }
    requestedDoubanSizes.push(url);
    if (url.includes('m_ratio_poster')) return { bytes: WEBP, contentType: 'image/webp', status: 200, url };
    return { bytes: PNG, contentType: 'image/png', status: 200, url };
  };
  const [fbSmall, fbMed] = await Promise.all([
    call('/poster?id=ffzy:304&width=240', { fetchText: fetchTextDouban, fetchBinary: fetchBinDouban }),
    call('/poster?id=ffzy:304&width=480', { fetchText: fetchTextDouban, fetchBinary: fetchBinDouban })
  ]);
  assert.equal(deadTries, 1, 'concurrent ws/wm fallback must probe dead source only once');
  assert.equal(fbSmall.status, 200);
  assert.equal(fbMed.status, 200);
  assert.equal(fbSmall.headers.get('content-type'), 'image/png');
  assert.equal(fbMed.headers.get('content-type'), 'image/webp');
  assert.equal(fbSmall.headers.get('x-poster-source'), 'douban_fallback');
  assert.equal(fbMed.headers.get('x-poster-source'), 'douban_fallback');
  assert.ok(requestedDoubanSizes.some(u => u.includes('s_ratio_poster')));
  assert.ok(requestedDoubanSizes.some(u => u.includes('m_ratio_poster')));
});

// 8. P2 细节全覆盖
test('P2: /people?id validates Douban person ID before catalog.parseId and /similar+/info accept kind=剧集', async () => {
  for (const bad of ['abc', 'ffzy:123', '12', '1234a']) {
    const res = await call(`/people${q({ id: bad })}`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.error.code, 'invalid_parameter', bad);
    assert.match(res.body.error.message, /豆瓣影人数字编号/, bad);
  }
  const tooLong = await call('/people?id=1234567890123');
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.code, 'invalid_parameter');
  // /detail still returns invalid_id for non-source IDs
  assert.equal((await call('/detail?id=abc')).body.error.code, 'invalid_id');

  // /similar and /info accept kind="剧集" and resolve tv (not movie)
  const fetchText = async url => {
    if (url.includes('/search/movie')) {
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '700001', type: 'movie', title: '三体', year: '2023', card_subtitle: '2023 / 中国大陆 / 科幻' } },
            { target_type: 'tv', target: { id: '700002', type: 'tv', title: '三体', year: '2023', card_subtitle: '2023 / 中国大陆 / 科幻' } }
          ]
        }),
        url
      };
    }
    if (url.includes('/movie/700002/recommendations')) {
      return { body: JSON.stringify([{ id: '700003', type: 'tv', title: '流浪地球剧版', card_subtitle: '2024 / 中国大陆 / 科幻' }]), url };
    }
    if (url.includes('/movie/700002')) {
      return { body: JSON.stringify({ id: '700002', type: 'tv', title: '三体', year: '2023', genres: ['科幻'], episodes_count: 30 }), url };
    }
    throw new Error(`unexpected ${url}`);
  };

  const sim = await call(`/similar${q({ title: '三体', year: '2023', kind: '剧集' })}`, { fetchText });
  assert.equal(sim.status, 200);
  assert.equal(sim.body.source.douban_id, '700002');

  const inf = await call(`/info${q({ title: '三体', year: '2023', kind: '剧集' })}`, { fetchText });
  assert.equal(inf.status, 200);
  assert.equal(inf.body.douban_id, '700002');
  assert.equal(inf.body.episode_count, 30);
});

test('P2: /people kind=动漫 matches anime movies without changing global inferDoubanKind, and foreign names survive subject_suggest outage', async () => {
  // Global inferDoubanKind must still classify animation movies as 电影
  assert.equal(inferDoubanKind({ type: 'movie' }, ['动画', '奇幻']), '电影');
  assert.equal(inferDoubanKind({ type: 'tv' }, ['动画', '奇幻']), '动漫');

  const fetchText = async url => {
    if (url.includes('subject_suggest')) throw new Error('suggest blocked');
    if (url.includes('/search/movie') && url.includes('Christopher')) {
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '3541415', type: 'movie', title: '盗梦空间', card_subtitle: '2010 / 美国 英国 / 剧情 科幻 / 克里斯托弗·诺兰 / 莱昂纳多·迪卡普里奥' } }
          ]
        }),
        url
      };
    }
    if (url.includes('/movie/3541415/credits')) {
      return {
        body: JSON.stringify({
          items: [
            { id: '1054524', name: '克里斯托弗·诺兰', latin_name: 'Christopher Nolan', roles: ['导演', '编剧'] }
          ]
        }),
        url
      };
    }
    if (url.includes('/celebrity/1054524/works')) {
      return {
        body: JSON.stringify({
          total: 1,
          works: [
            { roles: ['导演'], work: { id: '3541415', type: 'movie', title: '盗梦空间', year: '2010', genres: ['剧情', '科幻'], rating: { value: 9.4, count: 2200000 } } }
          ]
        }),
        url
      };
    }
    if (url.includes('/celebrity/1054439/works')) {
      return {
        body: JSON.stringify({
          total: 2,
          works: [
            { roles: ['导演'], work: { id: '1291561', type: 'movie', title: '千与千寻', year: '2001', genres: ['动画', '奇幻'], rating: { value: 9.4, count: 2500000 } } },
            { roles: ['演员'], work: { id: '4167113', type: 'movie', title: '久石让音乐会', year: '2008', genres: ['纪录片', '音乐'], rating: { value: 9.7, count: 15000 } } }
          ]
        }),
        url
      };
    }
    if (url.includes('/celebrity/1054439')) {
      return { body: JSON.stringify({ id: '1054439', name: '宫崎骏' }), url };
    }
    throw new Error(`unexpected ${url}`);
  };

  // Foreign name works even when subject_suggest fails and card_subtitle has Chinese name only
  const nolan = await call(`/people${q({ name: 'Christopher Nolan', role: '导演' })}`, { fetchText });
  assert.equal(nolan.status, 200);
  assert.equal(nolan.body.person.id, '1054524');
  assert.equal(nolan.body.person.name, '克里斯托弗·诺兰');
  assert.deepEqual(nolan.body.results.map(r => r.title), ['盗梦空间']);

  // /people?id=1054439&kind=动漫 matches anime movie 千与千寻 AND recovers person.name='宫崎骏' via /celebrity/{id}
  const miyazaki = await call(`/people${q({ id: '1054439', kind: '动漫' })}`, { fetchText });
  assert.equal(miyazaki.status, 200);
  assert.equal(miyazaki.body.person.name, '宫崎骏');
  assert.deepEqual(miyazaki.body.results.map(r => r.title), ['千与千寻']);
  assert.equal(miyazaki.body.results[0].kind, '电影');

  // When /celebrity/{id} is unavailable/fails, /people?id still succeeds with person.name = null
  clearDoubanCache();
  const coldNull = await call('/people?id=2233445', {
    fetchText: async url => {
      if (url.includes('/celebrity/2233445/works')) {
        return {
          body: JSON.stringify({
            total: 1,
            works: [{ roles: ['导演'], work: { id: '800001', type: 'movie', title: '测试片', year: '2024', genres: ['剧情'], rating: { value: 8.1, count: 1000 } } }]
          }),
          url
        };
      }
      throw makeHttpError(404);
    }
  });
  assert.equal(coldNull.status, 200);
  assert.equal(coldNull.body.person.id, '2233445');
  assert.equal(coldNull.body.person.name, null);
  assert.deepEqual(coldNull.body.results.map(r => r.title), ['测试片']);

  // When /celebrity/{id} hangs, /people?id bounds wait time, aborts the hanging lookup, and returns person.name = null
  clearDoubanCache();
  let celebAborted = false;
  const startedHang = Date.now();
  const hungCeleb = await call('/people?id=3344556', {
    fetchText: async (url, { signal } = {}) => {
      if (url.includes('/celebrity/3344556/works')) {
        return {
          body: JSON.stringify({
            total: 1,
            works: [{ roles: ['演员'], work: { id: '800002', type: 'movie', title: '不阻塞测试片', year: '2024', genres: ['剧情'], rating: { value: 8.0, count: 1000 } } }]
          }),
          url
        };
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          celebAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    }
  });
  assert.equal(hungCeleb.status, 200);
  assert.equal(hungCeleb.body.person.name, null);
  assert.equal(celebAborted, true, 'hanging /celebrity/{id} lookup must be aborted');
  assert.ok(Date.now() - startedHang < 800, 'hanging /celebrity/{id} must not stall /people');

  // Following 409 people_path reuses cached person.name with 0 extra /celebrity/{id} calls
  clearDoubanCache();
  let celebCallsAfter409 = 0;
  const ambigFetch = async url => {
    if (url.includes('subject_suggest')) return { body: '[]', url };
    if (url.includes('/search/movie')) {
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '500001', type: 'movie', title: '片甲', card_subtitle: '2020 / 中国大陆 / 喜剧 / 导 / 李明' } },
            { target_type: 'movie', target: { id: '500002', type: 'movie', title: '片乙', card_subtitle: '2021 / 中国大陆 / 动作 / 导 / 李明' } }
          ]
        }),
        url
      };
    }
    if (url.includes('/movie/500001/credits')) return { body: JSON.stringify({ items: [{ id: '4455667', name: '李明', roles: ['演员'] }] }), url };
    if (url.includes('/movie/500002/credits')) return { body: JSON.stringify({ items: [{ id: '4455668', name: '李明', roles: ['演员'] }] }), url };
    if (url.includes('/celebrity/4455667/works')) {
      return { body: JSON.stringify({ total: 1, works: [{ roles: ['演员'], work: { id: '500001', type: 'movie', title: '片甲', year: '2020', genres: ['喜剧'] } }] }), url };
    }
    if (url.includes('/celebrity/4455667')) {
      celebCallsAfter409++;
      return { body: JSON.stringify({ id: '4455667', name: '李明' }), url };
    }
    throw makeHttpError(404);
  };
  const r409 = await call(`/people${q({ name: '李明' })}`, { fetchText: ambigFetch });
  assert.equal(r409.status, 409);
  const chosenPath = r409.body.error.candidates[0].people_path.replace('/api/v1', '');
  const rChosen = await call(chosenPath, { fetchText: ambigFetch });
  assert.equal(rChosen.status, 200);
  assert.equal(rChosen.body.person.name, '李明');
  assert.equal(celebCallsAfter409, 0, '409 follow-up should resolve person.name from cache without extra /celebrity call');
});

test('P2: /people sort=mixed paginates stably across >50 works without reshuffle drift, and filtered browse/charts short-circuit past scan window', async () => {
  // Build 60 works where the highest-scoring work sits at index 55 (second batch start=50)
  const makeWork = (idx, rating, count) => ({
    roles: ['导演'],
    work: {
      id: String(900000 + idx),
      type: 'movie',
      title: `作品${idx}`,
      year: '2020',
      genres: ['剧情'],
      rating: { value: rating, count }
    }
  });
  const batch0 = Array.from({ length: 50 }, (_, i) => makeWork(i, 7.0 + (i % 10) * 0.1, 1000 + i * 10));
  const batch50 = Array.from({ length: 10 }, (_, i) => makeWork(50 + i, i === 5 ? 9.8 : 6.5, i === 5 ? 500000 : 1000));

  const fetchWorks = async url => {
    if (url.includes('/celebrity/6677889/works')) {
      const start = Number(new URL(url).searchParams.get('start') || 0);
      return {
        body: JSON.stringify({
          total: 60,
          celebrity: { name: '高产导演' },
          works: start === 0 ? batch0 : batch50
        }),
        url
      };
    }
    throw makeHttpError(404);
  };

  const p1 = await call('/people?id=6677889&sort=mixed&limit=10&page=1', { fetchText: fetchWorks });
  const p2 = await call('/people?id=6677889&sort=mixed&limit=10&page=2', { fetchText: fetchWorks });
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.equal(p1.body.person.name, '高产导演');
  assert.equal(p1.body.total, 60);
  assert.equal(p2.body.total, 60, 'total must not jump between page 1 and page 2');
  assert.equal(p1.body.results[0].title, '作品55', 'top-ranked work from second 50-item batch appears stably on page 1');
  const ids1 = new Set(p1.body.results.map(r => r.douban_id));
  for (const item of p2.body.results) {
    assert.ok(!ids1.has(item.douban_id), `page 2 must not duplicate item ${item.douban_id} from page 1`);
  }

  // Scan-window short-circuit: 0 upstream calls when offset >= maxScanItems
  let upstreamHits = 0;
  const countFetcher = async () => {
    upstreamHits++;
    throw new Error('should not fetch past scan window');
  };
  const browsePast = await call('/browse?kind=电影&family=1&limit=24&page=6', { fetchText: countFetcher });
  assert.equal(browsePast.status, 200);
  assert.deepEqual(browsePast.body.results, []);
  assert.equal(browsePast.body.has_more, false);

  const chartPast = await call('/charts?name=top250&family=1&limit=24&page=5', { fetchText: countFetcher });
  assert.equal(chartPast.status, 200);
  assert.deepEqual(chartPast.body.results, []);
  assert.equal(chartPast.body.has_more, false);
  assert.equal(upstreamHits, 0);

  // Within scan window boundary: page=5&limit=24 (offset=96..120) hits exact 120-item window and reports has_more=false
  clearDoubanCache();
  const fullWindowFetcher = async url => {
    const start = Number(new URL(url).searchParams.get('start') || 0);
    const items = Array.from({ length: 24 }, (_, i) => ({
      id: String(700000 + start + i),
      type: 'movie',
      title: `窗内片${start + i}`,
      year: '2024',
      card_subtitle: '2024 / 美国 / 剧情',
      rating: { value: 8.5, count: 5000 }
    }));
    return { body: JSON.stringify({ total: 500, items }), url };
  };
  const edgePage5 = await call('/browse?kind=电影&family=1&limit=24&page=5', { fetchText: fullWindowFetcher });
  assert.equal(edgePage5.status, 200);
  assert.equal(edgePage5.body.results.length, 24);
  assert.equal(edgePage5.body.has_more, false, 'page 5 of limit 24 ends at exact 120-item scan ceiling');
});

test('P2: catalog.summarize([item]) preserves multi-source backup poster URLs cached by earlier /search', async () => {
  const rows = {
    ysgc: [makeVodItem(101, '多源海报片', { vod_year: '2024', vod_pic: 'https://dead.ysgc.example/101.jpg' })],
    ffzy: [makeVodItem(202, '多源海报片', { vod_year: '2024', vod_pic: 'https://live.ffzy.example/202.jpg' })]
  };
  const fetchText = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      const query = new URL(url).searchParams;
      const list = (rows[source] || []).filter(item =>
        query.has('ids') ? String(item.vod_id) === query.get('ids') : item.vod_name.includes(query.get('wd'))
      );
      return { body: JSON.stringify({ list }), url };
    }
    if (url.includes('cdn.example')) return { body: PLAYLIST, url };
    throw new Error('douban unused');
  };

  // 1. /search caches both ysgc & ffzy poster URLs under ysgc:101
  const s = await call(`/search${q({ q: '多源海报片' })}`, { fetchText });
  assert.equal(s.status, 200);
  assert.equal(s.body.results[0].id, 'ysgc:101');
  assert.equal(catalog.getItemPosters('ysgc:101').urls.length, 2);

  // 2. /detail and /play call summarize([item]) on single ysgc:101 — must NOT wipe ffzy backup URL
  const d = await call('/detail?id=ysgc:101', { fetchText });
  assert.equal(d.status, 200);
  const p = await call('/play?id=ysgc:101', { fetchText });
  assert.equal(p.status, 200);
  assert.deepEqual(catalog.getItemPosters('ysgc:101').urls, [
    'https://dead.ysgc.example/101.jpg',
    'https://live.ffzy.example/202.jpg'
  ]);

  // 3. /poster?id=ysgc:101 seamlessly falls back to ffzy's live poster URL
  const posterRes = await call('/poster?id=ysgc:101', {
    fetchText,
    fetchBinary: async url => {
      if (url.includes('dead.ysgc.example')) throw new Error('dead');
      return { bytes: PNG, contentType: 'image/png', status: 200, url };
    }
  });
  assert.equal(posterRes.status, 200);
  assert.equal(posterRes.headers.get('x-poster-source'), 'source');
  assert.deepEqual(posterRes.bytes, PNG);
});

test('P2: docs.mjs guide and openapi stay aligned with v1.10.2 routes, binary poster, error codes, and deduplicated utils', async () => {
  const guide = (await call('/guide')).body;
  const spec = (await call('/openapi.json')).body;

  // Guide poster_path list includes charts/similar/people/info
  for (const name of ['charts', 'similar', 'people', 'info']) {
    assert.match(guide, new RegExp(`\`${name}\`[\\s\\S]*poster_path`));
  }
  // Guide error code table includes 400 param errors, not_hls (404), and busy (503)
  for (const code of ['missing_parameter', 'unknown_parameter', 'invalid_parameter', 'invalid_id', 'not_hls', 'busy']) {
    assert.ok(guide.includes(`\`${code}\``), `guide missing error code ${code}`);
  }

  // OpenAPI /filters omits 404 and 502
  const filterResponses = spec.paths['/api/v1/filters'].get.responses;
  assert.ok(filterResponses['200']);
  assert.ok(filterResponses['400']);
  assert.equal(filterResponses['404'], undefined);
  assert.equal(filterResponses['502'], undefined);

  // OpenAPI Douban endpoints do not say 资源站没有响应 in 502 description
  for (const path of ['/api/v1/browse', '/api/v1/charts', '/api/v1/similar', '/api/v1/people', '/api/v1/info']) {
    const desc502 = spec.paths[path].get.responses['502'].description;
    assert.doesNotMatch(desc502, /资源站没有响应/, path);
    assert.match(desc502, /豆瓣/, path);
  }

  // OpenAPI /poster marks binary response with contentEncoding: 'binary'
  const posterSchema = spec.paths['/api/v1/poster'].get.responses['200'].content['image/*'].schema;
  assert.equal(posterSchema.type, 'string');
  assert.equal(posterSchema.contentEncoding, 'binary');

  // Shared helpers sanity
  assert.equal(cleanText('<b>Hello</b> &amp; &nbsp; World'), 'Hello & World');
  assert.equal(buildQueryPath('/play', { title: '测试', year: null, empty: '' }), '/api/v1/play?title=%E6%B5%8B%E8%AF%95');

  // Zero node:* imports across all 6 shared server-api modules, and no duplicate validApiYear in api.mjs
  for (const file of [
    'server-api/http-utils.mjs',
    'server-api/douban.mjs',
    'server-api/poster.mjs',
    'server-api/catalog.mjs',
    'server-api/api.mjs',
    'server-api/docs.mjs'
  ]) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, file);
  }
  const apiSrc = await readFile(new URL('../server-api/api.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(apiSrc, /function validApiYear\b/);
});
