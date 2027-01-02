import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); }
  };
}

function makeFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map();
  return {
    get now() { return now; },
    get pendingCount() { return tasks.size; },
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= target && (!earliest || task.at < earliest.task.at)) {
            earliest = { id, task };
          }
        }
        if (!earliest) break;
        now = earliest.task.at;
        tasks.delete(earliest.id);
        earliest.task.fn();
      }
      now = target;
    }
  };
}

function makeFakeElement(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const subs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    className: '',
    innerHTML: '',
    textContent: '',
    src: '',
    duration: NaN,
    readyState: 0,
    muted: false,
    style: {},
    dataset: {},
    children,
    loadCalls: 0,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(child) { children.push(child); return child; },
    replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
    remove() {},
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter(entry => entry.fn !== fn));
    },
    dispatch(type, event = {}) {
      for (const entry of [...(listeners.get(type) || [])]) {
        if (entry.once) el.removeEventListener(type, entry.fn);
        entry.fn(event);
      }
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    querySelector(sel) {
      if (!subs.has(sel)) {
        const sub = makeFakeElement('div');
        if (sel === '.download-panel-bar') sub.firstElementChild = makeFakeElement('span');
        subs.set(sel, sub);
      }
      return subs.get(sel);
    },
    load() { el.loadCalls += 1; },
    play() { return Promise.resolve(); }
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P1-5, P1-6, D-4: js/danmaku.js
// ---------------------------------------------------------------------------

test('v1.10.9 P1-5: danmaku loadAround preserves incremental thin() WeakMap cache for MangoTV & iQiyi', async () => {
  const danmakuSrc = await read('js/danmaku.js');

  // 1a) MangoTV lazy load rebinds incrementalRawMeta on result.raw
  const mgSandbox = {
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
            titleTxt: '芒果增量测试',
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
          return {
            data: {
              items: [
                { content: `芒果${min}A`, time: min * 60000 + 200, up: 5 },
                { content: `芒果${min}B`, time: min * 60000 + 200, up: 2 }
              ]
            }
          };
        }
        return { data: {} };
      }
    }
  };
  vm.createContext(mgSandbox);
  vm.runInContext(danmakuSrc, mgSandbox);
  let mgNormCount = 0;
  mgSandbox.__countNorm = () => { mgNormCount += 1; };
  vm.runInContext(`
    const _origNorm = String.prototype.normalize;
    String.prototype.normalize = function(...args) {
      globalThis.__countNorm();
      return _origNorm.apply(this, args);
    };
  `, mgSandbox);

  const mgResult = await mgSandbox.window.Danmaku.load({ title: '芒果增量测试', year: '2026', kind: 'tv', duration: 0, from: 0 });
  assert.ok(mgResult);
  assert.equal(mgResult.streamState, undefined, 'internal streamState must not leak on result');
  const initialCount = mgResult.raw.length;
  mgSandbox.window.Danmaku.thin(mgResult.raw, 1);
  const afterInitialThin = mgNormCount;

  const added = await mgResult.loadAround(650, 0);
  assert.ok(added > 0);
  const newItems = mgResult.raw.length - initialCount;
  assert.equal(newItems, added);

  mgNormCount = 0;
  const incOut = plain(mgSandbox.window.Danmaku.thin(mgResult.raw, 1));
  const lazyNorms = mgNormCount;
  // Each new item is normalized twice (cleanText -> bucketChunk norm), never re-normalizing the initial 24 items.
  assert.ok(lazyNorms > 0 && lazyNorms < afterInitialThin, `expected incremental normalize count < ${afterInitialThin}, got ${lazyNorms}`);
  const freshOut = plain(mgSandbox.window.Danmaku.thin([...mgResult.raw], 1));
  assert.deepEqual(incOut, freshOut);

  // 1b) iQiyi lazy load rebinds incrementalRawMeta on result.raw
  class FakeDecompressionStream {}
  const iqSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    DecompressionStream: FakeDecompressionStream,
    Response: class MockResponse {
      constructor(body) { this._body = body; }
      async text() {
        const idx = Number(this._body);
        return `<danmu><bulletInfo><content>爱奇艺${idx}</content><showTime>${idx * 300 + 5}</showTime><likeCount>3</likeCount></bulletInfo></danmu>`;
      }
    },
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      if (url.includes('360kan.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              longData: {
                rows: [{
                  titleTxt: '爱奇艺增量测试',
                  cat_id: 1,
                  year: '2026',
                  playlinks: { qiyi: 'https://www.iqiyi.com/v_888inc.html' }
                }]
              }
            }
          })
        };
      }
      if (url.includes('pcw-api.iq.com/api/decode/')) {
        return { ok: true, status: 200, text: async () => '{"data":"12345678901234"}' };
      }
      const chunkNum = Number(url.match(/_300_(\d+)\.z$/)?.[1] || 1) - 1;
      return { ok: true, status: 200, body: { pipeThrough: () => chunkNum } };
    },
    window: {}
  };
  vm.createContext(iqSandbox);
  vm.runInContext(danmakuSrc, iqSandbox);
  let iqNormCount = 0;
  iqSandbox.__countNorm = () => { iqNormCount += 1; };
  vm.runInContext(`
    const _origNorm = String.prototype.normalize;
    String.prototype.normalize = function(...args) {
      globalThis.__countNorm();
      return _origNorm.apply(this, args);
    };
  `, iqSandbox);

  const iqResult = await iqSandbox.window.Danmaku.load({ title: '爱奇艺增量测试', year: '2026', kind: 'movie', duration: 0, from: 0 });
  assert.ok(iqResult);
  iqSandbox.window.Danmaku.thin(iqResult.raw, 2);
  iqNormCount = 0;
  const iqAdded = await iqResult.loadAround(790, 0);
  assert.equal(iqAdded, 2);
  const iqInc = plain(iqSandbox.window.Danmaku.thin(iqResult.raw, 2));
  assert.equal(iqNormCount, 2, 'only the 2 newly loaded iQiyi bullets should be normalized');
  assert.deepEqual(iqInc, plain(iqSandbox.window.Danmaku.thin([...iqResult.raw], 2)));
});

