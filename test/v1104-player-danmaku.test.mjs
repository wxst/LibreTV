import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const reads = new Map();
  return {
    map,
    reads,
    getItem(key) {
      reads.set(key, (reads.get(key) || 0) + 1);
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); }
  };
}

// ---------------------------------------------------------------------------
// 1. UX C#6: js/source-ranking.js & player.html slimming
// ---------------------------------------------------------------------------
test('v1.10.4 UX C#6: player.html loads lightweight source-ranking.js matching source-health.js', async () => {
  const [playerHtml, indexHtml, diagHtml, configSrc, rankingSrc, healthSrc] = await Promise.all([
    read('player.html'),
    read('index.html'),
    read('diagnostics.html'),
    read('js/config.js'),
    read('js/source-ranking.js'),
    read('js/source-health.js')
  ]);

  assert.match(playerHtml, /<script src="js\/source-ranking\.js" defer><\/script>/);
  assert.doesNotMatch(playerHtml, /js\/source-health\.js/);
  assert.match(playerHtml, /<meta name="theme-color" content="#07070d">/);
  assert.ok(Buffer.byteLength(rankingSrc, 'utf8') < 4096, 'source-ranking.js should stay lightweight (< 4 KB)');
  assert.ok(Buffer.byteLength(rankingSrc, 'utf8') * 10 < Buffer.byteLength(healthSrc, 'utf8'));

  // index.html & diagnostics.html keep loading source-health.js without needing source-ranking.js
  assert.match(indexHtml, /js\/source-health\.js/);
  assert.doesNotMatch(indexHtml, /js\/source-ranking\.js/);
  assert.match(diagHtml, /js\/source-health\.js/);
  assert.doesNotMatch(diagHtml, /js\/source-ranking\.js/);

  const history = {
    s0: [{ day: '2026-12-30', status: 'ok', latencyMs: 120 }],
    s1: [{ day: '2026-12-30', status: 'failed', latencyMs: 500 }],
    s2: [{ day: '2026-12-30', status: 'ok', latencyMs: 20 }]
  };
  const benchmark = {
    results: {
      s0: { ok: true, kbps: 400 },
      s1: { ok: false, kbps: 0 },
      s2: { ok: true, kbps: 4000 }
    }
  };
  const initData = {
    sourceHealthHistoryV1: JSON.stringify(history),
    sourceBenchmarkV1: JSON.stringify(benchmark)
  };

  // Run source-ranking.js standalone (with config.js)
  const rankStorage = makeStorage(initData);
  const rankSandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true, connection: {} },
    location: { origin: 'https://tv.example', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: rankStorage,
    LibreExperience: { qualityScore: id => (id === 's0' ? 2 : 0) }
  };
  rankSandbox.window = rankSandbox;
  vm.createContext(rankSandbox);
  vm.runInContext(configSrc, rankSandbox);
  vm.runInContext(rankingSrc, rankSandbox);

  rankStorage.reads.clear();
  const rankedByLight = plain(rankSandbox.window.SourceAutopilot.rank(['s0', 's1', 's2', 's3']));
  assert.equal(rankStorage.reads.get('sourceHealthHistoryV1'), 1, 'rank() must read history once');
  assert.equal(rankStorage.reads.get('sourceBenchmarkV1'), 1, 'rank() must read benchmark once');
  assert.deepEqual(rankedByLight, ['s2', 's0', 's1', 's3']);

  // Run source-health.js without preloading source-ranking.js: must match exactly
  const healthStorage = makeStorage(initData);
  const healthSandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true, connection: {} },
    location: { origin: 'https://tv.example', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: healthStorage,
    LibreExperience: { qualityScore: id => (id === 's0' ? 2 : 0) }
  };
  healthSandbox.window = healthSandbox;
  vm.createContext(healthSandbox);
  vm.runInContext(configSrc, healthSandbox);
  vm.runInContext(healthSrc, healthSandbox);

  const rankedByFull = plain(healthSandbox.window.SourceAutopilot.rank(['s0', 's1', 's2', 's3']));
  assert.deepEqual(rankedByLight, rankedByFull);
  for (const id of ['s0', 's1', 's2', 's3']) {
    assert.equal(
      rankSandbox.window.SourceAutopilot.score(id),
      healthSandbox.window.SourceAutopilot.score(id)
    );
  }
  assert.equal(
    rankSandbox.window.SourceRanking.HISTORY_KEY,
    'sourceHealthHistoryV1'
  );
  assert.equal(
    rankSandbox.window.SourceRanking.BENCHMARK_STORE_KEY,
    'sourceBenchmarkV1'
  );

  // Loading source-health.js after source-ranking.js preserves full SourceAutopilot/SourceHealth/SourceBenchmark
  vm.runInContext(healthSrc, rankSandbox);
  assert.equal(typeof rankSandbox.window.SourceHealth?.run, 'function');
  assert.equal(typeof rankSandbox.window.SourceBenchmark?.optimize, 'function');
  assert.equal(typeof rankSandbox.window.SourceAutopilot?.run, 'function');
  assert.deepEqual(plain(rankSandbox.window.SourceAutopilot.rank(['s0', 's1', 's2', 's3'])), rankedByFull);
});