test('v1.10.9 P1-6: danmaku does not poison mgtvLists or fetched caches on failure or abort', async () => {
  const danmakuSrc = await read('js/danmaku.js');

  // 2a) mgtvEpisodes does not cache when a month page fails; caches once complete and unaborted
  let failMonth = true;
  let listCalls = 0;
  const epSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('episode/list')) {
          listCalls += 1;
          return { data: { list: [{ video_id: '201', t1: '第1期', time: '60:00', isIntact: '1' }] } };
        }
        if (url.includes('month=&')) {
          return { data: { tab_m: [{ m: '202610' }], list: [{ video_id: '201', t2: '2026-10-01' }] } };
        }
        if (url.includes('month=202610')) {
          if (failMonth) return null;
          return { data: { list: [{ video_id: '201', t2: '2026-10-02' }] } };
        }
        return null;
      }
    }
  };
  vm.createContext(epSandbox);
  vm.runInContext(danmakuSrc, epSandbox);
  const row = { playlinks: { imgo: [{ url: 'https://www.mgtv.com/b/55/201.html' }] } };
  await epSandbox.window.Danmaku.logic.varietySources(row, '20261002', new AbortController().signal);
  assert.equal(listCalls, 1);

  // Second call must retry because previous pull had a failed month page
  failMonth = false;
  const matched = await epSandbox.window.Danmaku.logic.varietySources(row, '20261002', new AbortController().signal);
  assert.equal(listCalls, 2);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].vid, '201');

  // Third call hits cache now that full pull succeeded
  await epSandbox.window.Danmaku.logic.varietySources(row, '20261002', new AbortController().signal);
  assert.equal(listCalls, 2);

  // 2b) fetchMgtvMinutes does not mark failed (null) or aborted minutes as fetched
  let failMinute12 = true;
  const minuteHits = new Map();
  const mgSandbox = {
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
            titleTxt: '芒果重试',
            cat_id: 2,
            year: '2026',
            seriesPlaylinks: ['https://www.mgtv.com/b/77/88.html']
          }]
        }
      }
    }), { status: 200 }),
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('episode/list')) return { data: { list: [] } };
        if (url.includes('rdbarrage')) {
          const min = Number(new URL(url).searchParams.get('time')) / 60000;
          minuteHits.set(min, (minuteHits.get(min) || 0) + 1);
          if (min === 12 && failMinute12) return null;
          return { data: { items: min === 13 ? [] : [{ content: `m${min}`, time: min * 60000 + 100, up: 1 }] } };
        }
        return { data: {} };
      }
    }
  };
  vm.createContext(mgSandbox);
  vm.runInContext(danmakuSrc, mgSandbox);
  const mgRes = await mgSandbox.window.Danmaku.load({ title: '芒果重试', year: '2026', kind: 'tv', duration: 0, from: 0 });
  await mgRes.loadAround(650, 0); // fetches minutes 10..15, where 12 returns null (5xx/401)
  assert.equal(minuteHits.get(12), 1);
  assert.equal(minuteHits.get(13), 1);

  failMinute12 = false;
  const retriedCount = await mgRes.loadAround(720, 0);
  assert.equal(minuteHits.get(12), 2, 'failed minute 12 must be retried');
  assert.equal(minuteHits.get(13), 1, 'valid empty minute 13 must stay cached');
  assert.equal(retriedCount, 1);

  // 2c) fetchQiyiChunks does not mark chunk fetched when body decompression/read throws or aborts
  let failChunk4 = true;
  const chunkHits = new Map();
  class FakeDecompressionStream {}
  const iqSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    DecompressionStream: FakeDecompressionStream,
    Response: class MockResponse {
      constructor(body) { this._body = body; }
      async text() {
        if (this._body === 'boom') throw new Error('corrupt deflate');
        return `<danmu><bulletInfo><content>恢复${this._body}</content><showTime>1205</showTime><likeCount>1</likeCount></bulletInfo></danmu>`;
      }
    },
    API_CONFIG: { search: { headers: {} } },
    fetch: async url => {
      if (url.includes('360kan.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              longData: {
                rows: [{
                  titleTxt: '爱奇艺重试',
                  cat_id: 1,
                  year: '2026',
                  playlinks: { qiyi: 'https://www.iqiyi.com/v_777retry.html' }
                }]
              }
            }
          })
        };
      }
      if (url.includes('pcw-api.iq.com/api/decode/')) {
        return { ok: true, status: 200, text: async () => '{"data":"12345678901234"}' };
      }
      const num = Number(url.match(/_300_(\d+)\.z$/)?.[1] || 0);
      chunkHits.set(num, (chunkHits.get(num) || 0) + 1);
      if (num === 4 && failChunk4) {
        return { ok: true, status: 200, body: { pipeThrough: () => 'boom' } };
      }
      return { ok: true, status: 200, body: { pipeThrough: () => num } };
    },
    window: {}
  };
  vm.createContext(iqSandbox);
  vm.runInContext(danmakuSrc, iqSandbox);
  const iqRes = await iqSandbox.window.Danmaku.load({ title: '爱奇艺重试', year: '2026', kind: 'movie', duration: 0, from: 0 });
  await iqRes.loadAround(790, 0); // fetches chunk 4 (index 3) and chunk 5 (index 4)
  assert.equal(chunkHits.get(4), 1);
  assert.equal(chunkHits.get(5), 1);

  failChunk4 = false;
  const iqRetried = await iqRes.loadAround(900, 0);
  assert.equal(chunkHits.get(4), 2, 'chunk 4 must be retried after decompression failure');
  assert.equal(chunkHits.get(5), 1, 'successful chunk 5 must not be re-fetched');
  assert.equal(iqRetried, 1);

  // 2d) Aborted mgtvEpisodes must not cache in mgtvLists
  const abortCtrl = new AbortController();
  let abortListCalls = 0;
  const abortEpSandbox = {
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    API_CONFIG: { search: { headers: {} } },
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('episode/list')) {
          abortListCalls += 1;
          return { data: { list: [{ video_id: '301', t1: '第1期', time: '60:00', isIntact: '1' }] } };
        }
        if (url.includes('month=&')) {
          abortCtrl.abort();
          return { data: { tab_m: [], list: [] } };
        }
        return { data: {} };
      }
    }
  };
  vm.createContext(abortEpSandbox);
  vm.runInContext(danmakuSrc, abortEpSandbox);
  const abortRow = { playlinks: { imgo: [{ url: 'https://www.mgtv.com/b/88/301.html' }] } };
  await abortEpSandbox.window.Danmaku.logic.varietySources(abortRow, '第1期', abortCtrl.signal);
  assert.equal(abortListCalls, 1);
  await abortEpSandbox.window.Danmaku.logic.varietySources(abortRow, '第1期', new AbortController().signal);
  assert.equal(abortListCalls, 2, 'aborted mgtvEpisodes must not poison mgtvLists cache');
});

test('v1.10.9 D-4: parseIqiyiXml reuses decodeEntities without double-unescaping', async () => {
  const danmakuSrc = await read('js/danmaku.js');
  const sandbox = { window: {}, console, URL };
  vm.runInNewContext(danmakuSrc, sandbox);
  const { parseIqiyiXml } = sandbox.window.Danmaku.logic;
  assert.equal(typeof parseIqiyiXml, 'function');
  const parsed = plain(parseIqiyiXml(
    '<bulletInfo><content>&lt;A&gt;&nbsp;&quot;B&quot;&apos;C&apos; &amp;lt; &#128014; &#x1F600;</content><showTime>12</showTime><color>00ff00</color><likeCount>9</likeCount></bulletInfo>'
  ));
  assert.deepEqual(parsed, [
    { text: '<A> "B"\'C\' &lt; 🐎 😀', time: 12, color: '#00ff00', likes: 9 }
  ]);
  assert.match(danmakuSrc, /const content = decodeEntities\(field\('content'\)\);/);
});

// ---------------------------------------------------------------------------
// 2. P1-7 & P2-15: js/cast-receiver.js
// ---------------------------------------------------------------------------

async function loadCast({ search, withEnhancements = true, rejectInitialSeek = false, seekValue = 0.5, playImpl = null } = {}) {
  const castSrc = await read('js/cast-receiver.js');
  const enhSrc = withEnhancements ? await read('js/player-enhancements.js') : null;
  const timers = makeFakeTimers();
  const statusEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const videoEl = makeFakeElement('video');
  let currentTimeBacking = 0;
  let forcePartialSeek = rejectInitialSeek;

  Object.defineProperty(videoEl, 'currentTime', {
    get() { return currentTimeBacking; },
    set(value) {
      if (forcePartialSeek) {
        currentTimeBacking = seekValue;
        return;
      }
      currentTimeBacking = value;
    }
  });
  const origLoad = videoEl.load;
  videoEl.load = () => { currentTimeBacking = 0; origLoad(); };
  if (playImpl) videoEl.play = playImpl;

  const loc = { origin: 'https://tv.example', search };
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    Date: { now: () => timers.now },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetch: async () => ({ status: 503 }),
    location: loc,
    document: {
      title: '',
      addEventListener() {},
      getElementById: id => (id === 'castVideo' ? videoEl : id === 'castStatus' ? statusEl : id === 'castTitle' ? titleEl : null)
    },
    window: {
      location: loc,
      addEventListener() {},
      ...(withEnhancements ? {} : {
        PlayerUrlUtils: {
          parseProxyUrl: url => (String(url).startsWith('/proxy/') ? { targetUrl: decodeURIComponent(String(url).slice(7)) } : null),
          isM3u8Url: url => /\.m3u8(?:[?#]|$)/i.test(String(url))
        }
      })
    }
  };
  vm.createContext(sandbox);
  if (enhSrc) vm.runInContext(enhSrc, sandbox);
  vm.runInContext(castSrc, sandbox);
  return {
    videoEl,
    statusEl,
    timers,
    setCurrentTime(v) { currentTimeBacking = v; },
    allowFullSeek() { forcePartialSeek = false; },
    init() { sandbox.window.initCastReceiver(); }
  };
}

test('v1.10.9 P1-7: cast-receiver does not reset non-HLS retries on loadedmetadata and resets only after playing + >0.5s progress', async () => {
  const env = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/movie.mp4')}&position=30`
  });
  env.videoEl.duration = 300;
  env.init();

  // Persistent stream drop returning metadata every time must still hit giveUp after 2 retries.
  env.videoEl.dispatch('loadedmetadata');
  env.videoEl.dispatch('error');
  assert.match(env.statusEl.textContent, /恢复/);
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 2);

  env.videoEl.dispatch('loadedmetadata');
  env.videoEl.dispatch('playing');
  env.setCurrentTime(30.4); // <= 0.5s advance: must NOT reset retry counter
  env.videoEl.dispatch('timeupdate');
  env.videoEl.dispatch('error');
  assert.match(env.statusEl.textContent, /恢复/);
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 2, 'second retry must use 2000ms backoff, not reset to 1000ms');
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 3);

  env.videoEl.dispatch('loadedmetadata');
  env.videoEl.dispatch('error');
  assert.match(env.statusEl.textContent, /失败/, '3rd error must give up instead of retrying infinitely');
  assert.equal(env.timers.pendingCount, 0);

  // Fresh source: playing + >0.5s forward progress resets retry count back to 0.
  const healthy = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/healthy.mp4')}&position=30`
  });
  healthy.videoEl.duration = 300;
  healthy.init();
  healthy.videoEl.dispatch('loadedmetadata');
  healthy.videoEl.dispatch('error'); // network=1 (delay 1000ms)
  healthy.timers.advance(1000);
  assert.equal(healthy.videoEl.loadCalls, 2);
  healthy.videoEl.dispatch('loadedmetadata');
  healthy.videoEl.dispatch('playing');
  healthy.setCurrentTime(30.8); // > 0.5s progress past 30s
  healthy.videoEl.dispatch('timeupdate');
  healthy.videoEl.dispatch('error'); // counter reset -> delay is 1000ms again!
  healthy.timers.advance(1000);
  assert.equal(healthy.videoEl.loadCalls, 3, 'retry count should reset after playing + >0.5s progress');

  // Seek jump after playing (before canplay restores 30s) must NOT falsely reset retry count.
  const seekJump = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/jump.mp4')}&position=30`,
    rejectInitialSeek: true,
    seekValue: 0
  });
  seekJump.videoEl.duration = 300;
  seekJump.init();
  seekJump.videoEl.dispatch('loadedmetadata');
  seekJump.videoEl.dispatch('error'); // network=1
  seekJump.timers.advance(1000);
  assert.equal(seekJump.videoEl.loadCalls, 2);
  seekJump.videoEl.dispatch('loadedmetadata');
  seekJump.videoEl.dispatch('playing'); // fires at 0 before canplay seeks to 30
  seekJump.allowFullSeek();
  seekJump.videoEl.dispatch('canplay'); // jumps currentTime from 0 -> 30
  seekJump.videoEl.dispatch('timeupdate'); // still at 30, no real forward advance yet
  seekJump.videoEl.dispatch('error'); // must still use 2000ms backoff (network=2)
  seekJump.timers.advance(1000);
  assert.equal(seekJump.videoEl.loadCalls, 2, 'seek jump alone must not reset retry count');
  seekJump.timers.advance(1000);
  assert.equal(seekJump.videoEl.loadCalls, 3);
});