// ---------------------------------------------------------------------------
// 2. P2 #26 + UX C#5: js/danmaku.js
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #26 & UX C#5: DecompressionStream scoped to iQiyi, window lazy load, incremental thin, 120s prefetch', async () => {
  const danmakuSrc = await read('js/danmaku.js');

  // 2a) Without DecompressionStream: QQ JSON danmaku still loads; iQiyi safely returns empty
  const qqRequests = [];
  const noDecompSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      qqRequests.push(url);
      if (url.includes('360kan.com')) {
        return new Response(JSON.stringify({
          data: {
            longData: {
              rows: [{
                titleTxt: '腾讯测试',
                cat_id: 2,
                year: '2026',
                seriesPlaylinks: ['https://v.qq.com/x/cover/abc/v0001.html']
              }]
            }
          }
        }), { status: 200 });
      }
      if (url.includes('barrage/base/')) {
        return new Response(JSON.stringify({
          segment_index: { '0': { segment_start: 0, segment_name: '0.json' } }
        }), { status: 200 });
      }
      if (url.includes('barrage/segment/')) {
        return new Response(JSON.stringify({
          barrage_list: [{ content: '老浏览器也能看', time_offset: 1000, up_count: 5 }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    window: {}
  };
  vm.createContext(noDecompSandbox);
  vm.runInContext(danmakuSrc, noDecompSandbox);
  const qqResult = await noDecompSandbox.window.Danmaku.load({ title: '腾讯测试', year: '2026', kind: 'tv', index: 0 });
  assert.ok(qqResult, 'QQ danmaku must load when DecompressionStream is undefined');
  assert.equal(qqResult.site, 'qq');
  assert.equal(qqResult.raw.length, 1);

  // iQiyi without DecompressionStream returns null without fetching .z bullet files
  const iqNoDecompUrls = [];
  noDecompSandbox.fetch = async url => {
    iqNoDecompUrls.push(url);
    if (url.includes('360kan.com')) {
      return new Response(JSON.stringify({
        data: {
          longData: {
            rows: [{
              titleTxt: '爱奇艺降级',
              cat_id: 1,
              year: '2026',
              playlinks: { qiyi: 'https://www.iqiyi.com/v_123abc.html' }
            }]
          }
        }
      }), { status: 200 });
    }
    return new Response('', { status: 200 });
  };
  assert.equal(await noDecompSandbox.window.Danmaku.load({ title: '爱奇艺降级', year: '2026', kind: 'movie', index: 0 }), null);
  assert.equal(iqNoDecompUrls.some(u => u.includes('cmts.iqiyi.com')), false);

  // 2b) iQiyi with unknown duration uses bounded window + lazy loadAround with 120s prefetch
  const iqUrls = [];
  class FakeDecompressionStream {
    constructor() {}
  }
  const iqSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    DecompressionStream: FakeDecompressionStream,
    Response: class MockResponse {
      constructor(body) { this._body = body; this.ok = true; this.status = 200; }
      async text() {
        if (this._body === 'decompressed') {
          return '<danmu><bulletInfo><content>爱奇艺弹幕</content><showTime>10</showTime><likeCount>3</likeCount></bulletInfo></danmu>';
        }
        return String(this._body ?? '');
      }
    },
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      iqUrls.push(url);
      if (url.includes('360kan.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              longData: {
                rows: [{
                  titleTxt: '爱奇艺窗口测试',
                  cat_id: 1,
                  year: '2026',
                  playlinks: { qiyi: 'https://www.iqiyi.com/v_999xyz.html' }
                }]
              }
            }
          })
        };
      }
      if (url.includes('pcw-api.iq.com/api/decode/')) {
        return { ok: true, status: 200, text: async () => '{"data":"12345678901234"}' };
      }
      return {
        ok: true,
        status: 200,
        body: { pipeThrough: () => 'decompressed' }
      };
    },
    window: {}
  };
  vm.createContext(iqSandbox);
  vm.runInContext(danmakuSrc, iqSandbox);
  const iqResult = await iqSandbox.window.Danmaku.load({ title: '爱奇艺窗口测试', year: '2026', kind: 'movie', duration: 0, from: 0 });
  assert.ok(iqResult);
  const initialBullets = iqUrls.filter(u => u.includes('cmts.iqiyi.com'));
  assert.equal(initialBullets.length, 3, 'unknown-duration iQiyi must fetch bounded 3 chunks (0..15m), not 24');
  assert.equal(typeof iqResult.loadAround, 'function');
  // At 12:50 (770s), 130s remain before chunk 3 (900s) -> should NOT prefetch
  assert.equal(await iqResult.loadAround(770, 0), 0);
  assert.equal(iqUrls.filter(u => u.includes('cmts.iqiyi.com')).length, 3);
  // At 13:10 (790s), 110s remain (< 120s) -> MUST prefetch chunk 3+
  const addedIq = await iqResult.loadAround(790, 0);
  assert.ok(addedIq > 0);
  const afterPrefetch = iqUrls.filter(u => u.includes('cmts.iqiyi.com'));
  assert.ok(afterPrefetch.some(u => u.endsWith('_300_4.z')), 'must prefetch next iQiyi chunk');

  // 2c) MangoTV prefetches when < 120s remain before window end (e.g. 10:50 with 0..11 fetched)
  const mgtvFetchedMinutes = [];
  const mgtvSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    fetch: async () => new Response(JSON.stringify({
      data: {
        longData: {
          rows: [{
            titleTxt: '芒果预取测试',
            cat_id: 2,
            year: '2026',
            seriesPlaylinks: ['https://www.mgtv.com/b/10/20.html']
          }]
        }
      }
    }), { status: 200 }),
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('episode/list')) return { data: { list: [] } };
        if (url.includes('rdbarrage')) {
          const min = Number(new URL(url).searchParams.get('time')) / 60000;
          mgtvFetchedMinutes.push(min);
          return { data: { items: [{ content: `m${min}`, time: min * 60000 + 500, up: 1 }] } };
        }
        return { data: {} };
      }
    }
  };
  vm.createContext(mgtvSandbox);
  vm.runInContext(danmakuSrc, mgtvSandbox);
  const mgResult = await mgtvSandbox.window.Danmaku.load({ title: '芒果预取测试', year: '2026', kind: 'tv', duration: 0, from: 0 });
  assert.ok(mgResult);
  assert.equal(mgtvFetchedMinutes.length, 12);
  // At 9:50 (590s), 130s left until minute 12 (720s) -> do not prefetch
  assert.equal(await mgResult.loadAround(590, 0), 0);
  assert.equal(mgtvFetchedMinutes.length, 12);
  // At 10:50 (650s), only 70s left until minute 12 (720s) -> MUST prefetch next window
  const prefetchedCount = await mgResult.loadAround(650, 0);
  assert.ok(prefetchedCount > 0, 'MangoTV must prefetch when < 120s remain before window end');
  assert.ok(mgtvFetchedMinutes.includes(12));

  // 2d) onPartial avoids partialChunks.flat() and incrementally thins new segments identically to full thin()
  let nowMs = 1000;
  const partials = [];
  const segSandbox = {
    console,
    URL,
    Date: { now: () => nowMs },
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      if (url.includes('360kan.com')) {
        return new Response(JSON.stringify({
          data: {
            longData: {
              rows: [{
                titleTxt: '增量弹幕',
                cat_id: 2,
                year: '2026',
                seriesPlaylinks: ['https://v.qq.com/x/cover/abc/s001.html']
              }]
            }
          }
        }), { status: 200 });
      }
      if (url.includes('barrage/base/')) {
        return new Response(JSON.stringify({
          segment_index: {
            '0': { segment_start: 0, segment_name: '0.json' },
            '1': { segment_start: 60000, segment_name: '1.json' },
            '2': { segment_start: 120000, segment_name: '2.json' }
          }
        }), { status: 200 });
      }
      if (url.includes('/0.json')) {
        return new Response(JSON.stringify({
          barrage_list: Array.from({ length: 40 }, (_, i) => ({
            content: i === 0 ? '重复弹幕' : `甲${i}`,
            time_offset: i * 1000 + 100,
            up_count: i
          }))
        }), { status: 200 });
      }
      if (url.includes('/1.json')) {
        await new Promise(resolve => setTimeout(resolve, 10));
        nowMs += 2000;
        return new Response(JSON.stringify({
          barrage_list: Array.from({ length: 40 }, (_, i) => ({
            content: i === 0 ? '乙首' : `乙${i}`,
            time_offset: 60000 + i * 1000 + 100,
            up_count: i
          }))
        }), { status: 200 });
      }
      if (url.includes('/2.json')) {
        await new Promise(resolve => setTimeout(resolve, 25));
        nowMs += 2000;
        return new Response(JSON.stringify({
          barrage_list: Array.from({ length: 40 }, (_, i) => ({
            content: i === 0 ? '丙首' : `丙${i}`,
            time_offset: 120000 + i * 1000 + 100,
            up_count: i
          }))
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    window: {}
  };
  vm.createContext(segSandbox);
  vm.runInContext(danmakuSrc, segSandbox);
  let normCount = 0;
  segSandbox.__countNorm = () => { normCount++; };
  vm.runInContext(`
    const _origNorm = String.prototype.normalize;
    String.prototype.normalize = function(...args) {
      globalThis.__countNorm();
      return _origNorm.apply(this, args);
    };
  `, segSandbox);
  const partialThinnedCounts = [];
  const segResult = await segSandbox.window.Danmaku.load({
    title: '增量弹幕',
    year: '2026',
    kind: 'tv',
    onPartial: partial => {
      partials.push(partial);
      partialThinnedCounts.push(segSandbox.window.Danmaku.thin(partial.raw, 2).length);
    }
  });
  const normDuringPartialsAndLoad = normCount;
  assert.ok(partials.length >= 2);
  assert.ok(partials[0].raw.length < partials[partials.length - 1].raw.length, 'each partial snapshot preserves its own length');
  assert.ok(partialThinnedCounts[0] < partialThinnedCounts.at(-1), 'partial thinned output grows across segments');
  // Calling thin(segResult.raw, 2) after partials must hit cache for already-processed chunks
  const incrementalFinal = plain(segSandbox.window.Danmaku.thin(segResult.raw, 2));
  assert.equal(normCount, normDuringPartialsAndLoad, 'final thin(result.raw, 2) reuses cached per-segment thinning');
  // Calling fresh thin([...segResult.raw], 2) must match exactly and re-normalize every item
  const normBeforeFresh = normCount;
  const freshFinal = plain(segSandbox.window.Danmaku.thin([...segResult.raw], 2));
  assert.ok(normCount > normBeforeFresh);
  assert.deepEqual(incrementalFinal, freshFinal, 'incremental thin must match full thin output exactly');
  assert.doesNotMatch(danmakuSrc, /partialChunks\.flat\(\)/);

  // Verify out-of-order segment arrival also matches full thin() exactly (including 10s cross-boundary dedupe)
  const oooSandbox = {
    console,
    URL,
    Date: { now: () => 5000 },
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      if (url.includes('360kan.com')) {
        return new Response(JSON.stringify({
          data: {
            longData: {
              rows: [{
                titleTxt: '乱序弹幕',
                cat_id: 2,
                year: '2026',
                seriesPlaylinks: ['https://v.qq.com/x/cover/abc/ooo.html']
              }]
            }
          }
        }), { status: 200 });
      }
      if (url.includes('barrage/base/')) {
        return new Response(JSON.stringify({
          segment_index: {
            '0': { segment_start: 0, segment_name: 'a.json' },
            '1': { segment_start: 60000, segment_name: 'b.json' }
          }
        }), { status: 200 });
      }
      if (url.includes('/a.json')) {
        return new Response(JSON.stringify({
          barrage_list: [{ content: '边界重复', time_offset: 58000, up_count: 1 }]
        }), { status: 200 });
      }
      if (url.includes('/b.json')) {
        return new Response(JSON.stringify({
          barrage_list: [
            { content: '边界重复', time_offset: 61000, up_count: 10 },
            { content: '替补弹幕', time_offset: 61000, up_count: 5 }
          ]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    window: {}
  };
  vm.createContext(oooSandbox);
  vm.runInContext(danmakuSrc, oooSandbox);
  const oooResult = await oooSandbox.window.Danmaku.load({
    title: '乱序弹幕',
    year: '2026',
    kind: 'tv',
    from: 62, // fetches b.json (60s) before a.json (0s)
    onPartial: partial => oooSandbox.window.Danmaku.thin(partial.raw, 1)
  });
  const oooInc = plain(oooSandbox.window.Danmaku.thin(oooResult.raw, 1));
  const oooFresh = plain(oooSandbox.window.Danmaku.thin([...oooResult.raw], 1));
  assert.deepEqual(oooInc, oooFresh, 'out-of-order incremental thin must match full thin with cross-boundary dedupe');
  assert.ok(oooInc.some(item => item.text === '替补弹幕'), 'runner-up at 61s promoted after 58s dedupes 61s duplicate');
});

// ---------------------------------------------------------------------------
// 3. P2 #28: js/source-availability.js ref-counted shared pending abort
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #28: source-availability ref-counts shared pending subscribers and aborts only at 0', async () => {
  const [configSrc, availSrc] = await Promise.all([read('js/config.js'), read('js/source-availability.js')]);
  const storage = makeStorage({ selectedAPIs: JSON.stringify(['s1', 's2']) });
  let resolveFetch;
  let seenSignal = null;
  let fetchCount = 0;

  const sandbox = {
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    document: { addEventListener() {} },
    window: { localStorage: storage, addEventListener() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.DEFAULT_SELECTED_APIS = ['s1', 's2'];
  sandbox.window.API_SITES = {
    s1: { api: 'https://s1.example' },
    s2: { api: 'https://s2.example' }
  };
  sandbox.window.getApiSearchContext = id => ({ apiBaseUrl: `https://${id}.example` });
  sandbox.window.fetchVodApiJson = (_url, _headers, signal) => {
    fetchCount++;
    seenSignal = signal;
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
      resolveFetch = resolve;
    });
  };
  vm.runInContext(availSrc, sandbox);
  const api = sandbox.window.SourceAvailability;

  // Case A: Card A aborts while Card B still waits -> Card A resolves null, upstream NOT aborted, Card B gets true
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  let wantedA = true;
  const pA = api.check({ title: '共享片', year: '2026', kind: 'movie', signal: ctrlA.signal, isWanted: () => wantedA });
  const pB = api.check({ title: '共享片', year: '2026', kind: 'movie', signal: ctrlB.signal, isWanted: () => true });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(fetchCount, 1, 'identical titles share one upstream request');

  wantedA = false;
  ctrlA.abort();
  assert.equal(await pA, null);
  assert.equal(seenSignal.aborted, false, 'aborting one subscriber must NOT abort shared upstream request');

  resolveFetch({
    list: [{ vod_name: '共享片', vod_year: '2026', type_name: '剧情片', vod_play_url: '正片$https://cdn.example/ok.m3u8' }]
  });
  assert.equal(await pB, true, 'remaining subscriber must still receive the resolved result');

  // Case B: ALL subscribers abort -> upstream aborts and pending is cleaned up
  seenSignal = null;
  fetchCount = 0;
  const ctrlC = new AbortController();
  const ctrlD = new AbortController();
  const pC = api.check({ title: '全部取消片', year: '2026', kind: 'movie', signal: ctrlC.signal });
  const pD = api.check({ title: '全部取消片', year: '2026', kind: 'movie', signal: ctrlD.signal });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(fetchCount, 1);

  ctrlC.abort();
  assert.equal(await pC, null);
  assert.equal(seenSignal.aborted, false, 'still 1 active subscriber');

  ctrlD.abort();
  assert.equal(await pD, null);
  assert.equal(seenSignal.aborted, true, 'must abort upstream when last subscriber cancels');
});

// ---------------------------------------------------------------------------
// 4. P2 #28: js/video-enhance.js onModeChange, art.setting sync & paused filter sync
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #28: video-enhance emits onModeChange, updates art.setting, and syncs paused filter changes', async () => {
  const enhanceSrc = await read('js/video-enhance.js');
  const modeEvents = [];
  const settingUpdates = [];
  const notifications = [];
  let mutationCallback = null;
  let mutationDisconnected = false;
  let contextLostHandler = null;
  let texError = null;
  let intervalFn = null;
  let frameIndex = 0;

  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TEXTURE_2D: 8,
    TEXTURE_MIN_FILTER: 9, TEXTURE_MAG_FILTER: 10, TEXTURE_WRAP_S: 11, TEXTURE_WRAP_T: 12,
    LINEAR: 13, NEAREST: 14, CLAMP_TO_EDGE: 15, RGBA8: 16, RGBA: 17, UNSIGNED_BYTE: 18,
    FRAMEBUFFER: 19, COLOR_ATTACHMENT0: 20, TEXTURE0: 21, TRIANGLES: 22,
    createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, deleteShader() {},
    createProgram: () => ({}), attachShader() {}, bindAttribLocation() {}, linkProgram() {},
    getProgramParameter: () => true, deleteProgram() {}, getUniformLocation: () => ({}),
    createBuffer: () => ({}), bindBuffer() {}, bufferData() {}, deleteBuffer() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {},
    createTexture: () => ({}), bindTexture() {}, texParameteri() {}, deleteTexture() {},
    texImage2D() { if (texError) throw texError; },
    texSubImage2D() { if (texError) throw texError; },
    createFramebuffer: () => ({}), bindFramebuffer() {}, framebufferTexture2D() {}, deleteFramebuffer() {},
    viewport() {}, useProgram() {}, activeTexture() {}, uniform1i() {}, uniform2f() {}, uniform1f() {},
    drawArrays() {}, readPixels() {}, getExtension: () => null
  };

  let createdCanvas = null;
  const makeCanvas = () => {
    createdCanvas = {
      className: '',
      style: {},
      width: 0,
      height: 0,
      hidden: true,
      setAttribute() {},
      addEventListener(type, fn) { if (type === 'webglcontextlost') contextLostHandler = fn; },
      remove() {},
      replaceWith() {},
      toDataURL: () => 'data:image/png;base64,',
      getContext: type => (type === 'webgl2' ? gl : null)
    };
    return createdCanvas;
  };
  const tooltipEl = { textContent: '' };
  const host = {
    clientWidth: 1280,
    clientHeight: 720,
    classList: { toggle() {}, remove() {} },
    querySelector: sel => (sel.includes('video-enhance') ? tooltipEl : null)
  };
  const video = {
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 4,
    paused: true,
    style: { filter: 'brightness(80%)' },
    after() {},
    addEventListener() {},
    removeEventListener() {},
    getVideoPlaybackQuality() {
      frameIndex += 1;
      return { totalVideoFrames: frameIndex * 60, droppedVideoFrames: frameIndex * 30 };
    }
  };
  const art = {
    setting: {
      update: cfg => settingUpdates.push(plain(cfg))
    }
  };
  class MockMutationObserver {
    constructor(cb) { mutationCallback = cb; }
    observe() {}
    disconnect() { mutationDisconnected = true; }
  }

  const sandbox = {
    window: { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    document: { createElement: () => makeCanvas() },
    localStorage: { getItem: () => null, setItem() {} },
    MutationObserver: MockMutationObserver,
    console,
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setInterval: fn => { intervalFn = fn; return 7; },
    clearInterval() { intervalFn = null; }
  };
  vm.runInNewContext(enhanceSrc, sandbox);

  const enhancer = sandbox.window.VideoEnhance.create({
    host,
    video,
    art,
    notify: msg => notifications.push(msg),
    onModeChange: (next, meta) => modeEvents.push({ next, label: meta.label, remember: meta.remember })
  });

  // Turning on emits onModeChange and updates art.setting + syncs initial filter
  assert.equal(enhancer.setMode('standard'), 'standard');
  assert.equal(createdCanvas.style.filter, 'brightness(80%)');
  assert.deepEqual(modeEvents.at(-1), { next: 'standard', label: '标准', remember: true });
  assert.equal(settingUpdates.at(-1).tooltip, '标准');
  assert.equal(settingUpdates.at(-1).selector.find(s => s.value === 'standard').default, true);

  // While paused, changing video.style.filter triggers MutationObserver -> canvas.style.filter updates immediately
  video.style.filter = 'brightness(35%)';
  mutationCallback();
  assert.equal(createdCanvas.style.filter, 'brightness(35%)');
  video.style.filter = '';
  mutationCallback();
  assert.equal(createdCanvas.style.filter, '');

  // CORS taint failure auto-downgrades to 'off' and syncs onModeChange + art.setting
  texError = new Error('tainted canvas');
  enhancer.capture();
  texError = null;
  assert.equal(enhancer.mode, 'off');
  assert.deepEqual(modeEvents.at(-1), { next: 'off', label: '关闭', remember: false });
  assert.equal(settingUpdates.at(-1).tooltip, '关闭');
  assert.equal(settingUpdates.at(-1).selector.find(s => s.value === 'off').default, true);

  // Performance drop auto-downgrade emits onModeChange and updates art.setting
  enhancer.setMode('sharp');
  video.paused = false;
  intervalFn();
  intervalFn();
  assert.equal(enhancer.mode, 'off');
  assert.deepEqual(modeEvents.at(-1), { next: 'off', label: '关闭', remember: false });
  assert.equal(settingUpdates.at(-1).tooltip, '关闭');

  // Context loss emits onModeChange and updates art.setting
  enhancer.setMode('restore');
  contextLostHandler({ preventDefault() {} });
  assert.equal(enhancer.mode, 'off');
  assert.equal(settingUpdates.at(-1).tooltip, '关闭');

  // DOM tooltip fallback works even when art.setting is not passed
  const domEnhancer = sandbox.window.VideoEnhance.create({
    host,
    video,
    notify: msg => notifications.push(msg)
  });
  domEnhancer.setMode('standard');
  assert.equal(tooltipEl.textContent, '标准');
  domEnhancer.setMode('off');
  assert.equal(tooltipEl.textContent, '关闭');

  enhancer.destroy();
  domEnhancer.destroy();
  assert.equal(mutationDisconnected, true);
  assert.ok(notifications.length >= 2);
});

// ---------------------------------------------------------------------------
// 5. P2 #29: js/player-stats.js focus management & Escape closing
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #29: player-stats sets tabindex=-1, focuses panel on show, closes on Escape, and restores focus on hide', async () => {
  const statsSrc = await read('js/player-stats.js');
  const attrs = new Map();
  const listeners = new Map();
  const rowsEl = { innerHTML: '', querySelectorAll: () => [] };
  let activeElement = null;

  const triggerBtn = {
    isConnected: true,
    hidden: false,
    closest: () => null,
    focusCalls: 0,
    focus() { this.focusCalls++; activeElement = this; }
  };
  const panelEl = {
    hidden: true,
    dataset: {},
    focusCalls: 0,
    setAttribute: (k, v) => attrs.set(k, v),
    querySelector: sel => (sel === '.player-stats-rows' ? rowsEl : null),
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: ev => listeners.delete(ev),
    focus() { this.focusCalls++; activeElement = this; },
    remove() {}
  };
  activeElement = triggerBtn;

  const sandbox = {
    window: { devicePixelRatio: 1 },
    document: {
      createElement: () => panelEl,
      get activeElement() { return activeElement; }
    },
    console,
    URL,
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.runInNewContext(statsSrc, sandbox);

  const stats = sandbox.window.PlayerStats.createPanel(
    { appendChild() {}, clientWidth: 1280, clientHeight: 720 },
    {
      getVideo: () => ({ currentTime: 10, duration: 100, volume: 1, muted: false, playbackRate: 1 }),
      getHls: () => null,
      getTracker: () => null,
      getInfo: () => ({ title: 'Demo' })
    }
  );

  assert.equal(attrs.get('tabindex'), '-1', 'stats panel must be programmatically focusable');
  stats.show();
  assert.equal(stats.isOpen, true);
  assert.equal(panelEl.focusCalls, 1);
  assert.equal(activeElement, panelEl);

  // Escape closes panel and restores focus to triggerBtn
  let stopped = false;
  let prevented = false;
  listeners.get('keydown')({
    key: 'Escape',
    stopPropagation() { stopped = true; },
    preventDefault() { prevented = true; }
  });
  assert.equal(stopped, true);
  assert.equal(prevented, true);
  assert.equal(stats.isOpen, false);
  assert.equal(triggerBtn.focusCalls, 1);
  assert.equal(activeElement, triggerBtn);

  // Calling hide() while already hidden must not steal focus
  const detachedBtn = { isConnected: false, hidden: false, closest: () => null, focusCalls: 0, focus() { this.focusCalls++; } };
  activeElement = detachedBtn;
  stats.show();
  stats.destroy();
  assert.equal(detachedBtn.focusCalls, 0, 'destroy() must not steal focus back');
});