test('v1.10.9 P2-15: cast-receiver only mutes on NotAllowedError (standalone & with PlayerEnhancements) and avoids premature seek done', async () => {
  const flush = () => new Promise(resolve => setImmediate(resolve));

  // AbortError must not mute or overwrite status (standalone, without config.js or player-enhancements.js)
  const abortEnv = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/a.mp4')}`,
    withEnhancements: false,
    playImpl() { return Promise.reject(Object.assign(new Error('interrupted'), { name: 'AbortError' })); }
  });
  abortEnv.init();
  abortEnv.statusEl.textContent = '保持原状态';
  abortEnv.videoEl.dispatch('loadedmetadata');
  await flush();
  assert.equal(abortEnv.videoEl.muted, false);
  assert.equal(abortEnv.statusEl.textContent, '保持原状态');

  // NotAllowedError mutes and retries play()
  let policyCalls = 0;
  const policyEnv = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/b.mp4')}`,
    withEnhancements: true,
    playImpl() {
      policyCalls += 1;
      if (policyCalls === 1) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      return Promise.resolve();
    }
  });
  policyEnv.init();
  policyEnv.videoEl.dispatch('loadedmetadata');
  await flush();
  assert.equal(policyEnv.videoEl.muted, true);
  assert.equal(policyCalls, 2);
  assert.match(policyEnv.statusEl.textContent, /已静音投屏播放/);

  // Partial seek to 0.5s for target 60s must NOT mark positionRestored; canplay finishes seek.
  const seekEnv = await loadCast({
    search: `?url=${encodeURIComponent('https://cdn.example/c.mp4')}&position=60`,
    rejectInitialSeek: true,
    seekValue: 0.5
  });
  seekEnv.videoEl.duration = 300;
  seekEnv.init();
  seekEnv.videoEl.dispatch('loadedmetadata');
  assert.equal(seekEnv.videoEl.currentTime, 0.5);
  seekEnv.allowFullSeek();
  seekEnv.videoEl.dispatch('canplay');
  assert.equal(seekEnv.videoEl.currentTime, 60, 'canplay must retry seek after partial loadedmetadata nudge');
});

// ---------------------------------------------------------------------------
// 3. P2-10 & P2-11: js/source-health.js & js/api.js
// ---------------------------------------------------------------------------

test('v1.10.9 P2-10: source-health fetchApiJson routes through api.js fetch interceptor with 12s signal and falls back without api.js', async () => {
  const [configSrc, apiSrc, healthSrc] = await Promise.all([
    read('js/config.js'),
    read('js/api.js'),
    read('js/source-health.js')
  ]);

  let upstreamSignals = [];
  let authExpired = 0;
  let authed = false;
  const timers = makeFakeTimers();
  const storage = makeStorage();

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    Response,
    Request: globalThis.Request,
    TextDecoder,
    performance,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    navigator: { onLine: true },
    location: { origin: 'https://tv.example', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: storage,
    fetch: async (url, init) => {
      upstreamSignals.push({ url: String(url), signal: init?.signal });
      if (String(url).includes('/proxy/')) {
        if (String(url).includes('probe=1')) {
          return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
        }
        return new Response(JSON.stringify({
          list: [{ vod_name: '阿凡达', vod_play_from: 'm3u8', vod_play_url: '正片$https://cdn.example/a.m3u8' }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    },
    searchByAPIAndKeyWord: async () => [{ vod_id: '101', vod_name: '阿凡达' }]
  };
  sandbox.window = sandbox;
  sandbox.isPasswordProtected = () => true;
  sandbox.isPasswordVerified = () => authed;
  sandbox.handleAuthExpired = () => { authExpired += 1; };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ s1: { name: 'S1', api: 'https://s1.example/api' } });
  vm.runInContext(apiSrc, sandbox);
  vm.runInContext(healthSrc, sandbox);

  // Unauthenticated: window.fetch interceptor blocks /api/detail with 401!
  const blocked = await sandbox.window.probeSourceHealth('s1');
  assert.equal(blocked.detailOk, false);
  assert.match(blocked.message, /登录已过期/);
  assert.ok(authExpired >= 1);
  assert.equal(upstreamSignals.length, 0, 'interceptor must stop unauthenticated request before upstream fetch');

  // Authenticated: request goes through interceptor and forwards AbortSignal
  authed = true;
  const ok = await sandbox.window.probeSourceHealth('s1');
  assert.equal(ok.status, 'ok');
  assert.ok(upstreamSignals[0]?.signal instanceof AbortSignal);

  // Fallback without window.fetch uses handleApiRequest
  const fallbackSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true },
    location: { origin: 'https://tv.example', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: makeStorage(),
    searchByAPIAndKeyWord: async () => [{ vod_id: '1', vod_name: 'A' }],
    handleApiRequest: async () => JSON.stringify({ code: 200, episodes: ['https://cdn.example/a.m3u8'] })
  };
  fallbackSandbox.window = fallbackSandbox;
  vm.createContext(fallbackSandbox);
  vm.runInContext(configSrc, fallbackSandbox);
  fallbackSandbox.window.extendAPISites({ s1: { name: 'S1', api: 'https://s1.example/api' } });
  vm.runInContext(healthSrc, fallbackSandbox);
  const fbRes = await fallbackSandbox.window.probeSourceHealth('s1');
  assert.equal(fbRes.searchOk, true);
  assert.equal(fbRes.detailOk, true);
});

test('v1.10.9 P2-11: api.js preserves JSON msg on !response.ok and restricts customApi to source=custom', async () => {
  const [configSrc, apiSrc] = await Promise.all([read('js/config.js'), read('js/api.js')]);
  const proxiedUrls = [];

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    Response,
    Request: globalThis.Request,
    location: { origin: 'https://tv.example' },
    localStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    fetch: async url => {
      const target = String(url);
      proxiedUrls.push(target);
      return new Response(JSON.stringify({
        list: [{ vod_name: '测试', vod_play_from: 'm3u8', vod_play_url: '正片$https://cdn.example/1.m3u8' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ s1: { name: 'S1', api: 'https://s1.example/api' } });
  vm.runInContext(apiSrc, sandbox);

  // Non-custom source must ignore customApi query param on both /api/search and /api/detail
  await sandbox.handleApiRequest(new URL('https://tv.example/api/search?wd=test&source=s1&customApi=https%3A%2F%2Fevil.example%2Fapi'));
  await sandbox.handleApiRequest(new URL('https://tv.example/api/detail?id=9&source=s1&customApi=https%3A%2F%2Fevil.example%2Fapi'));
  assert.ok(proxiedUrls[0].includes(encodeURIComponent('https://s1.example/api')));
  assert.ok(proxiedUrls[1].includes(encodeURIComponent('https://s1.example/api')));
  assert.equal(proxiedUrls.some(u => u.includes('evil.example')), false);

  // source=custom still uses customApi
  proxiedUrls.length = 0;
  await sandbox.handleApiRequest(new URL('https://tv.example/api/search?wd=test&source=custom&customApi=https%3A%2F%2Fmy.example%2Fapi'));
  assert.ok(proxiedUrls[0].includes(encodeURIComponent('https://my.example/api')));

  // fetchVodDetail extracts JSON msg on !response.ok and falls back cleanly on non-JSON body
  const origWindowFetch = sandbox.window.fetch;
  sandbox.window.fetch = async () => new Response(JSON.stringify({ code: 504, msg: '上游详情超时' }), {
    status: 504,
    headers: { 'Content-Type': 'application/json' }
  });
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('s1', '9'),
    err => err?.status === 504 && err.message === '上游详情超时'
  );

  sandbox.window.fetch = async () => new Response('Bad Gateway', { status: 502 });
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('s1', '9'),
    err => err?.status === 502 && /HTTP 502/.test(err.message)
  );
  sandbox.window.fetch = origWindowFetch;
});

// ---------------------------------------------------------------------------
// 4. P2-13 & C-5: js/player-download.js
// ---------------------------------------------------------------------------

test('v1.10.9 P2-13: player-download validates parseByteRange, Content-Range, body length, and direct MP4 timeout/retry/cancel', async () => {
  const src = await read('js/player-download.js');

  // 4a) parseByteRange rejects length <= 0
  const baseSandbox = { window: {}, console, URL, TextDecoder };
  vm.runInNewContext(src, baseSandbox);
  const { parseByteRange } = baseSandbox.window.PlayerDownload.logic;
  assert.equal(parseByteRange('0'), null);
  assert.equal(parseByteRange('0@100'), null);
  assert.deepEqual(plain(parseByteRange('10@100')), { start: 100, end: 109 });

  // 4b) fetchBytes rejects short Content-Range without retrying
  let shortCalls = 0;
  const shortSandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} })
      })
    },
    fetch: async url => {
      if (String(url).endsWith('.m3u8')) {
        const body = new TextEncoder().encode('#EXTM3U\n#EXT-X-BYTERANGE:10@0\nseg.m4s\n#EXT-X-ENDLIST\n');
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
      }
      shortCalls += 1;
      const body = new Uint8Array(5);
      return {
        ok: true,
        status: 206,
        url,
        headers: new Map([['content-range', 'bytes 0-4/100']]),
        async arrayBuffer() { return body.buffer; }
      };
    }
  };
  vm.runInNewContext(src, shortSandbox);
  await assert.rejects(
    () => shortSandbox.window.PlayerDownload.logic.createJob({
      url: 'https://cdn.example/index.m3u8',
      fileName: 'short',
      filterAds: false,
      format: 'ts'
    }).promise,
    /异常的范围响应/
  );
  assert.equal(shortCalls, 1, 'bad Content-Range must fail without retry');

  // 4c) Truncated body without Content-Range fails length check and retries
  let truncCalls = 0;
  const truncTimers = makeFakeTimers();
  const truncSandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout: truncTimers.setTimeout,
    clearTimeout: truncTimers.clearTimeout,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} })
      })
    },
    fetch: async url => {
      if (String(url).endsWith('.m3u8')) {
        const body = new TextEncoder().encode('#EXTM3U\n#EXT-X-BYTERANGE:10@0\nseg.m4s\n#EXT-X-ENDLIST\n');
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
      }
      truncCalls += 1;
      const body = new Uint8Array(4);
      return { ok: true, status: 206, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
    }
  };
  vm.runInNewContext(src, truncSandbox);
  const truncPromise = truncSandbox.window.PlayerDownload.logic.createJob({
    url: 'https://cdn.example/index.m3u8',
    fileName: 'trunc',
    filterAds: false,
    format: 'ts'
  }).promise;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (const delay of [800, 1600, 3200]) {
    await flush();
    truncTimers.advance(delay);
  }
  await assert.rejects(truncPromise, /字节长度不匹配/);
  assert.equal(truncCalls, 4, 'truncated body must retry up to RETRIES=3');

  // 4d) Direct MP4 with showSaveFilePicker retries timed-out connect and cancels reader in finally on stream failure
  const mp4Timers = makeFakeTimers();
  let mp4Attempts = 0;
  let readerCancelled = 0;
  let readCalls = 0;
  const written = [];
  const mp4Sandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    AbortController,
    DOMException,
    setTimeout: mp4Timers.setTimeout,
    clearTimeout: mp4Timers.clearTimeout,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async chunk => written.push(chunk),
          close: async () => {},
          abort: async () => {}
        })
      })
    },
    fetch: async (_url, opts) => {
      mp4Attempts += 1;
      if (mp4Attempts === 1) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(opts.signal.reason || new DOMException('timeout', 'AbortError')), { once: true });
        });
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', '8']]),
        body: {
          getReader: () => ({
            async read() {
              readCalls += 1;
              if (readCalls === 1) return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
              throw new Error('stream drop');
            },
            async cancel() { readerCancelled += 1; }
          })
        }
      };
    }
  };
  vm.runInNewContext(src, mp4Sandbox);
  const mp4Promise = mp4Sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://cdn.example/movie.mp4',
    fileName: 'direct-mp4'
  }).promise;
  await flush();
  assert.equal(mp4Attempts, 1);
  mp4Timers.advance(15000);
  await flush();
  mp4Timers.advance(800);
  await assert.rejects(mp4Promise, /stream drop/);
  assert.equal(mp4Attempts, 2, 'direct MP4 fetch must retry after timeout');
  assert.equal(readerCancelled, 1, 'reader.cancel() must run in finally when read throws');
  assert.equal(written.length, 1);
  assert.equal(mp4Timers.pendingCount, 0);
});

test('v1.10.9 C-5: player-download uses in-panel double-confirm instead of confirm() and warns on memory-buffer HLS', async () => {
  const src = await read('js/player-download.js');
  assert.doesNotMatch(src, /\bconfirm\(/);

  const timers = makeFakeTimers();
  const toasts = [];
  const createdElements = [];
  let confirmCalls = 0;

  const sandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    confirm() { confirmCalls += 1; return true; },
    document: {
      body: makeFakeElement('body'),
      createElement(tag) {
        const el = makeFakeElement(tag);
        createdElements.push(el);
        return el;
      }
    },
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      addEventListener() {},
      removeEventListener() {},
      showToast: (msg, type) => toasts.push({ msg, type })
      // No showSaveFilePicker -> memory buffer mode
    },
    fetch: async (_url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason || new DOMException('已取消', 'AbortError')), { once: true });
    })
  };
  vm.runInNewContext(src, sandbox);

  sandbox.window.PlayerDownload.start({ url: 'https://cdn.example/video.m3u8', fileName: '内存测试' });
  assert.ok(toasts.some(t => /内存/.test(t.msg)), 'must warn about memory usage without showSaveFilePicker');

  const panel = createdElements.find(el => el.className === 'download-panel');
  assert.ok(panel);
  assert.match(panel.querySelector('.download-panel-text').textContent, /内存/);
  const closeBtn = panel.querySelector('.download-panel-close');
  const actionBox = panel.querySelector('.download-panel-actions');

  // First click enters in-panel confirmation without cancelling or calling native confirm()
  closeBtn.onclick();
  assert.equal(confirmCalls, 0);
  assert.equal(sandbox.window.PlayerDownload.running, true);
  assert.deepEqual(actionBox.children.map(b => b.textContent), ['继续下载', '确认取消？']);

  // Auto-reverts after 4000ms
  timers.advance(4000);
  assert.equal(sandbox.window.PlayerDownload.running, true);
  assert.deepEqual(actionBox.children.map(b => b.textContent), ['取消']);

  // Click cancel then confirm cancels cleanly
  actionBox.children[0].onclick();
  assert.deepEqual(actionBox.children.map(b => b.textContent), ['继续下载', '确认取消？']);
  actionBox.children[1].onclick();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(confirmCalls, 0);
  assert.equal(sandbox.window.PlayerDownload.running, false);
  assert.equal(panel.hidden, true);
});

// ---------------------------------------------------------------------------
// 5. P2-16: js/source-availability.js
// ---------------------------------------------------------------------------

test('v1.10.9 P2-16: source-availability respects explicit empty selectedAPIs [] without falling back to defaults', async () => {
  const [configSrc, availSrc] = await Promise.all([read('js/config.js'), read('js/source-availability.js')]);
  const storage = makeStorage({ selectedAPIs: '[]' });
  const calls = [];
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
  sandbox.window.fetchVodApiJson = async url => {
    calls.push(String(url));
    return { list: [{ vod_name: '某片', vod_year: '2026', type_name: '剧情片', vod_play_url: '正片$https://cdn.example/1.m3u8' }] };
  };
  vm.runInContext(availSrc, sandbox);
  const api = sandbox.window.SourceAvailability;

  assert.equal(api.cacheKey({ title: '某片', year: '2026', kind: 'movie' }), '某片|2026|movie|');
  assert.equal(await api.check({ title: '某片', year: '2026', kind: 'movie' }), null);
  assert.equal(calls.length, 0, 'explicit empty selectedAPIs must not query default APIs');

  // Corrupted non-array value still falls back to DEFAULT_SELECTED_APIS
  storage.setItem('selectedAPIs', '{"bad":true}');
  assert.equal(api.cacheKey({ title: '某片', year: '2026', kind: 'movie' }), '某片|2026|movie|s1,s2');
  assert.equal(await api.check({ title: '某片', year: '2026', kind: 'movie' }), true);
  assert.equal(calls.length, 1);
});
